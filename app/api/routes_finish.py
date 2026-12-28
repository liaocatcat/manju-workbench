"""M5 finish/delivery API router (成片 / 交付 / 只读验收).

按 lead 契约实现（本地单用户，不鉴权）：

* ``POST /api/projects/{pid}/finish``         同步合成成片（1x + 1.25x，配乐可选四档）
* ``GET  /api/projects/{pid}/finish``         最近成片/交付列表（``?ep=1``）
* ``GET  /api/projects/{pid}/deliveries``     交付记录列表
* ``POST /api/projects/{pid}/deliver``        标记交付 + 写 ``deliver-manifest.json``
* ``POST /api/projects/{pid}/finish/validate`` 只读验收（不写文件/DB）

统一 envelope ``{ok:true,data}``；错误由 ``ManjuError`` 统一渲染为
``{ok:false,error:{code,message,fix?,details?}}``（见 ``app/main.py``）。
"""
from __future__ import annotations

from typing import Any

import os
from pathlib import Path

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import require_human_production
from app.core import deletion, finish as finish_mod, store
from app.core.ids import now_iso
from app.db.conn import connect, transaction
from app.errors import NotFoundError

router = APIRouter(prefix="/api")


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _body(body: Any) -> dict:
    return body if isinstance(body, dict) else {}


# 成片 ffmpeg 为同步长任务：用同步 def 路由，由 FastAPI 线程池执行，避免阻塞事件循环（SSE 等）。
@router.post("/projects/{pid}/finish")
def finish_project(request: Request, pid: str, body: dict = Body(default={}),
                   actor: dict = Depends(require_human_production)):
    st = _st(request)
    data = finish_mod.run_finish(st, pid, _body(body))
    return _ok(data)


@router.get("/projects/{pid}/finish")
async def get_finish(request: Request, pid: str, ep: int | None = Query(default=None)):
    st = _st(request)
    return _ok(finish_mod.get_finish(st, pid, ep=ep))


@router.get("/projects/{pid}/deliveries")
async def list_deliveries(request: Request, pid: str, ep: int | None = Query(default=None)):
    st = _st(request)
    return _ok(finish_mod.list_deliveries(st, pid, ep=ep))


@router.post("/projects/{pid}/deliver")
def deliver_project(request: Request, pid: str, body: dict = Body(default={}),
                    actor: dict = Depends(require_human_production)):
    st = _st(request)
    return _ok(finish_mod.deliver(st, pid, _body(body)))


@router.delete("/projects/{pid}/deliveries/{did}")
async def delete_delivery(request: Request, pid: str, did: str, confirm: bool = Query(False),
                          actor: dict = Depends(require_human_production)):
    """Delete one finish/delivery (DB row, generated files, report, manifest entry)."""
    deletion.require_confirm(confirm, "成片/交付")
    st = _st(request)
    deliveries = finish_mod._load_deliveries(st, pid)
    target = next((d for d in deliveries if str(d.get("delivery_id") or "") == did), None)
    if target is None:
        raise NotFoundError("成片/交付", did)
    files = target.get("files") or []
    report = target.get("report") or {}
    paths: list[Path] = []
    for f in files:
        p = deletion.safe_project_path(st, pid, f.get("path"))
        if p is not None:
            paths.append(p)
    subs = target.get("subtitles") or report.get("subtitles") or {}
    srt = deletion.safe_project_path(st, pid, subs.get("srt_path"))
    if srt is not None:
        paths.append(srt)
    run_dir = None
    if files:
        first = deletion.safe_project_path(st, pid, files[0].get("path"))
        if first is not None:
            run_dir = deletion.safe_project_path(st, pid, first.parent)
    root = deletion.project_root(st, pid)
    manifest = root / "05_finish" / "deliver-manifest.json"
    manifest_match = False
    if manifest.is_file():
        try:
            import json
            data = json.loads(manifest.read_text(encoding="utf-8"))
            manifest_match = str(data.get("delivery_id") or "") == did
        except Exception:
            manifest_match = False
    conn = connect(st.db_path)
    try:
        with transaction(conn):
            conn.execute("DELETE FROM deliveries WHERE id=? AND project_id=?", (did, pid))
            for p in paths:
                deletion.remove_artifacts(conn, pid, [p])
            if run_dir is not None:
                conn.execute(
                    "DELETE FROM artifacts WHERE project_id=? AND (path=? OR path LIKE ?)",
                    (pid, str(run_dir), str(run_dir) + os.sep + "%"),
                )
            if manifest_match:
                deletion.remove_artifacts(conn, pid, [manifest])
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "delivery.deleted", actor=actor["actor"],
                         payload={"delivery_id": did, "ep": target.get("ep"),
                                  "files": [str(p) for p in paths], "manifest_removed": manifest_match})
        removed = deletion.remove_many([run_dir] if run_dir is not None else paths)
        if manifest_match:
            try:
                manifest.unlink()
                removed["manifest_deleted"] = True
            except OSError as exc:
                removed.setdefault("errors", []).append(f"{manifest}: {exc}")
        return _ok({"delivery_id": did, "ep": target.get("ep"), "deleted": True,
                    "manifest_removed": manifest_match, **removed})
    finally:
        conn.close()


@router.post("/projects/{pid}/finish/validate")
def validate_finish(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    return _ok(finish_mod.validate_delivery(st, pid, _body(body)))
