"""Infinite canvas API (kind=canvas, scope=project).

Mounted by ``app.main`` like the other routers (``router`` already carries the
``/api`` prefix)::

    from app.api.routes_canvas import router as canvas_router
    app.include_router(canvas_router)

Endpoints (design contract §1)
------------------------------
GET  /api/projects/{pid}/canvas          → {doc, version}
PUT  /api/projects/{pid}/canvas          body {doc, base_version?} → {doc, version}
POST /api/projects/{pid}/canvas/ops      body {ops, base_version?} → {doc, version, created_ids}

The document schema / validation / ops live in ``app.core.canvas_doc``; this
module only binds them to durable storage (``creative_docs``) with optimistic
versioning.  A stale ``base_version`` → 409 ``E_CONFLICT``; a bad op / unknown
node or edge id → 422 ``E_VALIDATION`` and nothing is written.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import JSONResponse

from app.api.deps import require_token
from app.core import canvas_doc
from app.core.creative_docs import read_doc, update_doc, write_doc
from app.errors import ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]

KIND = "canvas"
SCOPE = "project"


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _body(body: Any) -> dict:
    if not isinstance(body, dict):
        raise ValidationError("请求体必须是 JSON 对象",
                              errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    return body


def _base_version(body: dict) -> int | None:
    """Parse ``base_version`` strictly (missing/null → None; bad type → 422)."""
    if "base_version" not in body or body.get("base_version") is None:
        return None
    value = body.get("base_version")
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValidationError(
            "base_version 必须是非负整数",
            errors=[{"code": "E_VALIDATION", "message": "base_version=%r" % (value,)}],
            fix="传 GET 返回的 version；首次保存可省略 base_version。",
        )
    if value < 0:
        raise ValidationError(
            "base_version 必须是非负整数",
            errors=[{"code": "E_VALIDATION", "message": "base_version=%r" % (value,)}],
        )
    return value


@router.get("/projects/{pid}/canvas", dependencies=AUTH)
async def get_canvas(request: Request, pid: str):
    st = _st(request)
    res = read_doc(st, pid, KIND, SCOPE, canvas_doc.default_canvas())
    return _ok({"doc": canvas_doc.normalize_doc(res["doc"]), "version": res["version"]})


@router.put("/projects/{pid}/canvas", dependencies=AUTH)
async def put_canvas(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    body = _body(body)
    if "doc" not in body:
        raise ValidationError(
            "缺少 doc 字段",
            errors=[{"code": "E_VALIDATION", "message": "doc 必填"}],
            fix="PUT body 形如 {doc: {...}, base_version?}。",
        )
    doc = canvas_doc.normalize_doc(body.get("doc"))
    res = write_doc(st, pid, KIND, SCOPE, doc, base_version=_base_version(body))
    return _ok({"doc": res["doc"], "version": res["version"]})


@router.post("/projects/{pid}/canvas/ops", dependencies=AUTH)
async def canvas_ops(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    body = _body(body)
    ops = body.get("ops")
    if not isinstance(ops, list):
        raise ValidationError(
            "ops 必须是数组",
            errors=[{"code": "E_VALIDATION", "message": "ops=%r" % (ops,)}],
            fix="POST body 形如 {ops: [{op: 'add_node', node: {...}}], base_version?}。",
        )
    base_version = _base_version(body)

    created_holder: dict[str, list[str]] = {"ids": []}

    def mutator(doc: dict) -> dict:
        new_doc, created_ids = canvas_doc.apply_ops(doc, ops)
        created_holder["ids"] = created_ids
        return new_doc

    res = update_doc(st, pid, KIND, SCOPE, canvas_doc.default_canvas(),
                     mutator, base_version=base_version)
    return _ok({"doc": res["doc"], "version": res["version"],
                "created_ids": created_holder["ids"]})


__all__ = ["router", "AUTH"]
