"""Video edit timeline API router (kind=edit, scope=ep:<n>).

Endpoints (see docs/创作工作台-设计.md §2)::

    GET  /api/projects/{pid}/edit?ep=1
    GET  /api/projects/{pid}/edit/sources?ep=1
    PUT  /api/projects/{pid}/edit
    POST /api/projects/{pid}/edit/ops
    POST /api/projects/{pid}/edit/render

The render endpoint is synchronous (ffmpeg runs inside the request) and uses a
sync ``def`` route so FastAPI runs it in its threadpool.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import require_human_production, require_token
from app.core import edit_doc, edit_render
from app.errors import ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _body(body: Any) -> dict:
    return body if isinstance(body, dict) else {}


def _ep_for(body: dict, doc: Any = None, default: int = 1) -> int:
    """Body ep wins; otherwise fall back to doc.ep (or default)."""
    raw = body.get("ep")
    if raw is None or raw == "":
        if isinstance(doc, dict) and doc.get("ep") not in (None, ""):
            raw = doc.get("ep")
        else:
            raw = default
    return edit_doc.parse_ep(raw)


@router.get("/projects/{pid}/edit", dependencies=AUTH)
async def get_edit(request: Request, pid: str, ep: int | None = Query(default=1)):
    st = _st(request)
    return _ok(edit_doc.read_edit(st, pid, edit_doc.parse_ep(ep)))


@router.get("/projects/{pid}/edit/sources", dependencies=AUTH)
async def get_edit_sources(request: Request, pid: str, ep: int | None = Query(default=1)):
    st = _st(request)
    ep_val = edit_doc.parse_ep(ep) if ep is not None else None
    return _ok(edit_doc.list_sources(st, pid, ep=ep_val))


@router.put("/projects/{pid}/edit", dependencies=AUTH)
def put_edit(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    body = _body(body)
    doc = body.get("doc")
    if not isinstance(doc, dict):
        raise ValidationError("缺少 doc 对象",
                              errors=[{"code": "E_VALIDATION", "message": "doc 必须是对象"}])
    ep = _ep_for(body, doc)
    return _ok(edit_doc.save_edit(st, pid, ep, doc, body.get("base_version")))


@router.post("/projects/{pid}/edit/ops", dependencies=AUTH)
def post_edit_ops(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    body = _body(body)
    ep = _ep_for(body)
    return _ok(edit_doc.apply_ops(st, pid, ep, body.get("ops"), body.get("base_version")))


@router.post("/projects/{pid}/edit/render", dependencies=AUTH)
def post_edit_render(request: Request, pid: str, body: dict = Body(default={}),
                     actor: dict = Depends(require_human_production)):
    st = _st(request)
    return _ok(edit_render.render_edit(st, pid, _body(body)))
