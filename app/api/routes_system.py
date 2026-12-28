"""Read-only ComfyUI diagnostics: captured console tail + history errors."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Request

from app.api.deps import require_token
from app.core import comfy_logs

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


@router.get("/comfyui/logs", dependencies=AUTH)
async def comfyui_logs(
    request: Request,
    tail: int = Query(80, ge=0, le=500),
    errors: int = Query(5, ge=0, le=20),
    history: int = Query(10, ge=0, le=50),
):
    """Captured ComfyUI console lines and structured execution errors.

    ``tail``     console lines (persisted by the helper process)
    ``errors``   how many recent history errors to return details for
    ``history``  how many ComfyUI history entries to inspect (0 disables)
    """
    data = await comfy_logs.get_comfyui_snapshot(
        _st(request), tail=tail, errors=errors, history_items=history
    )
    return {"ok": True, "data": data}
