"""Admin maintenance API: backups, restore, model index rebuild, inbox view."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool

from app.api.deps import require_human_production, require_token
from app.core import maintenance
from app.errors import ManjuError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any) -> dict:
    return {"ok": True, "data": data}


@router.get("/admin/backups", dependencies=AUTH)
async def admin_list_backups(request: Request):
    data = await run_in_threadpool(maintenance.list_backups, _st(request))
    return _ok(data)


@router.post("/admin/backup", dependencies=AUTH)
async def admin_create_backup(request: Request):
    data = await run_in_threadpool(maintenance.create_backup, _st(request))
    return _ok(data)


@router.get("/admin/backups/{name}", dependencies=AUTH)
async def admin_download_backup(request: Request, name: str):
    path = await run_in_threadpool(maintenance.backup_file, _st(request), name)
    return FileResponse(str(path), filename=path.name, media_type="application/zip")


@router.post("/admin/restore", dependencies=AUTH)
async def admin_restore(request: Request, body: dict = Body(default={}),
                        actor: dict = Depends(require_human_production)):
    st = _st(request)
    name = body.get("name")
    # Only an explicit JSON true counts as confirmation.
    confirm = body.get("confirm") is True
    data = await run_in_threadpool(maintenance.restore_backup, st, name=name, confirm=confirm)
    return _ok(data)


@router.post("/admin/rebuild-index", dependencies=AUTH)
async def admin_rebuild_index(request: Request):
    data = await run_in_threadpool(maintenance.rebuild_model_index, _st(request))
    return _ok(data)


@router.get("/assistant/tasks", dependencies=AUTH)
async def assistant_tasks(request: Request):
    """Read-only task inbox.  Never claims plugin requests."""
    st = _st(request)
    try:
        data = await run_in_threadpool(maintenance.list_inbox_tasks, st)
    except ManjuError:
        raise
    except Exception as exc:  # noqa: BLE001 - structured read failure
        raise ManjuError(
            "E_INBOX_READ",
            f"读取任务收件箱失败：{type(exc).__name__}: {exc}",
            fix="检查 data/workbench.db 与 data/settings 是否可读，或重启工坊后重试",
            details={"error": f"{type(exc).__name__}: {exc}"},
            http_status=500,
        ) from exc
    return _ok(data)
