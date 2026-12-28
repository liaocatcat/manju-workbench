"""DSH integration + AI assistant API (inbox/polling bridge).

DSH Desktop denies ordinary browser access to its own port by default, so the
workbench does **not** call DSH over HTTP.  Instead the ``dsh-manju-workbench``
plugin (inside DSH) announces itself via ``POST /api/integrations/dsh/hello``
and polls ``GET /api/assistant/inbox`` for assistant requests; it posts turn
results back to ``POST /api/assistant/inbox/result``.

Endpoints
---------
POST /api/integrations/dsh/hello   plugin heartbeat (loopback origin)
GET  /api/integrations/dsh         current bridge status (from heartbeat)
POST /api/health/check             programmatic DSH <-> workbench probe (no AI/chat)
GET  /api/assistant/status         status + conversation summary
GET  /api/assistant/messages       full conversation + DSH status
POST /api/assistant/chat           enqueue a user message for the DSH agent
POST /api/assistant/poll           wait/enqueue continuation for a running turn
POST /api/assistant/cancel         stop the running turn
POST /api/assistant/reset          start a new conversation
GET  /api/assistant/inbox          plugin side: claim pending requests
POST /api/assistant/inbox/result   plugin side: post heartbeat / final result
"""
from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request

from app import __version__
from app.api.deps import require_human_production, require_token
from app.api.routes_knowledge import KNOWLEDGE_REF_MAX, knowledge_refs
from app.core import dsh_bridge as bridge
from app.core.ids import new_id, now_iso
from app.errors import ConflictError, ManjuError, ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]
# How long POST /assistant/chat waits for a just-requested cancel to be
# acknowledged by the plugin before asking the user to retry (avoids racing
# sessionController.cancel against a brand-new prompt).
CANCEL_ACK_WAIT_SECONDS = 2.5
TZ = timezone(timedelta(hours=8))
DSH_HISTORY_MAX_MESSAGES = 1000
DSH_HISTORY_TIMEOUT_SECONDS = 20.0
DSH_AUTO_SYNC_TIMEOUT_SECONDS = 5.0


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any) -> dict:
    return {"ok": True, "data": data}


def _wait_ms(value: Any, default: int = 0) -> int:
    try:
        num = int(float(value))
    except (TypeError, ValueError):
        return default
    return max(0, min(120000, num))


def _clean_knowledge_ids(value: Any, *, limit: int = KNOWLEDGE_REF_MAX) -> list[str]:
    """Trim/dedupe requested knowledge ids (ordered, capped at ``limit``)."""
    if not isinstance(value, (list, tuple)):
        return []
    out: list[str] = []
    for raw in value:
        kid = str(raw or "").strip()
        if not kid or kid in out:
            continue
        out.append(kid)
        if len(out) >= limit:
            break
    return out


def _status_of(conv: dict) -> str:
    if conv.get("running"):
        pending = [str(x) for x in (conv.get("pending_input") or []) if str(x)]
        batches = [b for b in (conv.get("pending_questions") or []) if isinstance(b, dict)]
        has_active_question = any(
            b.get("status") in bridge.QUESTION_ACTIVE_STATUSES for b in batches
        )
        has_answered_question = any(b.get("status") == "answered" for b in batches)
        if has_active_question:
            return "input-required"
        # Non-question interactions (approval, plan review, ...) still require
        # the DSH surface.  A stale 'question' marker after an answer was
        # accepted must not drop the UI back into input-required while the
        # plugin finishes admitting the answer.
        if any(item != "question" for item in pending):
            return "input-required"
        if "question" in pending and not has_answered_question:
            return "input-required"
        return "running"
    msgs = conv.get("messages") or []
    for msg in reversed(msgs):
        if msg.get("role") == "assistant":
            if msg.get("status") == "error":
                return "error"
            break
    return "idle"


def _last_error(conv: dict) -> str | None:
    msgs = conv.get("messages") or []
    for msg in reversed(msgs):
        if msg.get("role") == "assistant":
            if msg.get("status") == "error":
                return str(msg.get("error") or msg.get("content") or "")
            return None
    return None


def _data_from_conv(conv: dict, dsh: dict, *, status: str | None = None, reply: str = "",
                    pending_input: list | None = None, error: str | None = None,
                    error_code: str | None = None, fix: str | None = None,
                    extra: dict | None = None) -> dict:
    if status is None:
        status = _status_of(conv)
    if error is None and status == "error":
        error = _last_error(conv)
    out = {
        "conversation_id": conv.get("id"),
        "conversation_title": conv.get("title"),
        "session_id": conv.get("session_id"),
        "messages": conv.get("messages", []),
        "running": bool(conv.get("running", False)),
        "status": status,
        "reply": reply,
        "pending_input": pending_input if pending_input is not None else (conv.get("pending_input") or []),
        "pending_questions": bridge._visible_question_batches(conv),
        "dsh": dsh,
        "error": error,
        "error_code": error_code,
        "fix": fix,
    }
    if extra:
        out.update(extra)
    return out


def _append_placeholder(conv: dict) -> None:
    conv.setdefault("messages", []).append(
        {"id": new_id("msg"), "role": "assistant", "content": "", "ts": now_iso(), "status": "running"}
    )


def _dsh_brief(probe: dict) -> dict:
    """Compact DSH status for the model picker (drops the full model catalog)."""
    keys = (
        "url",
        "origin",
        "route",
        "connected",
        "assistant",
        "version",
        "service",
        "source",
        "updated_at",
        "age_seconds",
        "error",
    )
    return {key: probe.get(key) for key in keys if key in probe}


async def _wait_turn(st, request_id: str, wait_ms: int, conversation_id: str | None = None) -> dict:
    """Optionally wait for a turn to finish (used only when caller passes wait_ms > 0)."""
    conv = bridge.load_conversation(st, conversation_id)
    if wait_ms <= 0:
        return conv
    deadline = time.time() + wait_ms / 1000.0
    while time.time() < deadline:
        if not conv.get("running") or conv.get("active_request_id") != request_id:
            break
        await asyncio.sleep(0.25)
        conv = bridge.load_conversation(st, conversation_id)
    return conv


def _fresh_active_requests(st, conv: dict) -> list[dict]:
    """Chat/poll requests for this conversation whose plugin heartbeat is fresh."""
    return [
        req for req in bridge.active_requests(
            st,
            conversation_id=str(conv.get("id") or ""),
            session_id=conv.get("session_id"),
        )
        if bridge.request_is_fresh(req)
    ]


def _settle_interrupted_placeholder(conv: dict, text: str = "（上次回复已中断）") -> None:
    """Finalize a leftover running assistant placeholder so it stops spinning."""
    placeholder = bridge._assistant_placeholder(conv)
    if placeholder is None:
        return
    placeholder["status"] = "done"
    placeholder["content"] = placeholder.get("content") or text
    bridge.finalize_message_process(placeholder, "done")


def _heal_no_session_turn(st, conv: dict, text: str = "助手启动被中断（未建立 DSH 会话），请重新发送。") -> None:
    """A turn marked running without a DSH session can never be resumed; fail it cleanly."""
    bridge.finish_active_requests(
        st,
        conversation_id=str(conv.get("id") or ""),
        session_id=conv.get("session_id"),
    )
    placeholder = bridge._assistant_placeholder(conv)
    if placeholder is not None:
        placeholder["status"] = "error"
        placeholder["content"] = placeholder.get("content") or text
        placeholder["error"] = placeholder.get("error") or text
        bridge.finalize_message_process(placeholder, "error")
    conv["running"] = False
    conv["pending_input"] = []
    conv["pending_questions"] = []
    conv["active_request_id"] = None
    bridge.save_conversation(st, conv)


def _pending_cancel_requests(st, conv: dict) -> list[dict]:
    return [
        item for item in bridge.load_inbox(st)
        if item.get("type") == "cancel"
        and item.get("status") != "done"
        and bridge._request_matches(
            item,
            conversation_id=str(conv.get("id") or ""),
            session_id=conv.get("session_id"),
        )
    ]


async def _wait_pending_cancels(st, conv: dict, *, timeout: float = 2.5) -> bool:
    """Wait briefly for the plugin to process a just-requested cancel.

    Sending a new message while the cancel request is still queued can race
    ``sessionController.cancel`` against the new prompt (the cancel would kill
    the brand-new turn).  Wait for the plugin ack; if it never comes (plugin
    offline) the caller should ask the user to retry instead of racing.
    """
    pending = _pending_cancel_requests(st, conv)
    if not pending:
        return True
    ids = {str(x.get("id") or "") for x in pending}
    deadline = time.time() + timeout
    while time.time() < deadline:
        await asyncio.sleep(0.12)
        items = bridge.load_inbox(st)
        done_ids = {str(x.get("id") or "") for x in items if x.get("status") == "done"}
        if ids <= done_ids:
            return True
    return False


# ------------------------------------------------- DSH session history sync
def _iso_from_ms(value: Any) -> str | None:
    try:
        ms = float(value)
    except (TypeError, ValueError):
        return None
    if ms <= 0:
        return None
    try:
        return datetime.fromtimestamp(ms / 1000.0, tz=TZ).isoformat(timespec="seconds")
    except (OverflowError, OSError, ValueError):
        return None


def _history_norm(text: Any) -> str:
    return " ".join(str(text or "").split())


async def _plugin_roundtrip(st, req_type: str, payload: dict | None = None, *,
                            timeout: float = 10.0) -> dict:
    """Ask the DSH plugin for one inbox round-trip (history/sessions/health-like)."""
    request_id = new_id("areq")
    req: dict[str, Any] = {"id": request_id, "type": req_type, "created_at": now_iso()}
    if payload:
        req.update(payload)
    bridge.enqueue_request(st, req)
    deadline = time.time() + max(0.2, float(timeout))
    try:
        while time.time() < deadline:
            item = bridge.find_request(st, request_id)
            if item is not None and item.get("status") == "done":
                result = item.get("result")
                return result if isinstance(result, dict) else {"ok": False, "error": "DSH 插件返回空结果"}
            await asyncio.sleep(0.05)
        return {"ok": False, "error": "DSH 插件未在限定时间内回复（可能未重载或离线）", "timeout": True}
    finally:
        bridge.remove_request(st, request_id)


def _dsh_history_messages(conv: dict, history: dict) -> tuple[list[dict], dict]:
    """Convert plugin DSH turns into workbench messages.

    The DSH session is the source of truth: its completed turns include messages
    typed directly in DSH Desktop as well as workbench prompts.  Existing
    workbench messages are matched by normalized content so ids / knowledge
    refs / process survive the rebuild.
    """
    old = [m for m in (conv.get("messages") or []) if isinstance(m, dict)]
    old_users = [m for m in old if m.get("role") == "user"]
    old_assistants = [m for m in old if m.get("role") == "assistant"]
    old_ids = {str(m.get("id") or "") for m in old if m.get("id")}
    used: set[str] = set()
    turns = history.get("turns") if isinstance(history.get("turns"), list) else []
    running = bool(history.get("running"))
    out: list[dict] = []
    for turn in turns:
        if not isinstance(turn, dict):
            continue
        turn_open = bool(turn.get("open"))
        users = [u for u in (turn.get("users") or []) if isinstance(u, dict)]
        added_user = False
        for u in users:
            text = str(u.get("text") or "").strip()
            if not text:
                continue
            msg: dict[str, Any] = {
                "id": new_id("msg"), "role": "user", "content": text,
                "ts": str(u.get("ts") or now_iso()), "status": "done",
            }
            match = next(
                (m for m in old_users if str(m.get("id") or "") not in used
                 and _history_norm(m.get("content")) == _history_norm(text)),
                None,
            )
            if match is not None:
                used.add(str(match.get("id") or ""))
                if match.get("id"):
                    msg["id"] = match["id"]
                if match.get("knowledge_refs"):
                    msg["knowledge_refs"] = match["knowledge_refs"]
                if match.get("ts"):
                    msg["ts"] = match["ts"]
            out.append(msg)
            added_user = True
        assistant = turn.get("assistant") if isinstance(turn.get("assistant"), dict) else None
        if assistant is not None:
            atext = str(assistant.get("text") or "").strip()
            if atext or (turn_open and running):
                status = "running" if (turn_open and running) else "done"
                amsg: dict[str, Any] = {
                    "id": new_id("msg"), "role": "assistant", "content": atext,
                    "ts": str(assistant.get("ts") or now_iso()), "status": status,
                }
                match = next(
                    (m for m in old_assistants if str(m.get("id") or "") not in used
                     and _history_norm(m.get("content")) == _history_norm(atext)),
                    None,
                )
                if match is not None:
                    used.add(str(match.get("id") or ""))
                    if match.get("id"):
                        amsg["id"] = match["id"]
                    if match.get("process"):
                        amsg["process"] = match["process"]
                    if match.get("process_ts") is not None:
                        amsg["process_ts"] = match["process_ts"]
                    if match.get("ts"):
                        amsg["ts"] = match["ts"]
                out.append(amsg)
        elif turn_open and running and added_user:
            out.append({"id": new_id("msg"), "role": "assistant", "content": "",
                        "ts": now_iso(), "status": "running"})
    if not out and old:
        return old, {
            "turns": 0, "dsh_messages": 0, "previous_messages": len(old),
            "imported": 0, "dropped": 0, "empty": True,
        }
    dropped = sum(1 for m in old if str(m.get("id") or "") not in used)
    imported = sum(1 for m in out if str(m.get("id") or "") not in old_ids)
    stats = {
        "turns": len(turns),
        "dsh_messages": len(out),
        "previous_messages": len(old),
        "imported": imported,
        "dropped": dropped,
    }
    return out, stats


def _history_title(conv: dict, history: dict, messages: list[dict]) -> None:
    current = str(conv.get("title") or "").strip()
    if current and current != "新对话":
        return
    title = str(history.get("title") or "").strip()
    if not title:
        first = next((m for m in messages if m.get("role") == "user" and str(m.get("content") or "").strip()), None)
        if first is not None:
            one = " ".join(str(first.get("content")).split())
            title = one[:40] + ("…" if len(one) > 40 else "")
    if title:
        conv["title"] = title[:80]


async def _sync_dsh_history(st, conv: dict, *, session_id: str,
                            max_messages: int = DSH_HISTORY_MAX_MESSAGES,
                            timeout: float = DSH_HISTORY_TIMEOUT_SECONDS) -> tuple[dict, dict]:
    """Fetch the DSH session history and rebuild the workbench conversation."""
    res = await _plugin_roundtrip(
        st, "dsh_history",
        {"session_id": session_id, "max_messages": int(max_messages)},
        timeout=timeout,
    )
    if not res.get("ok"):
        raise ManjuError(
            "E_DSH_HISTORY",
            str(res.get("error") or "读取 DSH 历史失败"),
            fix="确认 DSH 在线且 dsh-manju-workbench 插件已重载；稍后重试",
            http_status=503,
        )
    messages, stats = _dsh_history_messages(conv, res)
    running = bool(res.get("running"))
    pending = [str(x) for x in (res.get("pending_input") or []) if str(x)]
    if running and (not messages or messages[-1].get("role") != "assistant"
                    or messages[-1].get("status") != "running"):
        messages.append({"id": new_id("msg"), "role": "assistant", "content": "",
                         "ts": now_iso(), "status": "running"})
    conv["session_id"] = session_id
    if messages or not conv.get("messages"):
        conv["messages"] = messages
    _history_title(conv, res, conv.get("messages") or [])
    if res.get("cursor") is not None:
        try:
            conv["after_seq"] = int(res["cursor"])
        except (TypeError, ValueError):
            pass
    conv["running"] = running
    conv["pending_input"] = pending if running else []
    conv["active_request_id"] = None
    bridge.save_conversation(st, conv)
    stats.update({
        "session_id": session_id,
        "title": str(res.get("title") or ""),
        "running": running,
        "pending_input": pending if running else [],
        "has_more": bool(res.get("has_more")),
        "records_count": res.get("records_count"),
        "dsh_messages": len(conv.get("messages") or []),
    })
    return conv, stats


def _continuity_context_entry(segment: dict, ep: int, info: dict) -> dict:
    enabled = bool(info.get("enabled"))
    target = str(info.get("target") or "")
    prev_code = str(info.get("prev_segment_code") or "")
    prev_ver = info.get("prev_clip_version")
    prev_tag = f"上一段 {prev_code} 选中视频" + (f" v{prev_ver}" if prev_ver is not None else "")
    note = ""
    prompt_effect = ""
    if enabled:
        if target == "reference":
            note = f"生成时用{prev_tag}的最后一帧替换本段最优先参考图（<Picture 1>）"
            prompt_effect = "提示词里的 <Picture 1> 将对应上一段尾帧；其余 <Picture N> 编号不变"
        else:
            note = f"生成时用{prev_tag}的最后一帧替换本段首帧"
            prompt_effect = "<Picture 1> 对应上一段尾帧" + (
                "；<Picture 2> 仍为本段关键帧" if info.get("mode") == "fl2va" else ""
            )
    return {
        "segment_id": segment.get("id"),
        "code": segment.get("code"),
        "idx": segment.get("idx"),
        "ep": ep,
        "mode": info.get("mode"),
        "enabled": enabled,
        "target": target if enabled else "",
        "target_label": info.get("target_label") or "",
        "prev_segment": prev_code or None,
        "prev_segment_idx": info.get("prev_segment_idx"),
        "prev_clip_id": info.get("prev_clip_id"),
        "prev_clip_version": prev_ver,
        "prev_ready": bool(info.get("prev_ready")),
        "note": note,
        "prompt_effect": prompt_effect,
        "warnings": list(info.get("warnings") or []),
    }


def _continuity_context_hint(context: dict) -> dict:
    """Extract the video-page segment reference the floating assistant attached."""
    sid = str(context.get("video_segment_id") or context.get("segment_id") or "").strip()
    code = str(context.get("video_segment_code") or context.get("segment_code") or "").strip()
    raw_idx = context.get("video_segment_idx")
    if raw_idx is None:
        raw_idx = context.get("segment_idx")
    try:
        idx = int(raw_idx) if raw_idx not in (None, "") else None
    except (TypeError, ValueError):
        idx = None
    try:
        ep = int(context.get("video_ep") or context.get("ep") or 1)
    except (TypeError, ValueError):
        ep = 1
    return {"id": sid, "code": code, "idx": idx, "ep": ep}


def _enrich_assistant_context(st, context: dict | None) -> dict | None:
    """Add a compact video-continuity summary to the assistant's context.

    This is how the AI notices an enabled 「接上一段尾帧」 setting: both the
    project-wide enabled segments and (when opened from the video page) the
    current segment are described in ``context.video_continuity``.
    """
    if not isinstance(context, dict):
        return context
    pid = str(context.get("project_id") or "").strip()
    hint = _continuity_context_hint(context)
    if not pid and not hint.get("id"):
        return context
    try:
        from app.core import continuity, store
        from app.db.conn import connect
        from app.registry.loader import load_registry

        reg = load_registry(st)
        conn = connect(st.db_path)
        try:
            if pid:
                store.get_project(conn, pid)
                rows = conn.execute(
                    "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id "
                    "WHERE s.project_id=? ORDER BY e.idx, s.idx", (pid,),
                ).fetchall()
            elif hint.get("id"):
                rows = conn.execute(
                    "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id "
                    "WHERE s.id=?", (hint["id"],),
                ).fetchall()
                if rows:
                    pid = str(rows[0]["project_id"])
            else:
                rows = []
            entries: list[dict] = []
            current: dict | None = None
            for r in rows:
                segment = dict(r)
                ep = int(segment.get("ep_idx") or 1)
                seg = int(segment.get("idx") or 1)
                try:
                    plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
                    mode = continuity.mode_for_segment(conn, segment, plan)
                except Exception:  # noqa: BLE001 - context enrichment is best-effort
                    mode = continuity.mode_for_segment(conn, segment)
                info = continuity.continuity_info(conn, segment, mode, settings=st)
                entry = _continuity_context_entry(segment, ep, info)
                matched = (
                    (hint.get("id") and hint["id"] == segment.get("id"))
                    or (hint.get("code") and hint["code"] == segment.get("code"))
                    or (hint.get("idx") is not None and hint["idx"] == seg and hint.get("ep") == ep)
                )
                if matched:
                    current = entry
                if entry["enabled"]:
                    entries.append(entry)
            if not entries and current is None:
                return context
            out = dict(context)
            summary_parts = []
            for e in entries:
                if e["target"] == "reference":
                    summary_parts.append(f"{e['code']} → 最优先参考图（上一段 {e['prev_segment']} 尾帧）")
                else:
                    summary_parts.append(f"{e['code']} → 本段首帧（上一段 {e['prev_segment']} 尾帧）")
            out["video_continuity"] = {
                "enabled": bool(entries),
                "segments": entries,
                "current_segment": current,
                "summary": "；".join(summary_parts),
                "hint": (
                    "以上为当前项目已开启「接上段尾帧」的段：生成视频时平台会自动提取上一段选中视频的最后一帧，"
                    "按 target 替换本段首帧（i2va/fl2va）或最优先参考图 <Picture 1>（ref2va）。"
                    "分析/改写提示词、排查画面连续性或解释生成参数时请按 prompt_effect 对齐 <Picture N> 含义；"
                    "可通过 PUT /api/segments/{sid}/video-continuity 或 POST /api/projects/{pid}/video-continuity/batch 调整。"
                ),
            }
            return out
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - never block assistant chat on context enrichment
        return context


# ------------------------------------------------------------------ integration
@router.post("/integrations/dsh/hello", dependencies=AUTH)
async def dsh_hello(request: Request, body: dict = Body(default={})):
    st = _st(request)
    extra: dict[str, Any] = {}
    if "models" in body:
        extra["models"] = body.get("models")
    if "default_model" in body:
        extra["default_model"] = body.get("default_model")
    if "dsh_default_model" in body:
        extra["dsh_default_model"] = body.get("dsh_default_model")
    saved = await asyncio.to_thread(
        bridge.save_integration,
        st,
        origin=str(body.get("origin") or ""),
        route=str(body.get("route") or bridge.DEFAULT_DSH_ROUTE),
        assistant=bool(body.get("assistant", True)),
        version=body.get("version"),
        **extra,
    )
    return _ok(saved)


@router.get("/integrations/dsh", dependencies=AUTH)
async def dsh_integration(request: Request):
    st = _st(request)
    return _ok(await bridge.probe_integration(st))


@router.post("/health/check", dependencies=AUTH)
async def health_check(request: Request, body: dict = Body(default={})):
    """Programmatic DSH <-> workbench self-check.

    No AI turn, no chat message and no conversation/session is created.  The
    plugin already heartbeats (``hello``) and polls the inbox; this endpoint
    adds a round-trip probe request that the plugin answers without touching
    DSH's session controller.  The temporary request is removed from the inbox
    after the probe completes, so repeated checks leave no history behind.
    """
    st = _st(request)
    timeout_ms = _wait_ms(body.get("timeout_ms"), 2500)
    if timeout_ms <= 0:
        timeout_ms = 2500
    timeout_ms = min(timeout_ms, 8000)
    request_id = new_id("areq")
    bridge.enqueue_request(st, {"id": request_id, "type": "health", "created_at": now_iso()})
    started = time.perf_counter()
    probe_result: dict | None = None
    deadline = time.time() + timeout_ms / 1000.0
    while time.time() < deadline:
        item = bridge.find_request(st, request_id)
        if item is not None and item.get("status") == "done" and isinstance(item.get("result"), dict):
            probe_result = item["result"]
            break
        await asyncio.sleep(0.05)
    latency_ms = round((time.perf_counter() - started) * 1000, 1)
    bridge.remove_request(st, request_id)

    dsh_full = await bridge.probe_integration(st)
    dsh = {key: value for key, value in dsh_full.items() if key != "models"}
    dsh["models_count"] = len(dsh_full.get("models") or [])
    probe_ok = bool(
        isinstance(probe_result, dict)
        and probe_result.get("ok") is True
        and probe_result.get("service") == "dsh-manju-workbench"
    )
    if probe_ok:
        probe_error = None
    elif probe_result is not None:
        probe_error = "DSH 插件返回了非探针回执（可能仍是旧版插件，请重载 dsh-manju-workbench 后再试）"
    else:
        probe_error = "DSH 插件未在限定时间内回复程序性探针（心跳" + (
            "仍新鲜" if dsh_full.get("connected") else "已失效"
        ) + "）"
    probe: dict[str, Any] = {
        "ok": probe_ok,
        "latency_ms": latency_ms,
        "request_id": request_id,
        "error": probe_error,
    }
    if isinstance(probe_result, dict):
        probe["plugin"] = {key: value for key, value in probe_result.items() if key != "ok"}
    dsh["probe"] = probe
    workbench = {
        "ok": True,
        "service": "manju-workbench",
        "version": __version__,
        "url": str(request.base_url).rstrip("/"),
    }
    overall = bool(workbench["ok"] and dsh_full.get("connected") and probe_ok)
    return _ok(
        {
            "ok": overall,
            "mode": "programmatic",
            "ai_invoked": False,
            "conversation_created": False,
            "checked_at": now_iso(),
            "workbench": workbench,
            "dsh": dsh,
        }
    )


# -------------------------------------------------------------------- assistant
@router.get("/assistant/status", dependencies=AUTH)
async def assistant_status(request: Request):
    st = _st(request)
    dsh = await bridge.probe_integration(st)
    conv = bridge.load_conversation(st)
    return _ok(
        {
            "conversation_id": conv.get("id"),
            "conversation_title": conv.get("title"),
            "conversations_count": len(bridge.load_conversations(st)),
            "session_id": conv.get("session_id"),
            "messages_count": len(conv.get("messages") or []),
            "running": bool(conv.get("running", False)),
            "status": _status_of(conv),
            "pending_input": conv.get("pending_input") or [],
            "pending_questions": bridge._visible_question_batches(conv),
            "dsh": dsh,
            "selected_model": dsh.get("selected_model"),
            "default_model": dsh.get("default_model"),
            "dsh_default_model": dsh.get("dsh_default_model"),
            "models_count": len(dsh.get("models") or []),
            "updated_at": conv.get("updated_at"),
        }
    )


@router.get("/assistant/models", dependencies=AUTH)
async def assistant_models(request: Request):
    st = _st(request)
    dsh = await bridge.probe_integration(st)
    return _ok(
        {
            "models": dsh.get("models") or [],
            "default_model": dsh.get("default_model"),
            "dsh_default_model": dsh.get("dsh_default_model"),
            "selected_model": bridge.load_assistant_model(st),
            "dsh": _dsh_brief(dsh),
        }
    )


@router.put("/assistant/model", dependencies=AUTH)
async def assistant_set_model(request: Request, body: dict = Body(default={})):
    st = _st(request)
    selection = bridge.clean_model_selection(body)
    if not selection:
        raise ValidationError(
            "缺少 provider/model：二者都必须是非空字符串",
            errors=[{"code": "E_VALIDATION", "message": "provider/model 必填"}],
            fix="传入 {provider, model, reasoningEffort?}；从 GET /api/assistant/models 的目录中选",
        )
    integ = bridge.load_integration(st)
    models = integ.get("models") or []
    entry = next(
        (item for item in models
         if item.get("provider") == selection["provider"] and item.get("model") == selection["model"]),
        None,
    )
    if models and entry is None:
        raise ValidationError(
            f"模型不在 DSH 模型目录中：{selection['provider']}/{selection['model']}",
            errors=[{"code": "E_VALIDATION", "message": "模型不在目录中"}],
            fix="先 GET /api/assistant/models 查看可用模型（目录由 DSH 插件 hello 上报）；刷新 DSH 连接后重试",
        )
    effort = selection.get("reasoningEffort")
    reasoning = entry.get("reasoning") if isinstance(entry, dict) else None
    if effort and isinstance(reasoning, dict):
        allowed = [
            str(e.get("id"))
            for e in (reasoning.get("efforts") or [])
            if isinstance(e, dict) and e.get("id")
        ]
        if allowed and effort not in allowed:
            raise ValidationError(
                f"思考深度不在该模型的可选范围内：{effort}（可选：{', '.join(allowed)}）",
                errors=[{"code": "E_VALIDATION", "message": "不支持该思考深度"}],
                fix="从该模型的 reasoning.efforts 里选择；留空表示跟随模型默认",
            )
    saved = bridge.save_assistant_model(st, selection)
    return _ok({"selected_model": saved, "default_model": integ.get("default_model")})


@router.delete("/assistant/model", dependencies=AUTH)
async def assistant_clear_model(request: Request):
    st = _st(request)
    bridge.clear_assistant_model(st)
    integ = bridge.load_integration(st)
    return _ok({"selected_model": None, "default_model": integ.get("default_model")})


@router.get("/assistant/messages", dependencies=AUTH)
async def assistant_messages(request: Request, sync_dsh: bool = Query(default=False)):
    st = _st(request)
    conv = bridge.load_conversation(st)
    dsh = await bridge.probe_integration(st)
    # Best-effort auto-sync from the DSH session (source of truth).  Skipped
    # while a workbench turn is running or when DSH is offline; explicit
    # POST /assistant/sync reports errors instead of hiding them.
    if sync_dsh and conv.get("session_id") and not conv.get("running") and dsh.get("connected"):
        try:
            conv, _stats = await _sync_dsh_history(
                st, conv, session_id=str(conv["session_id"]),
                timeout=DSH_AUTO_SYNC_TIMEOUT_SECONDS,
            )
        except ManjuError:
            conv = bridge.load_conversation(st)
        dsh = await bridge.probe_integration(st)
    return _ok(_data_from_conv(conv, dsh))


@router.get("/assistant/dsh/sessions", dependencies=AUTH)
async def assistant_dsh_sessions(request: Request):
    """List DSH-side conversations visible to the plugin, annotated with links."""
    st = _st(request)
    res = await _plugin_roundtrip(st, "dsh_sessions", {}, timeout=10.0)
    if not res.get("ok"):
        raise ManjuError(
            "E_DSH_SESSIONS",
            str(res.get("error") or "读取 DSH 会话列表失败"),
            fix="确认 DSH 在线且 dsh-manju-workbench 插件已重载；稍后重试",
            http_status=503,
        )
    convs = bridge.load_conversations(st)
    active = bridge.load_conversation(st)
    by_session = {str(c.get("session_id")): c for c in convs if c.get("session_id")}
    sessions: list[dict[str, Any]] = []
    for raw in res.get("sessions") or []:
        if not isinstance(raw, dict):
            continue
        sid = str(raw.get("session_id") or "").strip()
        if not sid:
            continue
        origin = str(raw.get("origin") or "")
        if origin == "subagent":
            continue
        linked = by_session.get(sid)
        if raw.get("blank") and linked is None:
            continue
        updated_ms = raw.get("updated_at_ms")
        try:
            updated_num = int(updated_ms or 0)
        except (TypeError, ValueError):
            updated_num = 0
        title = str(raw.get("title") or "").strip()
        if not title and linked is not None:
            title = str(linked.get("title") or "").strip()
        if not title:
            short = sid[len("session-"):][:8] if sid.startswith("session-") else sid[:8]
            title = f"DSH 会话 {short}"
        sessions.append({
            "session_id": sid,
            "title": title,
            "updated_at": _iso_from_ms(updated_num),
            "updated_at_ms": updated_num,
            "running": bool(raw.get("running")),
            "blank": bool(raw.get("blank")),
            "cwd": str(raw.get("cwd") or ""),
            "origin": origin or None,
            "linked": linked is not None,
            "linked_conversation_id": str(linked.get("id")) if linked is not None else None,
            "linked_conversation_title": str(linked.get("title") or "") if linked is not None else None,
            "is_current_session": bool(active.get("session_id") == sid),
        })
    sessions.sort(key=lambda s: (int(s.get("updated_at_ms") or 0)), reverse=True)
    sessions = sessions[:80]
    return _ok({
        "sessions": sessions,
        "total": len(sessions),
        "current_session_id": active.get("session_id"),
        "current_conversation_id": active.get("id"),
    })


@router.post("/assistant/sync", dependencies=AUTH)
async def assistant_sync(request: Request, body: dict = Body(default={})):
    """Pull the linked DSH session history into the current conversation."""
    st = _st(request)
    conv_id = str(body.get("conversation_id") or "").strip() or None
    conv = bridge.load_conversation(st, conv_id)
    if conv.get("running"):
        raise ConflictError(
            "助手正在运行，暂不能同步 DSH 历史",
            fix="等待当前回合完成或先点「停止」，再同步 DSH 历史",
        )
    session_id = str(body.get("session_id") or conv.get("session_id") or "").strip()
    if not session_id:
        raise ValidationError(
            "当前会话尚未关联 DSH 会话",
            fix="打开「DSH 历史」导入一个 DSH 会话，或先发送一条消息建立会话",
        )
    if conv.get("session_id") and session_id != str(conv.get("session_id")):
        raise ConflictError(
            "当前会话已关联其他 DSH 会话",
            fix="请在「DSH 历史」里导入为新对话，避免覆盖当前对话",
        )
    if not conv.get("session_id") and conv.get("messages"):
        raise ConflictError(
            "当前会话已有消息但未关联 DSH 会话",
            fix="请在「DSH 历史」里导入为新对话，避免覆盖现有消息",
        )
    try:
        max_messages = int(body.get("max_messages") or DSH_HISTORY_MAX_MESSAGES)
    except (TypeError, ValueError):
        max_messages = DSH_HISTORY_MAX_MESSAGES
    max_messages = max(50, min(max_messages, 3000))
    conv, stats = await _sync_dsh_history(st, conv, session_id=session_id, max_messages=max_messages)
    dsh = await bridge.probe_integration(st)
    return _ok({**_data_from_conv(conv, dsh), "sync": stats})


@router.post("/assistant/conversations/import-dsh", dependencies=AUTH)
async def assistant_import_dsh(request: Request, body: dict = Body(default={})):
    """Open/import one DSH-side conversation as a workbench conversation."""
    st = _st(request)
    session_id = str(body.get("session_id") or "").strip()
    if not session_id:
        raise ValidationError("缺少 session_id", fix="从「DSH 历史」列表里选择一个 DSH 会话")
    try:
        max_messages = int(body.get("max_messages") or DSH_HISTORY_MAX_MESSAGES)
    except (TypeError, ValueError):
        max_messages = DSH_HISTORY_MAX_MESSAGES
    max_messages = max(50, min(max_messages, 3000))
    convs = bridge.load_conversations(st)
    existing = next((c for c in convs if str(c.get("session_id") or "") == session_id), None)
    if existing is not None:
        bridge.select_conversation(st, existing["id"])
        if existing.get("running"):
            conv = existing
            stats = {"skipped": "running", "running": True, "imported": 0}
        else:
            conv, stats = await _sync_dsh_history(st, existing, session_id=session_id, max_messages=max_messages)
            stats["reused"] = True
        dsh = await bridge.probe_integration(st)
        items, active = bridge.conversation_summaries(st)
        return _ok({**_data_from_conv(conv, dsh), "conversations": items,
                    "active_id": active, "sync": stats, "reused": True})
    # Fetch history first so a failed/empty DSH read doesn't leave a new conv behind.
    conv = bridge.empty_conversation()
    conv["session_id"] = session_id
    conv, stats = await _sync_dsh_history(st, conv, session_id=session_id, max_messages=max_messages)
    bridge.save_conversation(st, conv, activate=True)
    dsh = await bridge.probe_integration(st)
    items, active = bridge.conversation_summaries(st)
    return _ok({**_data_from_conv(conv, dsh), "conversations": items,
                "active_id": active, "sync": stats, "reused": False})


@router.get("/assistant/conversations", dependencies=AUTH)
async def assistant_conversations(request: Request):
    st = _st(request)
    items, active = bridge.conversation_summaries(st)
    return _ok({"items": items, "active_id": active, "total": len(items)})


@router.post("/assistant/conversations", dependencies=AUTH)
async def assistant_create_conversation(request: Request, body: dict = Body(default={})):
    st = _st(request)
    title = str(body.get("title") or "").strip()[:80] or None
    conv = bridge.create_conversation(st, title=title)
    dsh = await bridge.probe_integration(st)
    items, active = bridge.conversation_summaries(st)
    return _ok({**_data_from_conv(conv, dsh, status="idle"),
                "conversations": items, "active_id": active})


@router.post("/assistant/conversations/{cid}/select", dependencies=AUTH)
async def assistant_select_conversation(request: Request, cid: str,
                                         sync_dsh: bool = Query(default=False)):
    st = _st(request)
    conv = bridge.select_conversation(st, cid)
    dsh = await bridge.probe_integration(st)
    if sync_dsh and conv.get("session_id") and not conv.get("running") and dsh.get("connected"):
        try:
            conv, _stats = await _sync_dsh_history(
                st, conv, session_id=str(conv["session_id"]),
                timeout=DSH_AUTO_SYNC_TIMEOUT_SECONDS,
            )
        except ManjuError:
            conv = bridge.load_conversation(st, cid)
        dsh = await bridge.probe_integration(st)
    items, active = bridge.conversation_summaries(st)
    return _ok({**_data_from_conv(conv, dsh),
                "conversations": items, "active_id": active})


@router.delete("/assistant/conversations/{cid}", dependencies=AUTH)
async def assistant_delete_conversation(request: Request, cid: str,
                                         actor: dict = Depends(require_human_production)):
    st = _st(request)
    removed = bridge.load_conversation(st, cid)
    targets = bridge.finish_active_requests(
        st,
        conversation_id=cid,
        session_id=removed.get("session_id"),
    )
    if removed.get("session_id"):
        bridge.enqueue_request(
            st,
            {"id": new_id("areq"), "type": "cancel", "conversation_id": cid,
             "session_id": str(removed["session_id"]),
             "cancelled_request_ids": targets,
             "created_at": now_iso()},
        )
    bridge.finish_pending(st, conversation_id=cid)
    bridge.delete_conversation(st, cid)
    conv = bridge.load_conversation(st)
    dsh = await bridge.probe_integration(st)
    items, active = bridge.conversation_summaries(st)
    return _ok({**_data_from_conv(conv, dsh),
                "deleted": cid, "conversations": items, "active_id": active})


@router.post("/assistant/chat", dependencies=AUTH)
async def assistant_chat(request: Request, body: dict = Body(default={})):
    st = _st(request)
    message = str(body.get("message") or "").strip()
    if not message:
        raise ValidationError("message 不能为空", errors=[{"code": "E_VALIDATION", "message": "message 不能为空"}])
    if len(message) > bridge.MAX_MESSAGE_CHARS:
        raise ValidationError(
            f"message 过长（{len(message)} 字符，上限 {bridge.MAX_MESSAGE_CHARS}）",
            errors=[{"code": "E_VALIDATION", "message": "消息过长"}],
        )
    conv_id = str(body.get("conversation_id") or "").strip() or None
    conv = bridge.load_conversation(st, conv_id)
    conv_id = conv["id"]
    # A cancel request may still be queued for the previous turn.  Wait for the
    # plugin to acknowledge it before enqueueing a new prompt; otherwise the
    # late cancel could kill this brand-new turn.
    if not await _wait_pending_cancels(st, conv, timeout=CANCEL_ACK_WAIT_SECONDS):
        raise ConflictError(
            "上一回合仍在停止中，请稍候再发送",
            fix="插件尚未确认停止（可能 DSH 离线）；稍后重试，或刷新连接查看状态",
        )
    if conv.get("running"):
        fresh = _fresh_active_requests(st, conv)
        if fresh:
            # Align the pointer if an older request id survived but a fresh
            # continuation is actually active.
            if conv.get("active_request_id") not in {r.get("id") for r in fresh}:
                conv["active_request_id"] = fresh[0]["id"]
                bridge.save_conversation(st, conv)
            raise ConflictError(
                "AI 助手正在处理上一条请求",
                fix="等待当前回合完成，或先调用 POST /api/assistant/cancel 停止",
            )
        # Running flag without a live plugin heartbeat: the previous turn was
        # interrupted (cancel/DSH restart/plugin reload/crash).  Settle it and
        # let the user continue instead of blocking forever.
        bridge.finish_active_requests(st, conversation_id=conv_id, session_id=conv.get("session_id"))
        _settle_interrupted_placeholder(conv)
        conv["running"] = False
        conv["active_request_id"] = None
        conv["pending_input"] = []
        conv["pending_questions"] = []
    elif bridge._assistant_placeholder(conv) is not None:
        # Idle conversation with a leftover running placeholder (e.g. partial
        # cancel write): finalize it before starting the next turn.
        _settle_interrupted_placeholder(conv)
    context = body.get("context") if isinstance(body.get("context"), dict) else None
    # Let the assistant notice 「接上一段尾帧」 settings from the live project /
    # current video-page segment, even if the frontend didn't send it explicitly.
    context = _enrich_assistant_context(st, context)
    # "引用技能/经验": inline the selected knowledge bodies into the context that
    # the DSH plugin sends to the agent (``当前上下文：{...}``).  Purely additive:
    # without knowledge_ids the request/context stay byte-identical to before.
    knowledge_ids = _clean_knowledge_ids(body.get("knowledge_ids"))
    refs = knowledge_refs(st, knowledge_ids) if knowledge_ids else []
    if refs:
        context = dict(context) if isinstance(context, dict) else {}
        context["knowledge"] = refs
        context["knowledge_hint"] = (
            "引用资料已注入 context.knowledge（内容过长时已截断）；"
            "请优先按其中步骤/规范执行，完整正文可用 mw_api_request GET /api/knowledge/{id} 读取。"
        )
    wait_ms = _wait_ms(body.get("wait_ms"), 0)
    if not conv.get("title") or conv.get("title") == "新对话":
        one_line = message.replace("\n", " ").strip()
        conv["title"] = one_line[:40] + ("…" if len(one_line) > 40 else "")
    user_msg: dict[str, Any] = {
        "id": new_id("msg"), "role": "user", "content": message, "ts": now_iso(), "status": "done",
    }
    if refs:
        user_msg["knowledge_refs"] = [
            {"id": r["id"], "title": r["title"], "kind": r["kind"], "source": r["source"]}
            for r in refs
        ]
    conv.setdefault("messages", []).append(user_msg)
    _append_placeholder(conv)
    conv["running"] = True
    conv["pending_input"] = []
    conv["pending_questions"] = []
    request_id = new_id("areq")
    conv["active_request_id"] = request_id
    bridge.save_conversation(st, conv)
    bridge.enqueue_request(
        st,
        {
            "id": request_id,
            "type": "chat",
            "conversation_id": conv_id,
            "session_id": conv.get("session_id"),
            "message": message,
            "context": context,
            "after_seq": None,
            "model": bridge.load_assistant_model(st),
            "created_at": now_iso(),
        },
    )
    if wait_ms > 0:
        conv = await _wait_turn(st, request_id, wait_ms, conv_id)
    dsh = await bridge.probe_integration(st)
    return _ok(_data_from_conv(conv, dsh, reply=""))


@router.post("/assistant/poll", dependencies=AUTH)
async def assistant_poll(request: Request, body: dict = Body(default={})):
    st = _st(request)
    conv_id = str(body.get("conversation_id") or "").strip() or None
    conv = bridge.load_conversation(st, conv_id)
    conv_id = conv["id"]
    dsh = await bridge.probe_integration(st)
    session_id = conv.get("session_id")
    if not conv.get("running") and body.get("force") not in (True, 1, "1"):
        return _ok(_data_from_conv(conv, dsh))
    if not session_id:
        # A turn can only be running without a session while the plugin is still
        # creating one.  If no request heartbeat is fresh, the turn died before
        # establishing a session and can never be resumed: fail it cleanly so the
        # UI stops showing "running" forever.
        if conv.get("running") and not _fresh_active_requests(st, conv):
            _heal_no_session_turn(st, conv)
            conv = bridge.load_conversation(st, conv_id)
        return _ok(_data_from_conv(conv, dsh))
    fresh = _fresh_active_requests(st, conv)
    active = conv.get("active_request_id")
    if fresh:
        live_ids = {str(r.get("id") or "") for r in fresh}
        if active not in live_ids:
            active = str(fresh[0].get("id") or "")
            conv["active_request_id"] = active
            bridge.save_conversation(st, conv)
        elif not conv.get("running"):
            conv["running"] = True
            bridge.save_conversation(st, conv)
    else:
        # No live plugin task is working on this turn (cancel, input-required
        # continuation, DSH restart, plugin reload/crash, or a lost heartbeat):
        # retire the stale requests (so an old chat prompt is never re-submitted)
        # and enqueue a poll to resume waiting on the existing DSH session.
        bridge.finish_active_requests(st, conversation_id=conv_id, session_id=session_id)
        request_id = new_id("areq")
        conv["active_request_id"] = request_id
        conv["running"] = True
        bridge.save_conversation(st, conv)
        bridge.enqueue_request(
            st,
            {
                "id": request_id,
                "type": "poll",
                "conversation_id": conv_id,
                "session_id": session_id,
                "after_seq": conv.get("after_seq"),
                "created_at": now_iso(),
            },
        )
        active = request_id
    wait_ms = _wait_ms(body.get("wait_ms"), 0)
    if wait_ms > 0 and active:
        conv = await _wait_turn(st, active, wait_ms, conv_id)
    dsh = await bridge.probe_integration(st)
    return _ok(_data_from_conv(conv, dsh))


@router.post("/assistant/questions/answer", dependencies=AUTH)
async def assistant_answer_question(request: Request, body: dict = Body(default={})):
    """Submit answers for the current DSH ask_user_question batch from the workbench.

    The plugin owns the live waiter inside DSH; this endpoint validates and
    records the answer, then enqueues a question_answer request for the plugin.
    The conversation stays running and the user's next poll follows the agent
    continuation.
    """
    st = _st(request)
    conv_id = str(body.get("conversation_id") or "").strip() or None
    conv = bridge.load_conversation(st, conv_id)
    qid = str(body.get("question_id") or "").strip()
    if not qid:
        raise ValidationError(
            "缺少 question_id",
            errors=[{"code": "E_VALIDATION", "message": "question_id 必填"}],
        )
    batches = [b for b in (conv.get("pending_questions") or []) if isinstance(b, dict)]
    target = next((b for b in batches if b.get("id") == qid), None)
    if target is None:
        raise ManjuError("E_NOT_FOUND", "问题不存在或已结束", http_status=404)
    status = target.get("status")
    if status not in bridge.QUESTION_ACTIVE_STATUSES:
        raise ConflictError(
            "该问题已处理或已失效",
            fix="刷新对话状态；若仍有新的提问，在新的问题卡片中回答",
        )
    if not conv.get("running") or not conv.get("session_id"):
        raise ConflictError(
            "当前没有运行中的助手回合",
            fix="等待助手继续运行，或重新发送消息",
        )
    questions = target.get("questions") if isinstance(target.get("questions"), list) else []
    answers = bridge.normalize_question_answers(body.get("answers"), questions)
    now = now_iso()
    target["status"] = "answered"
    target["answers"] = answers
    target["answered_at"] = now
    target.pop("error", None)
    # Keep the question marker while another batch is still open; once the
    # last batch is answered, clear it so /poll (and the UI) can move on.
    still_open = any(
        b.get("status") in bridge.QUESTION_ACTIVE_STATUSES for b in batches
    )
    pending = [str(x) for x in (conv.get("pending_input") or []) if str(x)]
    if still_open:
        if "question" not in pending:
            pending.append("question")
    else:
        pending = [x for x in pending if x != "question"]
    conv["pending_input"] = pending
    request_id = new_id("areq")
    bridge.enqueue_request(
        st,
        {
            "id": request_id,
            "type": "question_answer",
            "conversation_id": conv["id"],
            "session_id": conv.get("session_id"),
            "question_id": qid,
            "call_id": target.get("call_id"),
            "answers": answers,
            "created_at": now,
        },
    )
    bridge.save_conversation(st, conv)
    dsh = await bridge.probe_integration(st)
    return _ok(_data_from_conv(conv, dsh))


@router.post("/assistant/cancel", dependencies=AUTH)
async def assistant_cancel(request: Request, body: dict = Body(default={})):
    st = _st(request)
    conv_id = str(body.get("conversation_id") or "").strip() or None
    conv = bridge.load_conversation(st, conv_id)
    conv_id = conv["id"]
    session_id = str(body.get("session_id") or conv.get("session_id") or "")
    active_id = conv.get("active_request_id")
    # Retire every non-done chat/poll request of this conversation before asking
    # the plugin to cancel.  This prevents (a) the plugin from re-claiming an old
    # chat prompt and re-running it, and (b) a late result from the old turn from
    # overwriting the next turn.  The plugin gets the exact ids so it can stop the
    # corresponding in-memory wait loops without poisoning future turns.
    targets = bridge.finish_active_requests(
        st,
        conversation_id=conv_id,
        session_id=session_id or conv.get("session_id"),
    )
    if active_id and active_id not in targets:
        targets.append(active_id)
    request_id = new_id("areq")
    if session_id:
        bridge.enqueue_request(
            st,
            {"id": request_id, "type": "cancel", "conversation_id": conv_id,
             "session_id": session_id,
             "cancelled_request_ids": targets,
             "target_request_id": active_id,
             "created_at": now_iso()},
        )
    placeholder = bridge._assistant_placeholder(conv)
    if placeholder is not None:
        placeholder["status"] = "done"
        placeholder["content"] = placeholder.get("content") or "（已停止）"
        bridge.finalize_message_process(placeholder, "done")
    conv["running"] = False
    conv["pending_input"] = []
    conv["pending_questions"] = []
    conv["active_request_id"] = None
    bridge.save_conversation(st, conv)
    dsh = await bridge.probe_integration(st)
    return _ok({**_data_from_conv(conv, dsh, status="idle"), "cancelled": bool(session_id),
                "cancelled_request_ids": targets})


@router.post("/assistant/reset", dependencies=AUTH)
async def assistant_reset(request: Request, body: dict = Body(default={})):
    st = _st(request)
    # Legacy "reset" now starts a new history entry instead of destroying the
    # current one.  The old conversation (and its DSH session) stays selectable.
    conv = bridge.create_conversation(st)
    dsh = await bridge.probe_integration(st)
    items, active = bridge.conversation_summaries(st)
    return _ok({**_data_from_conv(conv, dsh, status="idle"), "reset": True,
                "conversations": items, "active_id": active})


# --------------------------------------------------------------- plugin inbox
@router.get("/assistant/inbox", dependencies=AUTH)
async def assistant_inbox(request: Request):
    st = _st(request)
    # Polled every second by the DSH plugin.  Keep the SQLite read/claim off
    # the event loop so a slow disk/DB never freezes /api/health or cancel.
    requests = await asyncio.to_thread(bridge.claim_inbox, st)
    return _ok({"requests": requests})


@router.post("/assistant/inbox/progress", dependencies=AUTH)
async def assistant_inbox_progress(request: Request, body: dict = Body(default={})):
    """Live process-only update from the DSH plugin (reasoning/tool calls/results).

    Progress must not change turn status or final content, and must be ignored
    once the request has completed or the conversation is no longer running.
    """
    st = _st(request)
    request_id = str(body.get("request_id") or "")
    if not request_id:
        raise ValidationError("缺少 request_id")
    items = bridge.load_inbox(st)
    req = next((x for x in items if x.get("id") == request_id), None)
    if req is None:
        return _ok({"accepted": False, "reason": "request not found"})
    if req.get("status") == "done":
        return _ok({"accepted": True, "ignored": True})
    target_id = req.get("conversation_id") or body.get("conversation_id")
    convs = bridge.load_conversations(st)
    conv = None
    if isinstance(target_id, str) and target_id:
        conv = next((c for c in convs if c["id"] == target_id), None)
    else:
        result_session = body.get("session_id") or req.get("session_id")
        if result_session:
            conv = next((c for c in convs if c.get("session_id") == str(result_session)), None)
        if conv is None:
            conv = next((c for c in convs if c.get("active_request_id") == request_id), None)
        if conv is None:
            conv = bridge.load_conversation(st)
    if conv is None:
        return _ok({"accepted": True, "ignored": True, "reason": "conversation not found"})
    result_session = body.get("session_id")
    if result_session and conv.get("session_id") and str(result_session) != str(conv.get("session_id")):
        return _ok({"accepted": True, "ignored": True, "reason": "session changed"})
    if not conv.get("running"):
        return _ok({"accepted": True, "ignored": True, "reason": "conversation idle"})
    active_req = conv.get("active_request_id")
    if active_req and active_req != request_id:
        # Progress from an older/superseded request must not leak into the new
        # turn's placeholder.
        return _ok({"accepted": True, "ignored": True, "reason": "superseded"})
    placeholder = bridge.apply_progress(conv, body)
    if placeholder is None:
        return _ok({"accepted": False, "reason": "no running assistant message or empty process"})
    bridge.touch_request(st, request_id)
    bridge.save_conversation(st, conv)
    return _ok({"accepted": True, "process_items": len(placeholder.get("process") or []),
                "process_ts": placeholder.get("process_ts")})


@router.post("/assistant/inbox/result", dependencies=AUTH)
async def assistant_inbox_result(request: Request, body: dict = Body(default={})):
    st = _st(request)
    request_id = str(body.get("request_id") or "")
    if not request_id:
        raise ValidationError("缺少 request_id")
    items = bridge.load_inbox(st)
    req = next((x for x in items if x.get("id") == request_id), None)
    if req is None:
        return _ok({"accepted": False, "reason": "request not found"})
    if req.get("status") == "done":
        return _ok({"accepted": True, "ignored": True})
    if req.get("type") in ("health", "dsh_history", "dsh_sessions"):
        raw_result = body.get("result")
        result = (
            raw_result
            if isinstance(raw_result, dict)
            else {key: value for key, value in body.items() if key not in ("request_id", "final", "type")}
        )
        req["result"] = result
        req["status"] = "done"
        req["finished_at"] = now_iso()
        bridge.save_inbox(st, items)
        return _ok({"accepted": True, "final": True, "probe": req.get("type") == "health"})
    if req.get("type") == "question_answer":
        raw_result = body.get("result")
        result = raw_result if isinstance(raw_result, dict) else {}
        req["result"] = result
        req["status"] = "done"
        req["finished_at"] = now_iso()
        target_id = req.get("conversation_id")
        convs = bridge.load_conversations(st)
        conv = next((c for c in convs if c["id"] == target_id), None) if isinstance(target_id, str) and target_id else None
        if conv is None:
            result_session = body.get("session_id") or req.get("session_id")
            if result_session:
                conv = next((c for c in convs if c.get("session_id") == str(result_session)), None)
        if conv is not None:
            qid = str(req.get("question_id") or result.get("question_id") or "")
            batch = next(
                (b for b in (conv.get("pending_questions") or []) if isinstance(b, dict) and b.get("id") == qid),
                None,
            )
            if batch is not None:
                if result.get("ok") is True:
                    batch["status"] = "answered"
                    batch["answered_at"] = batch.get("answered_at") or now_iso()
                    batch.pop("error", None)
                else:
                    # The answer never reached DSH: unlock the card again with
                    # the plugin's error so the user can retry.
                    if batch.get("status") == "answered":
                        batch["status"] = "pending"
                        batch.pop("answers", None)
                        batch.pop("answered_at", None)
                    batch["error"] = str(result.get("error") or "回答未能送达 DSH，请重试")
                    pending = [str(x) for x in (conv.get("pending_input") or []) if str(x)]
                    if conv.get("running") and "question" not in pending:
                        pending.append("question")
                    conv["pending_input"] = pending
                bridge.save_conversation(st, conv)
        bridge.save_inbox(st, items)
        return _ok({"accepted": True, "final": True, "question_answer": True, "ok": result.get("ok") is True})
    final = bool(body.get("final", False))
    result_session = body.get("session_id")
    target_id = req.get("conversation_id")
    convs = bridge.load_conversations(st)
    conv = None
    if isinstance(target_id, str) and target_id:
        conv = next((c for c in convs if c["id"] == target_id), None)
        if conv is None:
            bridge.finish_request(st, request_id)
            return _ok({"accepted": True, "ignored": True, "reason": "conversation deleted"})
    else:
        # Legacy requests had no conversation_id: route by session, then by
        # active request, and finally fall back to the active conversation.
        if result_session:
            conv = next((c for c in convs if c.get("session_id") == str(result_session)), None)
        if conv is None:
            conv = next((c for c in convs if c.get("active_request_id") == request_id), None)
        if conv is None:
            conv = bridge.load_conversation(st)
    if body.get("cancelled"):
        targets = {str(x) for x in (req.get("cancelled_request_ids") or []) if x}
        if req.get("target_request_id"):
            targets.add(str(req.get("target_request_id")))
        active_req = conv.get("active_request_id")
        if active_req and active_req != request_id and active_req not in targets:
            # The cancel was for an older turn; a newer turn is now active.  Do
            # not let the late cancel acknowledgement kill the new turn.
            bridge.finish_request(st, request_id)
            return _ok({"accepted": True, "ignored": True, "reason": "superseded"})
        placeholder = bridge._assistant_placeholder(conv)
        if placeholder is not None:
            placeholder["status"] = "done"
            placeholder["content"] = placeholder.get("content") or "（已停止）"
            bridge.finalize_message_process(placeholder, "done")
        conv["running"] = False
        conv["pending_input"] = []
        conv["pending_questions"] = []
        if conv.get("active_request_id") == request_id or not active_req:
            conv["active_request_id"] = None
        bridge.finish_request(st, request_id)
        bridge.save_conversation(st, conv)
        return _ok({"accepted": True, "final": True, "cancelled": True})
    # A stale result from a conversation that was reset must not resurrect it.
    if result_session and conv.get("session_id") and str(result_session) != str(conv.get("session_id")):
        if final:
            bridge.finish_request(st, request_id)
        else:
            bridge.touch_request(st, request_id)
        return _ok({"accepted": True, "ignored": True, "reason": "session changed"})
    active_req = conv.get("active_request_id")
    if active_req and active_req != request_id:
        # A response from an older/superseded request (e.g. the old turn that
        # was cancelled, or a duplicate claim) must not overwrite the current
        # turn's message/status.  Retire it so the plugin cannot re-claim it.
        bridge.finish_request(st, request_id)
        return _ok({"accepted": True, "ignored": True, "reason": "superseded"})
    bridge.apply_plugin_result(conv, body)
    if final:
        if conv.get("active_request_id") == request_id:
            conv["active_request_id"] = None
        bridge.finish_request(st, request_id)
    else:
        bridge.touch_request(st, request_id)
    bridge.save_conversation(st, conv)
    return _ok({"accepted": True, "final": final})
