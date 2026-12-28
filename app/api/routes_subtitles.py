"""字幕台 API（kind=subtitles, scope=ep:N）。

契约见 ``docs/创作工作台-设计.md`` §3：

* ``GET  /api/projects/{pid}/subtitles?ep=1``            → ``{doc, version}``
* ``PUT  /api/projects/{pid}/subtitles``                 body ``{ep?, doc, base_version?}``
* ``POST /api/projects/{pid}/subtitles/ops``             body ``{ep?, ops, base_version?}``
* ``POST /api/projects/{pid}/subtitles/from-segments``   body ``{ep?}``
* ``POST /api/projects/{pid}/subtitles/import-srt``      body ``{ep?, text}``
* ``GET  /api/projects/{pid}/subtitles/export?ep=1``     → ``{srt, count, cues}``

统一 envelope ``{ok:true,data}``；错误由 ``ManjuError`` 统一渲染。
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import require_token
from app.core import creative_docs
from app.core import subtitle_doc
from app.errors import ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _body(body: Any) -> dict:
    return body if isinstance(body, dict) else {}


def _parse_ep(value: Any, *, default: int = 1) -> int:
    if value is None or value == "":
        value = default
    if isinstance(value, bool):
        raise ValidationError(f"ep 必须是正整数：{value!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    try:
        ep = int(value)
    except (TypeError, ValueError):
        raise ValidationError(f"ep 必须是正整数：{value!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    if ep < 1:
        raise ValidationError(f"ep 必须是正整数：{value!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    return ep


def _base_version(body: dict) -> int | None:
    raw = body.get("base_version")
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValidationError("base_version 必须是非负整数",
                              errors=[{"code": "E_VALIDATION", "message": "base_version 必须是非负整数"}])
    try:
        version = int(raw)
    except (TypeError, ValueError):
        raise ValidationError("base_version 必须是非负整数",
                              errors=[{"code": "E_VALIDATION", "message": "base_version 必须是非负整数"}])
    if version < 0:
        raise ValidationError("base_version 必须是非负整数",
                              errors=[{"code": "E_VALIDATION", "message": "base_version 必须是非负整数"}])
    return version


def _scope(ep: int) -> str:
    return creative_docs.scope_for_ep(ep)


def _read(settings, pid: str, ep: int) -> dict:
    return creative_docs.read_doc(
        settings, pid, "subtitles", _scope(ep), subtitle_doc.default_doc(ep)
    )


# --------------------------------------------------------------------- GET/PUT
@router.get("/projects/{pid}/subtitles", dependencies=AUTH)
def get_subtitles(request: Request, pid: str, ep: int = Query(default=1)):
    settings = _st(request)
    episode = _parse_ep(ep)
    data = _read(settings, pid, episode)
    return _ok({"doc": data["doc"], "version": data["version"]})


@router.put("/projects/{pid}/subtitles", dependencies=AUTH)
def put_subtitles(request: Request, pid: str, body: dict = Body(default={})):
    settings = _st(request)
    payload = _body(body)
    raw_doc = payload.get("doc")
    raw_ep = payload.get("ep")
    if raw_ep is None or raw_ep == "":
        raw_ep = raw_doc.get("ep") if isinstance(raw_doc, dict) else None
    ep = _parse_ep(raw_ep)
    doc = subtitle_doc.normalize_doc(raw_doc, ep)
    base_version = _base_version(payload)
    result = creative_docs.write_doc(
        settings, pid, "subtitles", _scope(ep), doc, base_version=base_version
    )
    return _ok({"doc": result["doc"], "version": result["version"]})


# --------------------------------------------------------------------- ops
@router.post("/projects/{pid}/subtitles/ops", dependencies=AUTH)
def subtitle_ops(request: Request, pid: str, body: dict = Body(default={})):
    settings = _st(request)
    payload = _body(body)
    ep = _parse_ep(payload.get("ep"))
    base_version = _base_version(payload)
    ops = payload.get("ops")
    created: list[str] = []

    def _mutate(doc: dict) -> dict:
        new_doc, new_ids = subtitle_doc.apply_ops(doc, ops, ep=ep)
        created.extend(new_ids)
        return new_doc

    result = creative_docs.update_doc(
        settings, pid, "subtitles", _scope(ep),
        subtitle_doc.default_doc(ep), _mutate, base_version=base_version,
    )
    return _ok({
        "doc": result["doc"],
        "version": result["version"],
        "created_ids": created,
    })


# --------------------------------------------------------------------- from-segments
@router.post("/projects/{pid}/subtitles/from-segments", dependencies=AUTH)
def subtitles_from_segments(request: Request, pid: str, body: dict = Body(default={})):
    settings = _st(request)
    payload = _body(body)
    ep = _parse_ep(payload.get("ep"))
    result = subtitle_doc.from_segments(settings, pid, ep)
    return _ok({
        "doc": result["doc"],
        "version": result["version"],
        "count": len(result["doc"].get("cues") or []),
    })


# --------------------------------------------------------------------- SRT
@router.post("/projects/{pid}/subtitles/import-srt", dependencies=AUTH)
def subtitles_import_srt(request: Request, pid: str, body: dict = Body(default={})):
    settings = _st(request)
    payload = _body(body)
    ep = _parse_ep(payload.get("ep"))
    result = subtitle_doc.import_srt(settings, pid, ep, payload.get("text"))
    return _ok({
        "doc": result["doc"],
        "version": result["version"],
        "count": len(result["doc"].get("cues") or []),
    })


@router.get("/projects/{pid}/subtitles/export", dependencies=AUTH)
def subtitles_export(request: Request, pid: str, ep: int = Query(default=1)):
    settings = _st(request)
    episode = _parse_ep(ep)
    data = _read(settings, pid, episode)
    doc = data["doc"]
    cues = doc.get("cues") if isinstance(doc.get("cues"), list) else []
    srt = subtitle_doc.export_srt(doc)
    return _ok({"srt": srt, "count": len(cues), "cues": cues})
