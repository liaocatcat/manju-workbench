"""Batch operation endpoints shared by the platform UI.

The owner-facing UI exposes multi-select + one-click operations on every list
page.  Most batch actions can loop existing single-item APIs, but cancellation
and retry touch the queue/worker and are much safer (and faster) as one
transactional endpoint.  Keep this module focused on those cross-cutting
operations; resource-specific batch endpoints live with their own routes.
"""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import JSONResponse

from app.api.deps import actor_of, require_token
from app.core import jobs as jobs_mod
from app.db.conn import connect
from app.errors import ManjuError, ValidationError
from app.registry.loader import load_registry

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]
ACTIVE = ("queued", "submitting", "running")
RETRYABLE = ("failed", "cancelled", "interrupted")


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _ids(body: dict, *keys: str) -> list[str]:
    out: list[str] = []
    for key in keys:
        raw = body.get(key)
        if not isinstance(raw, list):
            continue
        for item in raw:
            sid = str(item or "").strip()
            if sid and sid not in out:
                out.append(sid)
    return out


@router.post("/batch/jobs/cancel", dependencies=AUTH)
async def batch_cancel_jobs(request: Request, body: dict = Body(default={}),
                            actor: dict = Depends(actor_of)):
    """Cancel selected jobs, all active jobs of a project, or every active job.

    Body: ``{job_ids?: [...], project_id?: str, all?: bool, confirm?: bool}``.
    With ``all`` (no project) active jobs across all projects are cancelled and
    ``confirm:true`` is mandatory.  Non-active jobs are reported as skipped.
    """
    st = _st(request)
    job_ids = _ids(body, "job_ids", "ids")
    project_id = str(body.get("project_id") or body.get("pid") or "").strip()
    all_flag = bool(body.get("all"))
    if not job_ids and not all_flag:
        raise ValidationError("缺少要取消的任务：job_ids / all / project_id+all", errors=[
            {"code": "E_VALIDATION", "message": "job_ids 或 all 至少提供一个"},
        ])
    conn = connect(st.db_path)
    try:
        if job_ids:
            marks = ",".join("?" for _ in job_ids)
            rows = conn.execute(
                f"SELECT id, project_id, status FROM jobs WHERE id IN ({marks})", job_ids
            ).fetchall()
        elif project_id:
            rows = conn.execute(
                "SELECT id, project_id, status FROM jobs WHERE project_id=? AND status IN ('queued','submitting','running') "
                "ORDER BY created_at ASC, id ASC",
                (project_id,),
            ).fetchall()
        else:
            # all projects: cancel every active job on the platform
            rows = conn.execute(
                "SELECT id, project_id, status FROM jobs WHERE status IN ('queued','submitting','running') "
                "ORDER BY created_at ASC, id ASC"
            ).fetchall()
    finally:
        conn.close()

    by_id = {r["id"]: dict(r) for r in rows}
    ordered = [by_id[j] for j in job_ids if j in by_id] if job_ids else [dict(r) for r in rows]
    active = [r for r in ordered if r["status"] in ACTIVE]
    skipped = [{"job_id": r["id"], "status": r["status"]} for r in ordered if r["status"] not in ACTIVE]
    missing = [j for j in job_ids if j not in by_id] if job_ids else []
    if active and not bool(body.get("confirm")):
        raise ManjuError(
            "E_CONFIRM_REQUIRED",
            f"将取消 {len(active)} 个排队/运行中的任务，需要确认",
            fix="带 confirm:true 重新提交，或在页面确认框中确认",
            http_status=409,
            details={"count": len(active), "job_ids": [r["id"] for r in active],
                     "project_id": project_id or None},
        )

    reg = load_registry(st)
    cancelled: list[str] = []
    requested: list[str] = []
    errors: list[dict] = []
    for row in active:
        try:
            await asyncio.to_thread(jobs_mod.cancel_job, reg, st, row["id"], actor=actor["actor"])
            cancelled.append(row["id"])
            if row["status"] in ("submitting", "running"):
                requested.append(row["id"])
        except Exception as exc:  # noqa: BLE001
            errors.append({"job_id": row["id"], "error": str(exc)})
    return _ok({
        "cancelled": len(cancelled), "requested": len(requested),
        "job_ids": cancelled, "requested_job_ids": requested,
        "skipped": skipped, "missing": missing, "errors": errors,
        "active": len(active),
    })


@router.post("/batch/jobs/retry", dependencies=AUTH)
async def batch_retry_jobs(request: Request, body: dict = Body(default={}),
                           actor: dict = Depends(actor_of)):
    """Retry selected failed/cancelled/interrupted jobs (each creates a new job)."""
    st = _st(request)
    job_ids = _ids(body, "job_ids", "ids")
    all_flag = bool(body.get("all"))
    project_id = str(body.get("project_id") or body.get("pid") or "").strip()
    if not job_ids and not all_flag:
        raise ValidationError("缺少要重试的任务：job_ids / all", errors=[
            {"code": "E_VALIDATION", "message": "job_ids 或 all 至少提供一个"},
        ])
    limit = max(1, min(int(body.get("limit") or 200), 500))
    conn = connect(st.db_path)
    try:
        if job_ids:
            marks = ",".join("?" for _ in job_ids)
            rows = conn.execute(
                f"SELECT id, project_id, status FROM jobs WHERE id IN ({marks})", job_ids
            ).fetchall()
        elif project_id:
            rows = conn.execute(
                "SELECT id, project_id, status FROM jobs WHERE project_id=? AND status IN ('failed','cancelled','interrupted') "
                "ORDER BY finished_at DESC, created_at DESC LIMIT ?", (project_id, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, project_id, status FROM jobs WHERE status IN ('failed','cancelled','interrupted') "
                "ORDER BY finished_at DESC, created_at DESC LIMIT ?", (limit,),
            ).fetchall()
    finally:
        conn.close()
    by_id = {r["id"]: dict(r) for r in rows}
    if job_ids:
        ordered = [by_id[j] for j in job_ids if j in by_id]
        missing = [j for j in job_ids if j not in by_id]
    else:
        ordered = [dict(r) for r in rows]
        missing = []
    skipped = [{"job_id": r["id"], "status": r["status"]} for r in ordered if r["status"] not in RETRYABLE]
    retryable = [r for r in ordered if r["status"] in RETRYABLE]
    if retryable and not bool(body.get("confirm", True)):
        raise ManjuError(
            "E_CONFIRM_REQUIRED",
            f"将重试 {len(retryable)} 个任务，需要确认",
            fix="带 confirm:true 重新提交",
            http_status=409,
            details={"count": len(retryable), "job_ids": [r["id"] for r in retryable]},
        )

    reg = load_registry(st)
    new_job_ids: list[str] = []
    errors: list[dict] = []
    for row in retryable:
        try:
            res = await asyncio.to_thread(jobs_mod.retry_job, reg, st, row["id"], actor=actor["actor"])
            new_job_ids.append(res["job"]["id"])
        except Exception as exc:  # noqa: BLE001
            errors.append({"job_id": row["id"], "error": str(exc)})
    return _ok({
        "retried": len(new_job_ids), "job_ids": new_job_ids,
        "source_job_ids": [r["id"] for r in retryable],
        "skipped": skipped, "missing": missing, "errors": errors,
    })
