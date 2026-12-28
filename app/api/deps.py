"""FastAPI dependencies: local single-user mode (no auth) + actor headers.

The project is a local, single-user workbench bound to 127.0.0.1 only; the user
explicitly asked for **no token/auth**.  ``require_token`` is kept as a no-op
dependency so existing route declarations and future optional auth remain
compatible without gating any endpoint.

Actor separation:

* ``owner``  — the browser UI (the human user).
* ``agent``  — the DSH plugin / AI assistant.
* ``system`` — internal calls.

Production / review / delete routes use :func:`assert_human_production`.  An
unconfirmed agent call no longer gets a hard 403: it returns a soft 409
``E_AI_CONFIRM_REQUIRED`` asking the AI to explain the operation to the user
first.  After the user explicitly confirms, the agent retries the same call
with ``X-Manju-AI-Confirmed: 1`` or ``?ai_confirm=1`` (tools expose this as
``ai_confirm: true``).  The confirmation is per request and is never persisted,
so it cannot turn into a global allow-list.  Every bypass is audited.
"""
from __future__ import annotations

import json
import logging
from typing import Any

from fastapi import Depends, Header, Request

from app.errors import ManjuError

AUDIT_LOGGER = logging.getLogger("manju.audit")

AI_CONFIRM_REQUIRED_MESSAGE = (
    "这个操作需要用户明确确认后才能执行。请 AI 先向用户说明将要操作的对象、数量与影响"
    "（例如入队 GPU 生成、覆盖成片、选择版本、审批、删除生成内容），"
    "得到用户明确“确认授权 AI 执行”后，再带 ai_confirm 标记重试本操作。"
)
AI_CONFIRM_REQUIRED_FIX = (
    "先向用户展示本次操作的对象/数量/影响并取得明确“确认授权 AI 执行”；重试时带 "
    "HTTP 头 X-Manju-AI-Confirmed: 1 或查询参数 ai_confirm=1（DSH 工具传 ai_confirm:true）。"
    "授权只对本次请求生效；未获用户确认时不要带，也不要伪造 owner 身份或绕过闸门。"
)


def _truthy(value: Any) -> bool:
    """Accept 1/true/yes/on from headers, query params or direct dict actors."""
    return str(value or "").strip().lower() in ("1", "true", "yes", "y", "on")


def require_token() -> None:
    """No-op: the local workbench does not authenticate requests."""
    return None


def actor_of(
    request: Request,
    x_manju_actor: str | None = Header(default=None, alias="X-Manju-Actor"),
    x_manju_agent_task: str | None = Header(default=None, alias="X-Manju-Agent-Task"),
    x_manju_ai_confirmed: str | None = Header(default=None, alias="X-Manju-AI-Confirmed"),
) -> dict[str, Any]:
    actor = (x_manju_actor or "owner").strip().lower()
    if actor not in ("owner", "agent", "system"):
        actor = "owner"
    ai_confirm = _truthy(x_manju_ai_confirmed) or _truthy(request.query_params.get("ai_confirm"))
    return {"actor": actor, "agent_task": x_manju_agent_task, "ai_confirm": bool(ai_confirm)}


def _audit_ai_confirmation(actor: dict[str, Any], request: Request | None) -> None:
    """Leave a durable trace whenever an agent bypasses the human-only gate."""
    path = request.url.path if request is not None else None
    method = request.method if request is not None else None
    payload = {
        "agent_task": actor.get("agent_task"),
        "method": method,
        "path": path,
        "authorized_by": "user",
        "authorization_evidence": "agent ai_confirm flag",
        "requires_user_confirmation": True,
    }
    AUDIT_LOGGER.warning(
        "AI 授权执行：agent 通过 ai_confirm 绕过人工闸门（%s %s，agent_task=%s）",
        method or "-", path or "-", actor.get("agent_task") or "-",
    )
    # Direct unit-test calls have no request context; log only, don't touch the
    # real workbench DB.  Real routes always pass a Request.
    if request is None:
        return
    try:
        from app.config import get_settings

        settings = getattr(getattr(request.app, "state", None), "settings", None) or get_settings()
        from app.core.ids import now_iso
        from app.db.conn import connect

        project_id = None
        path_params = getattr(request, "path_params", None) or {}
        if isinstance(path_params, dict):
            project_id = path_params.get("pid")
        conn = connect(settings.db_path)
        try:
            with conn:
                conn.execute(
                    "INSERT INTO events(project_id, ts, type, actor, payload_json) "
                    "VALUES (?,?,?,?,?)",
                    (project_id, now_iso(), "ai_confirm.used", "agent",
                     json.dumps(payload, ensure_ascii=False)),
                )
        finally:
            conn.close()
    except Exception as exc:  # audit must never break a legitimately confirmed call
        AUDIT_LOGGER.warning("写入 ai_confirm 审计事件失败（已记录日志）：%s", exc)


def assert_human_production(actor: dict[str, Any], *, request: Request | None = None) -> None:
    """Gate production/review/delete endpoints.

    * owner always passes;
    * agent passes only with a per-request user confirmation marker (and then
      leaves an audit trail);
    * agent without the marker, and system actors, receive a soft 409
      ``E_AI_CONFIRM_REQUIRED`` instead of the old hard 403.

    Keep this single gate so new production routes can reuse it.
    """
    actor_name = str(actor.get("actor") or "owner").strip().lower()
    if actor_name == "owner":
        return
    if actor_name == "agent" and _truthy(actor.get("ai_confirm")):
        _audit_ai_confirmation(actor, request)
        return
    raise ManjuError(
        "E_AI_CONFIRM_REQUIRED",
        AI_CONFIRM_REQUIRED_MESSAGE,
        fix=AI_CONFIRM_REQUIRED_FIX,
        details={
            "actor": actor.get("actor"),
            "agent_task": actor.get("agent_task"),
            "requires_user_confirmation": True,
        },
        http_status=409,
    )


def require_human_production(
    request: Request,
    actor: dict[str, Any] = Depends(actor_of),
) -> dict[str, Any]:
    """FastAPI dependency: owner, or an agent confirmed by the user for this call."""
    assert_human_production(actor, request=request)
    return actor
