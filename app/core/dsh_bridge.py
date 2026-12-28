"""DSH bridge: integration discovery, assistant conversation state, plugin HTTP client.

The workbench is a standalone local SPA.  The DSH Host plugin
``dsh-manju-workbench`` exposes an anonymous loopback HTTP bridge at
``{dsh_origin}/manju-workbench/api/*`` (registered on DSH's own webServer) and
announces its origin to ``POST /api/integrations/dsh/hello`` every 10s.

This module keeps the small amount of state needed on the workbench side:

* integration origin/route (stored in the ``settings`` table);
* assistant conversation (messages + current DSH session + polling cursor).

It also wraps the plugin's chat endpoints.  No token is used; DSH's bridge is
bound to loopback and anonymous by design for this single-user local setup.
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse

import httpx

from app.config import Settings
from app.core.ids import new_id, now_iso
from app.db.conn import connect
from app.errors import ManjuError, ValidationError

TZ = timezone(timedelta(hours=8))
DEFAULT_DSH_ORIGIN = "http://127.0.0.1:50747"
DEFAULT_DSH_ROUTE = "/manju-workbench"
SETTINGS_KEY_INTEGRATION = "dsh_integration"
SETTINGS_KEY_CONVERSATION = "assistant_conversation"
SETTINGS_KEY_CONVERSATIONS = "assistant_conversations"
SETTINGS_KEY_ACTIVE_CONVERSATION = "assistant_active_conversation"
SETTINGS_KEY_INBOX = "assistant_inbox"
SETTINGS_KEY_ASSISTANT_MODEL = "assistant_model"
MAX_CONVERSATIONS = 50
MAX_MESSAGES = 240
MAX_MESSAGE_CHARS = 20000
MAX_MODELS = 300
MAX_QUESTION_BATCHES = 12
MAX_QUESTIONS_PER_BATCH = 20
MAX_QUESTION_OPTIONS = 40
QUESTION_ACTIVE_STATUSES = ("pending", "continued")
QUESTION_STATUSES = ("pending", "continued", "answered", "expired", "cancelled")
HELLO_FRESH_SECONDS = 45
CLAIM_TIMEOUT_SECONDS = 120
# A claimed chat/poll request is kept alive by plugin heartbeats (running/progress
# results call touch_request).  If no heartbeat arrives for this long, the plugin
# task is considered orphaned (cancel/DSH restart/plugin reload/crash) and the
# workbench may safely resume the turn with a fresh poll request or heal the UI.
REQUEST_STALE_SECONDS = 30.0
_UNSET = object()


# --------------------------------------------------------------------- storage
def _read_setting(st: Settings, key: str, default: Any = None) -> Any:
    try:
        conn = connect(st.db_path)
        try:
            row = conn.execute("SELECT value_json FROM settings WHERE key=?", (key,)).fetchone()
        finally:
            conn.close()
        if not row:
            return default
        return json.loads(row["value_json"])
    except Exception:  # noqa: BLE001 - a missing DB/table must not break status
        return default


def _write_setting(st: Settings, key: str, value: Any) -> None:
    conn = connect(st.db_path, write=True)
    try:
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO settings(key, value_json, updated_at) VALUES (?,?,?)",
                (key, json.dumps(value, ensure_ascii=False), now_iso()),
            )
    finally:
        conn.close()


def _delete_setting(st: Settings, key: str) -> None:
    conn = connect(st.db_path, write=True)
    try:
        with conn:
            conn.execute("DELETE FROM settings WHERE key=?", (key,))
    finally:
        conn.close()


# --------------------------------------------------------------- model catalog
def _clean_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def clean_reasoning(value: Any) -> dict | None:
    """Validate DSH ``reasoning`` metadata (efforts + defaultEffort)."""
    if not isinstance(value, dict):
        return None
    raw_efforts = value.get("efforts")
    if not isinstance(raw_efforts, list):
        return None
    efforts: list[dict] = []
    seen: set[str] = set()
    for item in raw_efforts[:20]:
        if not isinstance(item, dict):
            continue
        eid = _clean_text(item.get("id"), 60)
        if not eid or eid in seen:
            continue
        seen.add(eid)
        effort: dict[str, Any] = {"id": eid, "name": _clean_text(item.get("name"), 100) or eid}
        desc = _clean_text(item.get("description"), 300)
        if desc:
            effort["description"] = desc
        efforts.append(effort)
    if not efforts:
        return None
    out: dict[str, Any] = {"efforts": efforts}
    default = _clean_text(value.get("defaultEffort"), 60)
    if default and any(e["id"] == default for e in efforts):
        out["defaultEffort"] = default
    return out


def clean_model_entry(item: Any) -> dict | None:
    """Validate one catalog entry; return a trimmed copy or None."""
    if not isinstance(item, dict):
        return None
    provider = _clean_text(item.get("provider"), 120)
    model = _clean_text(item.get("model"), 200)
    if not provider or not model:
        return None
    out: dict[str, Any] = {
        "provider": provider,
        "model": model,
        "name": _clean_text(item.get("name"), 200) or model,
    }
    description = _clean_text(item.get("description"), 1000)
    if description:
        out["description"] = description
    provider_name = _clean_text(item.get("provider_name"), 200)
    if provider_name:
        out["provider_name"] = provider_name
    reasoning = clean_reasoning(item.get("reasoning"))
    if reasoning:
        out["reasoning"] = reasoning
    return out


def clean_models(value: Any) -> list[dict]:
    """Trim/dedupe a model catalog (max ``MAX_MODELS``); invalid items are dropped."""
    if not isinstance(value, list):
        return []
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for item in value:
        cleaned = clean_model_entry(item)
        if not cleaned:
            continue
        key = (cleaned["provider"], cleaned["model"])
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
        if len(out) >= MAX_MODELS:
            break
    return out


def clean_model_selection(value: Any) -> dict | None:
    """Validate a ``{provider, model, reasoningEffort?}`` selection."""
    if not isinstance(value, dict):
        return None
    provider = _clean_text(value.get("provider"), 120)
    model = _clean_text(value.get("model"), 200)
    if not provider or not model:
        return None
    out: dict[str, Any] = {"provider": provider, "model": model}
    effort = _clean_text(value.get("reasoningEffort"), 60)
    if effort:
        out["reasoningEffort"] = effort
    return out


def load_assistant_model(st: Settings) -> dict | None:
    """Return the workbench-selected assistant model (settings table), or None."""
    return clean_model_selection(_read_setting(st, SETTINGS_KEY_ASSISTANT_MODEL, None))


def save_assistant_model(st: Settings, selection: dict) -> dict:
    """Persist the workbench-selected assistant model; invalid selections are 422."""
    cleaned = clean_model_selection(selection)
    if not cleaned:
        raise ManjuError(
            "E_VALIDATION",
            "缺少 provider/model：二者都必须是非空字符串",
            fix="传入 {provider, model, reasoningEffort?}；provider/model 从 GET /api/assistant/models 的目录中选",
            http_status=422,
        )
    _write_setting(st, SETTINGS_KEY_ASSISTANT_MODEL, cleaned)
    return cleaned


def clear_assistant_model(st: Settings) -> None:
    """Remove the workbench-selected assistant model (fall back to plugin default)."""
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute("DELETE FROM settings WHERE key=?", (SETTINGS_KEY_ASSISTANT_MODEL,))
    finally:
        conn.close()


# ------------------------------------------------------------------ integration
def normalize_origin(origin: str) -> str | None:
    """Validate a loopback origin (no path/query); return normalized origin or None."""
    try:
        parsed = urlparse(str(origin or "").strip())
    except Exception:  # noqa: BLE001
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    host = (parsed.hostname or "").lower()
    if host not in ("127.0.0.1", "localhost", "::1"):
        return None
    if parsed.username or parsed.password:
        return None
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if not (1 <= port <= 65535):
        return None
    host_out = f"[{host}]" if ":" in host else host
    return f"{parsed.scheme}://{host_out}:{port}"


def normalize_route(route: str) -> str:
    raw = str(route or "").strip()
    if not raw.startswith("/"):
        raw = "/" + raw
    raw = raw.rstrip("/") or DEFAULT_DSH_ROUTE
    if ".." in raw or not re.fullmatch(r"/[A-Za-z0-9._~\-/]+", raw):
        return DEFAULT_DSH_ROUTE
    return raw


def load_integration(st: Settings) -> dict:
    """Return the current DSH bridge integration (stored > env > default).

    Also carries the assistant model catalog reported by the plugin (``models``),
    the plugin's default model (``default_model``) and the workbench-selected
    model (``selected_model``, from the settings table).
    """
    stored = _read_setting(st, SETTINGS_KEY_INTEGRATION, None)
    selected_model = load_assistant_model(st)
    if isinstance(stored, dict) and stored.get("origin"):
        origin = normalize_origin(stored.get("origin"))
        if origin:
            return {
                "origin": origin,
                "route": normalize_route(stored.get("route") or DEFAULT_DSH_ROUTE),
                "assistant": bool(stored.get("assistant", True)),
                "version": stored.get("version"),
                "updated_at": stored.get("updated_at"),
                "models": clean_models(stored.get("models")),
                "default_model": clean_model_selection(stored.get("default_model")),
                "dsh_default_model": clean_model_selection(stored.get("dsh_default_model")),
                "selected_model": selected_model,
                "source": "hello",
            }
    env_origin = normalize_origin(getattr(st, "dsh_url", "") or "")
    if env_origin:
        return {
            "origin": env_origin,
            "route": DEFAULT_DSH_ROUTE,
            "assistant": True,
            "version": None,
            "updated_at": None,
            "models": [],
            "default_model": None,
            "dsh_default_model": None,
            "selected_model": selected_model,
            "source": "env",
        }
    return {
        "origin": DEFAULT_DSH_ORIGIN,
        "route": DEFAULT_DSH_ROUTE,
        "assistant": True,
        "version": None,
        "updated_at": None,
        "models": [],
        "default_model": None,
        "dsh_default_model": None,
        "selected_model": selected_model,
        "source": "default",
    }


def save_integration(
    st: Settings,
    *,
    origin: str,
    route: str = DEFAULT_DSH_ROUTE,
    models: Any = _UNSET,
    default_model: Any = _UNSET,
    dsh_default_model: Any = _UNSET,
    **extra: Any,
) -> dict:
    norm = normalize_origin(origin)
    if not norm:
        raise ManjuError(
            "E_VALIDATION",
            f"非法的 DSH origin：{origin!r}（仅允许本机 http://127.0.0.1:<port> 或 http://localhost:<port>）",
            fix="由 dsh-manju-workbench 插件自动报到；不要手工填外网地址",
            http_status=422,
        )
    previous = _read_setting(st, SETTINGS_KEY_INTEGRATION, None)
    previous = previous if isinstance(previous, dict) else {}
    # 旧版插件（不带模型字段）报到时保留上次目录，避免升级/回滚把目录清空。
    if models is _UNSET:
        models = previous.get("models")
    if default_model is _UNSET:
        default_model = previous.get("default_model")
    if dsh_default_model is _UNSET:
        dsh_default_model = previous.get("dsh_default_model")
    data = {
        "origin": norm,
        "route": normalize_route(route),
        "assistant": bool(extra.get("assistant", True)),
        "version": extra.get("version"),
        "updated_at": now_iso(),
        "models": clean_models(models),
        "default_model": clean_model_selection(default_model),
        "dsh_default_model": clean_model_selection(dsh_default_model),
    }
    _write_setting(st, SETTINGS_KEY_INTEGRATION, data)
    return {**data, "selected_model": load_assistant_model(st), "source": "hello"}


async def probe_integration(st: Settings, *, timeout: float = 1.2) -> dict:
    """Return DSH bridge status from the plugin's periodic ``hello`` heartbeat.

    DSH Desktop denies ordinary browser access to its own port by default, so
    the workbench never calls 50747.  The plugin (inside DSH) announces itself
    and polls the workbench inbox instead; a fresh ``updated_at`` means the
    plugin is alive and the assistant is available.
    """
    integ = load_integration(st)
    origin = integ["origin"]
    route = integ["route"]
    out: dict[str, Any] = {
        "url": origin,
        "origin": origin,
        "route": route,
        "connected": False,
        "assistant": False,
        "version": None,
        "service": None,
        "source": integ.get("source"),
        "updated_at": integ.get("updated_at"),
        "models": integ.get("models") or [],
        "default_model": integ.get("default_model"),
        "dsh_default_model": integ.get("dsh_default_model"),
        "selected_model": integ.get("selected_model"),
        "error": None,
    }
    updated = integ.get("updated_at")
    if integ.get("source") != "hello" or not updated:
        out["error"] = "等待 DSH 插件报到：确认 dsh-manju-workbench 已启用（设置页点「刷新连接」）"
        return out
    try:
        age = time.time() - datetime.fromisoformat(str(updated)).timestamp()
    except Exception:  # noqa: BLE001
        age = HELLO_FRESH_SECONDS + 1
    if age > HELLO_FRESH_SECONDS:
        out["error"] = f"DSH 插件心跳已过期（{int(age)}s）：DSH 可能已退出或插件被停用"
        return out
    out["connected"] = True
    out["assistant"] = bool(integ.get("assistant", True))
    out["version"] = integ.get("version")
    out["service"] = "dsh-manju-workbench"
    out["age_seconds"] = round(max(0.0, age), 1)
    return out


# ----------------------------------------------------------------- conversation
def empty_conversation(cid: str | None = None, title: str | None = None) -> dict:
    now = now_iso()
    return {
        "id": str(cid) if cid else new_id("conv"),
        "title": (str(title).strip()[:80] if title else "新对话"),
        "session_id": None,
        "messages": [],
        "after_seq": None,
        "running": False,
        "active_request_id": None,
        "pending_input": [],
        "pending_questions": [],
        "created_at": now,
        "updated_at": now,
    }


def _title_from_messages(messages: list[dict]) -> str:
    for msg in messages:
        if msg.get("role") == "user":
            text = str(msg.get("content") or "").strip().replace("\n", " ")
            if text:
                return text[:40] + ("…" if len(text) > 40 else "")
    return "新对话"


def _clean_question_intent(raw: Any) -> dict | None:
    if not isinstance(raw, dict):
        return None
    kind = _clean_text(raw.get("kind"), 40)
    if kind not in ("plan-review", "approval"):
        return None
    out: dict[str, Any] = {"kind": kind}
    for key in ("approve", "reject"):
        value = _clean_text(raw.get(key), 300)
        if value:
            out[key] = value
    remember = raw.get("remember")
    if isinstance(remember, dict):
        rem: dict[str, str] = {}
        for key in ("approve", "reject"):
            value = _clean_text(remember.get(key), 300)
            if value:
                rem[key] = value
        if rem:
            out["remember"] = rem
    subject = raw.get("subject")
    if isinstance(subject, dict):
        sub: dict[str, str] = {}
        name = _clean_text(subject.get("name"), 300)
        if name:
            sub["name"] = name
        icon = _clean_text(subject.get("icon"), 2000)
        if icon:
            sub["icon"] = icon
        if sub:
            out["subject"] = sub
    return out


def _clean_question_item(raw: Any, index: int) -> dict | None:
    if not isinstance(raw, dict):
        return None
    qid = _clean_text(raw.get("id"), 120) or f"q{index + 1}"
    text = _clean_text(raw.get("question"), 8000)
    if not text:
        return None
    out: dict[str, Any] = {"id": qid, "question": text}
    for key, limit in (("header", 300), ("detail", 16000)):
        value = _clean_text(raw.get(key), limit)
        if value:
            out[key] = value
    raw_options = raw.get("options")
    if isinstance(raw_options, list):
        options: list[dict] = []
        seen_labels: set[str] = set()
        for option in raw_options[:MAX_QUESTION_OPTIONS]:
            if not isinstance(option, dict):
                continue
            label = _clean_text(option.get("label"), 500)
            if not label or label in seen_labels:
                continue
            seen_labels.add(label)
            item: dict[str, Any] = {"label": label}
            desc = _clean_text(option.get("description"), 2000)
            if desc:
                item["description"] = desc
            options.append(item)
        if options:
            out["options"] = options
    out["multiSelect"] = bool(raw.get("multiSelect") or raw.get("multi_select"))
    intent = _clean_question_intent(raw.get("intent"))
    if intent:
        out["intent"] = intent
    return out


def _clean_stored_answers(raw: Any) -> list[dict] | None:
    if not isinstance(raw, list):
        return None
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        qid = _clean_text(item.get("id"), 120)
        if not qid:
            continue
        selected_raw = item.get("selected")
        selected = [str(x) for x in selected_raw if isinstance(x, str)][:MAX_QUESTION_OPTIONS] if isinstance(selected_raw, list) else []
        entry: dict[str, Any] = {"id": qid, "selected": selected}
        custom = _clean_text(item.get("custom"), 16000)
        if custom:
            entry["custom"] = custom
        out.append(entry)
    return out or None


def _clean_question_batch(raw: Any, fallback_id: str) -> dict | None:
    if not isinstance(raw, dict):
        return None
    qid = _clean_text(raw.get("id"), 160) or fallback_id
    raw_questions = raw.get("questions")
    if not isinstance(raw_questions, list):
        return None
    questions: list[dict] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(raw_questions[:MAX_QUESTIONS_PER_BATCH]):
        question = _clean_question_item(item, index)
        if question is None or question["id"] in seen_ids:
            continue
        seen_ids.add(question["id"])
        questions.append(question)
    if not questions:
        return None
    status = str(raw.get("status") or "pending").strip().lower()
    answers = _clean_stored_answers(raw.get("answers"))
    if status not in QUESTION_STATUSES:
        status = "answered" if answers else "pending"
    if status == "answered" and not answers:
        status = "pending"
    out: dict[str, Any] = {
        "id": qid,
        "session_id": _clean_text(raw.get("session_id"), 200) or None,
        "call_id": _clean_text(raw.get("call_id"), 200) or None,
        "timed": bool(raw.get("timed")),
        "questions": questions,
        "status": status,
        "created_at": raw.get("created_at") if isinstance(raw.get("created_at"), str) else None,
    }
    if answers:
        out["answers"] = answers
    answered_at = raw.get("answered_at")
    if isinstance(answered_at, str) and answered_at:
        out["answered_at"] = answered_at
    error = _clean_text(raw.get("error"), 1000)
    if error:
        out["error"] = error
    return out


def clean_question_batches(raw: Any) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for index, item in enumerate(raw[:MAX_QUESTION_BATCHES]):
        batch = _clean_question_batch(item, f"q_{index + 1}")
        if batch is None or batch["id"] in seen:
            continue
        seen.add(batch["id"])
        out.append(batch)
    return out


def merge_question_batches(existing: list[dict], incoming: list[dict]) -> list[dict]:
    """Merge plugin snapshots without losing an already submitted answer.

    The plugin may still report a batch as pending for a second after the user
    submits through the workbench.  Once an answer is stored here, a pending
    plugin snapshot must not make the card editable again.  A batch that is
    absent from a fresh plugin snapshot is expired unless it was already
    answered.
    """
    existing_by_id = {str(item.get("id")): item for item in existing if isinstance(item, dict)}
    incoming_by_id = {str(item.get("id")): item for item in incoming if isinstance(item, dict)}
    merged: list[dict] = []
    handled: set[str] = set()
    for old in existing:
        if not isinstance(old, dict):
            continue
        qid = str(old.get("id") or "")
        new = incoming_by_id.get(qid)
        if new is None:
            if qid in handled:
                continue
            handled.add(qid)
            if old.get("status") == "answered":
                merged.append(old)
            elif old.get("status") in ("pending", "continued"):
                expired = dict(old)
                expired["status"] = "expired"
                merged.append(expired)
            else:
                merged.append(old)
            continue
        if qid in handled:
            continue
        handled.add(qid)
        old_status = old.get("status")
        new_status = new.get("status")
        if old_status == "answered":
            # Never let an in-flight plugin snapshot undo a submitted answer.
            merged.append(old)
            continue
        if old_status == "cancelled":
            merged.append(old)
            continue
        if old_status == "expired" and new_status in QUESTION_ACTIVE_STATUSES:
            merged.append(new)
            continue
        merged.append(new)
    for new in incoming:
        if not isinstance(new, dict):
            continue
        qid = str(new.get("id") or "")
        if qid in handled or qid in existing_by_id:
            continue
        handled.add(qid)
        merged.append(new)
    if len(merged) > MAX_QUESTION_BATCHES:
        # Keep all live/answered cards; expired/cancelled history is the first
        # to go when the list grows.
        important = [b for b in merged if b.get("status") in ("pending", "continued", "answered")]
        history = [b for b in merged if b.get("status") not in ("pending", "continued", "answered")]
        room = max(0, MAX_QUESTION_BATCHES - len(important))
        merged = important + (history[-room:] if room else [])
        merged.sort(key=lambda b: str(b.get("created_at") or ""))
    return merged


def _answer_validation_error(message: str) -> None:
    raise ValidationError(
        message,
        errors=[{"code": "E_VALIDATION", "message": message}],
    )


def normalize_question_answers(raw: Any, questions: list[dict]) -> list[dict]:
    """Validate one complete answer batch from a workbench question card."""
    if not isinstance(raw, list):
        _answer_validation_error("answers 必须是数组")
    by_id: dict[str, dict] = {}
    for item in raw:
        if not isinstance(item, dict):
            _answer_validation_error("answers 每项必须是对象")
        qid = str(item.get("id") or "").strip()
        if not qid:
            _answer_validation_error("answers 每项必须带 id")
        if qid in by_id:
            _answer_validation_error(f"问题 {qid} 的回答重复")
        by_id[qid] = item
    known = {str(q.get("id")) for q in questions}
    unknown = [qid for qid in by_id if qid not in known]
    if unknown:
        _answer_validation_error(f"回答包含未知问题：{', '.join(unknown)}")
    out: list[dict] = []
    for question in questions:
        qid = str(question.get("id"))
        item = by_id.get(qid)
        if item is None:
            _answer_validation_error(f"缺少问题 {qid} 的回答")
        options = question.get("options") if isinstance(question.get("options"), list) else []
        allowed = {str(o.get("label")) for o in options if isinstance(o, dict)}
        selected_raw = item.get("selected")
        if selected_raw is None:
            selected_raw = []
        if not isinstance(selected_raw, list):
            _answer_validation_error(f"问题 {qid} 的 selected 必须是数组")
        selected: list[str] = []
        for label in selected_raw:
            if not isinstance(label, str):
                _answer_validation_error(f"问题 {qid} 的选项必须是字符串")
            if label not in allowed:
                _answer_validation_error(f"问题 {qid} 选择了不存在的选项：{label}")
            if label not in selected:
                selected.append(label)
        custom_raw = item.get("custom")
        if custom_raw is not None and not isinstance(custom_raw, str):
            _answer_validation_error(f"问题 {qid} 的 custom 必须是字符串")
        custom = custom_raw.strip() if isinstance(custom_raw, str) else ""
        multi = bool(question.get("multiSelect"))
        if not multi and custom:
            # Match the DSH client: custom text replaces a single-select choice.
            selected = []
        if not multi and len(selected) > 1:
            _answer_validation_error(f"问题 {qid} 只能选择一个选项")
        intent = question.get("intent") if isinstance(question.get("intent"), dict) else {}
        if intent.get("kind") in ("approval", "plan-review"):
            if custom:
                _answer_validation_error(f"问题 {qid} 是固定决策，不能使用自由文本")
            if len(selected) != 1:
                _answer_validation_error(f"问题 {qid} 需要选择一个选项")
        entry: dict[str, Any] = {"id": qid, "selected": selected}
        if custom:
            entry["custom"] = custom
        out.append(entry)
    return out


def _visible_question_batches(conv: dict) -> list[dict]:
    batches = conv.get("pending_questions") or []
    return [
        batch for batch in batches
        if isinstance(batch, dict) and batch.get("status") in ("pending", "continued", "answered")
    ]


def _conversation_from_raw(raw: dict, fallback_id: str | None = None) -> dict:
    conv = empty_conversation(
        cid=str(raw.get("id") or fallback_id or new_id("conv")),
        title=str(raw.get("title") or "") or None,
    )
    conv["session_id"] = raw.get("session_id") if isinstance(raw.get("session_id"), str) else None
    conv["after_seq"] = raw.get("after_seq") if isinstance(raw.get("after_seq"), (int, float)) else None
    conv["running"] = bool(raw.get("running", False))
    conv["active_request_id"] = raw.get("active_request_id") if isinstance(raw.get("active_request_id"), str) else None
    pending = raw.get("pending_input")
    conv["pending_input"] = [str(x) for x in pending] if isinstance(pending, list) else []
    conv["pending_questions"] = clean_question_batches(raw.get("pending_questions"))
    msgs = raw.get("messages")
    conv["messages"] = [m for m in msgs if isinstance(m, dict)] if isinstance(msgs, list) else []
    if len(conv["messages"]) > MAX_MESSAGES:
        conv["messages"] = conv["messages"][-MAX_MESSAGES:]
    if not raw.get("title"):
        conv["title"] = _title_from_messages(conv["messages"])
    conv["created_at"] = raw.get("created_at") if isinstance(raw.get("created_at"), str) else conv["created_at"]
    conv["updated_at"] = raw.get("updated_at") if isinstance(raw.get("updated_at"), str) else conv["updated_at"]
    return conv


def _active_conversation_id(st: Settings, convs: list[dict]) -> str:
    active = _read_setting(st, SETTINGS_KEY_ACTIVE_CONVERSATION, None)
    ids = {c["id"] for c in convs}
    if not isinstance(active, str) or active not in ids:
        active = convs[0]["id"]
        _write_setting(st, SETTINGS_KEY_ACTIVE_CONVERSATION, active)
    return active


def load_conversations(st: Settings) -> list[dict]:
    raw = _read_setting(st, SETTINGS_KEY_CONVERSATIONS, None)
    if isinstance(raw, list):
        convs: list[dict] = []
        seen: set[str] = set()
        for item in raw:
            if not isinstance(item, dict):
                continue
            conv = _conversation_from_raw(item)
            if conv["id"] in seen:
                conv["id"] = new_id("conv")
            seen.add(conv["id"])
            convs.append(conv)
        if convs:
            _active_conversation_id(st, convs)
            return convs
    legacy = _read_setting(st, SETTINGS_KEY_CONVERSATION, None)
    conv = _conversation_from_raw(legacy) if isinstance(legacy, dict) else empty_conversation()
    convs = [conv]
    _write_setting(st, SETTINGS_KEY_CONVERSATIONS, convs)
    _write_setting(st, SETTINGS_KEY_ACTIVE_CONVERSATION, conv["id"])
    _delete_setting(st, SETTINGS_KEY_CONVERSATION)
    return convs


def load_conversation(st: Settings, cid: str | None = None) -> dict:
    convs = load_conversations(st)
    active = _active_conversation_id(st, convs)
    target = str(cid) if cid else active
    for conv in convs:
        if conv["id"] == target:
            return conv
    if cid:
        raise ManjuError("E_NOT_FOUND", f"会话不存在：{target}", http_status=404)
    return convs[0]


def save_conversations(st: Settings, convs: list[dict], active_id: str | None = None) -> str:
    clean: list[dict] = []
    seen: set[str] = set()
    for conv in convs:
        if not isinstance(conv, dict):
            continue
        item = _conversation_from_raw(conv)
        if item["id"] in seen:
            item["id"] = new_id("conv")
        seen.add(item["id"])
        clean.append(item)
    if not clean:
        clean = [empty_conversation()]
    active = active_id if isinstance(active_id, str) and active_id in {c["id"] for c in clean} else None
    if not active:
        active = clean[0]["id"]
    # Keep the active conversation when trimming the history.
    if len(clean) > MAX_CONVERSATIONS:
        clean.sort(key=lambda c: c.get("updated_at") or "", reverse=True)
        kept = clean[:MAX_CONVERSATIONS]
        if active not in {c["id"] for c in kept}:
            active_conv = next((c for c in clean if c["id"] == active), None)
            if active_conv is not None:
                kept[-1] = active_conv
        clean = kept
    _write_setting(st, SETTINGS_KEY_CONVERSATIONS, clean)
    _write_setting(st, SETTINGS_KEY_ACTIVE_CONVERSATION, active)
    return active


def save_conversation(st: Settings, conv: dict, *, activate: bool = False) -> dict:
    item = _conversation_from_raw(conv)
    item["updated_at"] = now_iso()
    convs = load_conversations(st)
    active = _active_conversation_id(st, convs)
    replaced = False
    for i, existing in enumerate(convs):
        if existing["id"] == item["id"]:
            convs[i] = item
            replaced = True
            break
    if not replaced:
        convs.append(item)
    if activate:
        active = item["id"]
    save_conversations(st, convs, active)
    conv.clear()
    conv.update(item)
    return conv


def create_conversation(st: Settings, title: str | None = None) -> dict:
    conv = empty_conversation(title=title)
    convs = load_conversations(st)
    convs.append(conv)
    save_conversations(st, convs, conv["id"])
    return conv


def select_conversation(st: Settings, cid: str) -> dict:
    convs = load_conversations(st)
    conv = next((c for c in convs if c["id"] == cid), None)
    if conv is None:
        raise ManjuError("E_NOT_FOUND", f"会话不存在：{cid}", http_status=404)
    _write_setting(st, SETTINGS_KEY_ACTIVE_CONVERSATION, cid)
    return conv


def delete_conversation(st: Settings, cid: str) -> tuple[dict, str]:
    convs = load_conversations(st)
    active = _active_conversation_id(st, convs)
    removed = next((c for c in convs if c["id"] == cid), None)
    if removed is None:
        raise ManjuError("E_NOT_FOUND", f"会话不存在：{cid}", http_status=404)
    convs = [c for c in convs if c["id"] != cid]
    if not convs:
        convs = [empty_conversation()]
    if active == cid:
        active = convs[0]["id"]
    active = save_conversations(st, convs, active)
    return removed, active


def conversation_summaries(st: Settings) -> tuple[list[dict], str]:
    convs = load_conversations(st)
    active = _active_conversation_id(st, convs)
    items: list[dict] = []
    for conv in sorted(convs, key=lambda c: c.get("updated_at") or "", reverse=True):
        msgs = conv.get("messages") or []
        last = msgs[-1] if msgs else None
        items.append(
            {
                "id": conv["id"],
                "title": conv.get("title") or "新对话",
                "running": bool(conv.get("running", False)),
                "message_count": len(msgs),
                "created_at": conv.get("created_at"),
                "updated_at": conv.get("updated_at"),
                "active": conv["id"] == active,
                "last_message": str(last.get("content") or "")[:160] if last else "",
                "last_role": last.get("role") if last else "",
                "pending_input": conv.get("pending_input") or [],
            }
        )
    return items, active


def _assistant_placeholder(conv: dict) -> dict | None:
    for msg in reversed(conv.get("messages") or []):
        if msg.get("role") == "assistant" and msg.get("status") in ("running", "input-required"):
            return msg
    return None


# ------------------------------------------------------------------ process
# A live turn exposes the agent's reasoning + tool calls/results as an ordered
# list on the assistant placeholder.  The plugin reports snapshots; snapshots
# are merged by item id so a resumed poll (new tracker, same turn) keeps earlier
# items instead of wiping the process when the turn resumes.
MAX_PROCESS_ITEMS = 240
MAX_PROCESS_REASONING = 32000
MAX_PROCESS_TEXT = 12000
MAX_PROCESS_ARGS = 4000
MAX_PROCESS_RESULT = 8000
_PROCESS_STATUSES = {"streaming", "running", "done", "error"}


def _clip_text(value: Any, limit: int) -> str:
    text = "" if value is None else str(value)
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n…（已截断 {len(text) - limit} 字）"


def _clean_process_item(raw: Any, fallback_id: str) -> dict | None:
    if not isinstance(raw, dict):
        return None
    kind = str(raw.get("kind") or "").strip().lower()
    if kind not in ("reasoning", "text", "tool"):
        return None
    item_id = str(raw.get("id") or "").strip() or fallback_id
    out: dict[str, Any] = {"id": item_id[:160], "kind": kind}
    if kind in ("reasoning", "text"):
        if "text" in raw:
            out["text"] = _clip_text(raw.get("text"), MAX_PROCESS_REASONING if kind == "reasoning" else MAX_PROCESS_TEXT)
    else:
        if raw.get("name") is not None:
            out["name"] = _clip_text(raw.get("name"), 160)
        if raw.get("arguments") is not None:
            out["arguments"] = _clip_text(raw.get("arguments"), MAX_PROCESS_ARGS)
        if raw.get("call_id") is not None:
            out["call_id"] = _clip_text(raw.get("call_id"), 160)
        if raw.get("result") is not None:
            out["result"] = _clip_text(raw.get("result"), MAX_PROCESS_RESULT)
        if "is_error" in raw:
            out["is_error"] = bool(raw.get("is_error"))
    status = str(raw.get("status") or "").strip().lower()
    if status in _PROCESS_STATUSES:
        out["status"] = status
    for key in ("turn", "step"):
        if isinstance(raw.get(key), int) and not isinstance(raw.get(key), bool):
            out[key] = int(raw[key])
    if raw.get("ts") is not None:
        out["ts"] = _clip_text(raw.get("ts"), 40)
    return out


def clean_process(value: Any) -> list[dict]:
    if not isinstance(value, list):
        return []
    out: list[dict] = []
    for idx, raw in enumerate(value):
        item = _clean_process_item(raw, f"p_{idx}")
        if item is not None:
            out.append(item)
    if len(out) > MAX_PROCESS_ITEMS:
        out = out[-MAX_PROCESS_ITEMS:]
    return out


def merge_process(existing: Any, incoming: Any) -> list[dict]:
    """Merge snapshots by item id; keep earlier items across resumed polls."""
    current = clean_process(existing)
    by_id = {item["id"]: i for i, item in enumerate(current)}
    for new in clean_process(incoming):
        idx = by_id.get(new["id"])
        if idx is None:
            by_id[new["id"]] = len(current)
            current.append(new)
            continue
        old = current[idx]
        merged = dict(old)
        for key, value in new.items():
            if key in ("id", "kind"):
                continue
            if key in ("text", "arguments", "result"):
                # Text grows while streaming and can also be replayed by a
                # resumed tracker; keep the longer version to avoid regression.
                if len(str(value)) >= len(str(merged.get(key) or "")):
                    merged[key] = value
                continue
            if key == "status":
                old_status = str(old.get("status") or "")
                new_status = str(value or "")
                if old_status in ("done", "error") and new_status in ("streaming", "running"):
                    continue
                merged[key] = value
                continue
            if key == "is_error":
                merged[key] = bool(old.get("is_error")) or bool(value)
                continue
            if key == "name" and not value:
                continue
            merged[key] = value
        # A tool result is terminal; never let a resumed snapshot regress it.
        if old.get("kind") == "tool" and old.get("result") is not None and new.get("result") is None:
            for key in ("result", "is_error", "status"):
                if key in old:
                    merged[key] = old[key]
        current[idx] = merged
    if len(current) > MAX_PROCESS_ITEMS:
        current = current[-MAX_PROCESS_ITEMS:]
    return current


def apply_process_to_message(msg: dict, payload: dict) -> bool:
    """Merge plugin process snapshot/timestamp into one assistant message."""
    incoming = payload.get("process")
    if not isinstance(incoming, list):
        return False
    incoming_ts = payload.get("process_ts")
    existing_ts = msg.get("process_ts")
    if (
        isinstance(incoming_ts, (int, float))
        and not isinstance(incoming_ts, bool)
        and isinstance(existing_ts, (int, float))
        and not isinstance(existing_ts, bool)
        and float(incoming_ts) < float(existing_ts)
    ):
        return False
    msg["process"] = merge_process(msg.get("process"), incoming)
    if isinstance(incoming_ts, (int, float)) and not isinstance(incoming_ts, bool):
        msg["process_ts"] = incoming_ts
    return True


def finalize_message_process(msg: dict, outcome: str = "done", *, keep_tool_running: bool = False) -> None:
    """Stop live spinners once the turn settles or is cancelled."""
    items = msg.get("process")
    if not isinstance(items, list):
        return
    for item in items:
        if not isinstance(item, dict):
            continue
        status = str(item.get("status") or "")
        if status not in ("streaming", "running"):
            continue
        kind = str(item.get("kind") or "")
        if keep_tool_running and kind == "tool":
            continue
        if outcome == "error" and kind == "tool":
            item["status"] = "error"
        else:
            item["status"] = "done"


def apply_plugin_result(conv: dict, result: dict) -> dict:
    """Merge one plugin chat/poll response into the stored conversation."""
    messages = conv.setdefault("messages", [])
    if result.get("session_id"):
        conv["session_id"] = str(result["session_id"])
    if result.get("after_seq") is not None:
        try:
            conv["after_seq"] = int(result["after_seq"])
        except (TypeError, ValueError):
            pass
    status = str(result.get("status") or "idle")
    reply = str(result.get("reply") or "").strip()
    pending = result.get("pending_input") if isinstance(result.get("pending_input"), list) else []
    pending = [str(x) for x in pending]
    conv["pending_input"] = pending
    if isinstance(result.get("pending_questions"), list):
        incoming_questions = clean_question_batches(result.get("pending_questions"))
        conv["pending_questions"] = merge_question_batches(conv.get("pending_questions") or [], incoming_questions)
    placeholder = _assistant_placeholder(conv)
    target = placeholder
    if target is not None:
        apply_process_to_message(target, result)

    if status == "idle":
        if reply:
            if placeholder is not None:
                placeholder["content"] = reply
                placeholder["status"] = "done"
                placeholder.pop("error", None)
            else:
                target = {"id": new_id("msg"), "role": "assistant", "content": reply, "ts": now_iso(), "status": "done"}
                messages.append(target)
        elif placeholder is not None:
            placeholder["content"] = placeholder.get("content") or "（已完成，无文本输出）"
            placeholder["status"] = "done"
        conv["running"] = False
    elif status == "running":
        text = reply or (placeholder.get("content") if placeholder else "") or ""
        if placeholder is not None:
            if text:
                placeholder["content"] = text
            placeholder["status"] = "running"
        else:
            target = {"id": new_id("msg"), "role": "assistant", "content": text, "ts": now_iso(), "status": "running"}
            messages.append(target)
        conv["running"] = True
    elif status == "input-required":
        active_questions = [b for b in conv.get("pending_questions") or [] if b.get("status") in QUESTION_ACTIVE_STATUSES]
        question_count = sum(len(b.get("questions") or []) for b in active_questions)
        default_text = (
            f"等待你在工坊回答 {question_count} 个问题…"
            if question_count
            else ("等待你在 DSH 中处理：" + ", ".join(pending) if pending else "等待你在 DSH 中处理")
        )
        text = reply or default_text
        if placeholder is not None:
            placeholder["content"] = text
            placeholder["status"] = "running"
        else:
            target = {"id": new_id("msg"), "role": "assistant", "content": text, "ts": now_iso(), "status": "running"}
            messages.append(target)
        conv["running"] = True
    else:  # error / unknown
        err_text = reply or str(result.get("error") or "DSH 助手返回错误")
        if placeholder is not None:
            placeholder["content"] = err_text
            placeholder["status"] = "error"
            placeholder["error"] = err_text
        else:
            target = {
                "id": new_id("msg"),
                "role": "assistant",
                "content": err_text,
                "ts": now_iso(),
                "status": "error",
                "error": err_text,
            }
            messages.append(target)
        conv["running"] = False

    if target is not None:
        # A new message may have been created above without the process yet.
        apply_process_to_message(target, result)
        if status in ("idle", "error"):
            finalize_message_process(target, "error" if status == "error" else "done")
        elif status == "input-required":
            # A tool call may still be waiting for approval/user input.
            finalize_message_process(target, "done", keep_tool_running=True)
        elif result.get("final") is True:
            finalize_message_process(target, "done")
    if status in ("idle", "error"):
        for batch in conv.get("pending_questions") or []:
            if isinstance(batch, dict) and batch.get("status") in QUESTION_ACTIVE_STATUSES:
                batch["status"] = "expired"
    return {
        "session_id": conv.get("session_id"),
        "messages": conv.get("messages", []),
        "running": bool(conv.get("running", False)),
        "status": status,
        "reply": reply,
        "pending_input": pending,
        "pending_questions": _visible_question_batches(conv),
        "tool_calls": result.get("tool_calls") if isinstance(result.get("tool_calls"), list) else [],
        "after_seq": conv.get("after_seq"),
    }


def apply_progress(conv: dict, payload: dict) -> dict | None:
    """Merge a live process-only update into the running assistant placeholder."""
    placeholder = _assistant_placeholder(conv)
    if placeholder is None:
        return None
    if not apply_process_to_message(placeholder, payload):
        return None
    return placeholder


# ---------------------------------------------------------------------- inbox
def load_inbox(st: Settings) -> list[dict]:
    raw = _read_setting(st, SETTINGS_KEY_INBOX, [])
    return [x for x in raw if isinstance(x, dict)] if isinstance(raw, list) else []


def _inbox_done_key(item: dict) -> str:
    return str(item.get("finished_at") or item.get("claimed_at") or item.get("created_at") or "")


def save_inbox(st: Settings, items: list[dict]) -> None:
    done = [x for x in items if x.get("status") == "done"]
    live = [x for x in items if x.get("status") != "done"]
    # Programmatic health probes are ephemeral diagnostics; keep only a few
    # completed ones so repeated status checks never crowd out chat history.
    # Completed items must be trimmed by completion time, not list position:
    # a request that just finished was moved to the front while live, so a
    # positional [-20:] would immediately drop the newest done request and make
    # round-trip endpoints (history/sessions/health) time out waiting for it.
    health_done = sorted(
        (x for x in done if x.get("type") == "health"), key=_inbox_done_key
    )[-5:]
    other_done = sorted(
        (x for x in done if x.get("type") != "health"), key=_inbox_done_key
    )[-20:]
    trimmed = live + other_done + health_done
    if len(trimmed) > 80:
        live_keep = live[-80:]
        room = max(0, 80 - len(live_keep))
        done_keep = sorted(other_done + health_done, key=_inbox_done_key)[-room:] if room else []
        trimmed = live_keep + done_keep
    _write_setting(st, SETTINGS_KEY_INBOX, trimmed)


def enqueue_request(st: Settings, request: dict) -> dict:
    items = load_inbox(st)
    request.setdefault("created_at", now_iso())
    request.setdefault("status", "pending")
    items.append(request)
    save_inbox(st, items)
    return request


def find_request(st: Settings, request_id: str) -> dict | None:
    for item in load_inbox(st):
        if item.get("id") == request_id:
            return item
    return None


def remove_request(st: Settings, request_id: str) -> bool:
    items = load_inbox(st)
    kept = [x for x in items if x.get("id") != request_id]
    if len(kept) == len(items):
        return False
    save_inbox(st, kept)
    return True


def _request_matches(item: dict, *, conversation_id: str | None = None,
                     session_id: str | None = None) -> bool:
    """Whether an inbox request belongs to the given conversation/session.

    New requests always carry ``conversation_id``.  Legacy requests may only
    carry ``session_id``; they are matched by session when no conversation id
    was recorded.
    """
    if conversation_id:
        item_cid = item.get("conversation_id")
        if item_cid == conversation_id:
            return True
        if item_cid:
            return False
        # Legacy request without conversation_id: fall back to session id.
        return bool(session_id and item.get("session_id") == session_id)
    if session_id and item.get("session_id") and item.get("session_id") != session_id:
        return False
    return True


def active_requests(st: Settings, *, conversation_id: str | None = None,
                    session_id: str | None = None,
                    types: tuple[str, ...] = ("chat", "poll")) -> list[dict]:
    """Non-done chat/poll requests for a conversation (or session)."""
    out: list[dict] = []
    for item in load_inbox(st):
        if item.get("status") == "done" or item.get("type") not in types:
            continue
        if not _request_matches(item, conversation_id=conversation_id, session_id=session_id):
            continue
        out.append(item)
    return out


def request_is_fresh(item: dict, *, stale_after: float = REQUEST_STALE_SECONDS,
                     now: float | None = None) -> bool:
    """Whether a pending/claimed request has a recent plugin heartbeat.

    * ``claimed``: ``claimed_ts`` is refreshed by ``claim_inbox`` and every
      ``inbox/result`` / ``inbox/progress`` (``touch_request``).
    * ``pending``: not yet picked up; fresh if created within ``stale_after``.
    """
    now = time.time() if now is None else float(now)
    status = str(item.get("status") or "")
    if status == "claimed":
        try:
            ts = float(item.get("claimed_ts") or 0)
        except (TypeError, ValueError):
            ts = 0.0
        return ts > 0 and (now - ts) <= float(stale_after)
    if status == "pending":
        raw = str(item.get("created_at") or "")
        if not raw:
            return False
        try:
            dt = datetime.fromisoformat(raw)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=TZ)
            return (datetime.now(TZ) - dt).total_seconds() <= float(stale_after)
        except (TypeError, ValueError):
            return False
    return False


def finish_active_requests(st: Settings, *, conversation_id: str | None = None,
                           session_id: str | None = None,
                           types: tuple[str, ...] = ("chat", "poll")) -> list[str]:
    """Mark matching non-done chat/poll requests done and return their ids.

    Used when a turn is cancelled, superseded by a newer turn, or recovered
    after the plugin task vanished: finishing the old requests ensures the
    plugin will not re-claim and re-run an old chat prompt, and any late result
    is ignored by ``/assistant/inbox/result``.
    """
    items = load_inbox(st)
    finished: list[str] = []
    for item in items:
        if item.get("status") == "done" or item.get("type") not in types:
            continue
        if not _request_matches(item, conversation_id=conversation_id, session_id=session_id):
            continue
        item["status"] = "done"
        item["finished_at"] = now_iso()
        finished.append(str(item.get("id") or ""))
    if finished:
        save_inbox(st, items)
    return [x for x in finished if x]


def claim_inbox(st: Settings, *, limit: int = 5) -> list[dict]:
    """Return pending (or stale-claimed) plugin requests and mark them claimed."""
    items = load_inbox(st)
    now = time.time()
    claimed: list[dict] = []
    changed = False
    for item in items:
        if item.get("status") == "done":
            continue
        if item.get("status") == "claimed":
            try:
                claimed_ts = float(item.get("claimed_ts") or 0)
            except (TypeError, ValueError):
                claimed_ts = 0
            if now - claimed_ts <= CLAIM_TIMEOUT_SECONDS:
                continue
            # The plugin task that claimed this request is gone (crash / reload /
            # DSH restart).  Never re-submit an old chat prompt blindly: a stale
            # claimed chat becomes a poll so the plugin can resume the existing
            # DSH session and report its real final state.  With no session it
            # falls through as a poll and the plugin returns a clear error.
            if item.get("type") == "chat":
                item["type"] = "poll"
                item["resumed_from_chat"] = True
                item.pop("message", None)
                item.pop("context", None)
        item["status"] = "claimed"
        item["claimed_ts"] = now
        item["claimed_at"] = now_iso()
        claimed.append(item)
        changed = True
        if len(claimed) >= limit:
            break
    if changed:
        save_inbox(st, items)
    return claimed


def touch_request(st: Settings, request_id: str) -> None:
    items = load_inbox(st)
    changed = False
    for item in items:
        if item.get("id") == request_id and item.get("status") != "done":
            item["claimed_ts"] = time.time()
            changed = True
    if changed:
        save_inbox(st, items)


def finish_pending(st: Settings, *, types: tuple[str, ...] = ("chat", "poll"),
                   conversation_id: str | None = None) -> int:
    """Mark pending/claimed requests of the given types as done.

    With ``conversation_id`` only requests belonging to that conversation are
    finished (used when deleting one history entry).  Without it, all active
    chat/poll requests are finished (legacy callers).
    """
    items = load_inbox(st)
    count = 0
    for item in items:
        if item.get("status") == "done" or item.get("type") not in types:
            continue
        if conversation_id and item.get("conversation_id") != conversation_id:
            continue
        item["status"] = "done"
        item["finished_at"] = now_iso()
        count += 1
    if count:
        save_inbox(st, items)
    return count


def finish_request(st: Settings, request_id: str) -> None:
    items = load_inbox(st)
    changed = False
    for item in items:
        if item.get("id") == request_id and item.get("status") != "done":
            item["status"] = "done"
            item["finished_at"] = now_iso()
            changed = True
    if changed:
        save_inbox(st, items)


def has_active_request(st: Settings, session_id: str | None = None) -> bool:
    for item in load_inbox(st):
        if item.get("status") == "done":
            continue
        if item.get("type") not in ("chat", "poll"):
            continue
        if session_id and item.get("session_id") and item.get("session_id") != session_id:
            continue
        return True
    return False


# ----------------------------------------------------------------- plugin calls
def _plugin_error(payload: Any, status_code: int) -> ManjuError:
    err = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(err, dict):
        code = str(err.get("code") or "E_DSH")
        message = str(err.get("message") or f"DSH 插件错误（HTTP {status_code}）")
        fix = err.get("fix")
        details = err.get("details")
        return ManjuError(code, message, fix=fix, details=details, http_status=503 if code in ("E_DSH_SESSION",) else 502)
    return ManjuError(
        "E_DSH",
        f"DSH 插件返回错误（HTTP {status_code}）",
        fix="确认 DSH 正在运行且 dsh-manju-workbench 插件已启用；查看 DSH 日志",
        http_status=502,
    )


async def plugin_chat(
    st: Settings,
    *,
    message: str | None = None,
    session_id: str | None = None,
    context: dict | None = None,
    wait_ms: int = 0,
    after_seq: int | None = None,
    model: dict | None = None,
) -> dict:
    """Call the DSH plugin chat bridge.

    * with ``message`` → POST /manju-workbench/api/chat (create/reuse session)
    * without ``message`` → POST /manju-workbench/api/chat/{session_id} (poll)
    """
    integ = load_integration(st)
    base = f"{integ['origin']}{integ['route']}/api"
    body: dict[str, Any] = {"wait_ms": int(wait_ms)}
    if message is not None:
        url = f"{base}/chat"
        body["message"] = message
        if session_id:
            body["session_id"] = session_id
        if isinstance(context, dict) and context:
            body["context"] = context
        cleaned_model = clean_model_selection(model)
        if cleaned_model:
            body["model"] = cleaned_model
    else:
        if not session_id:
            raise ManjuError("E_VALIDATION", "缺少 session_id", http_status=422)
        url = f"{base}/chat/{session_id}"
        if after_seq is not None:
            body["after_seq"] = int(after_seq)
    timeout = max(12.0, min(150.0, (int(wait_ms) / 1000.0) + 15.0))
    try:
        async with httpx.AsyncClient(timeout=timeout, verify=False, trust_env=False) as client:
            resp = await client.post(url, json=body)
    except Exception as exc:  # noqa: BLE001
        raise ManjuError(
            "E_DSH_OFFLINE",
            f"DSH 插件不可达（{url}）：{type(exc).__name__}: {exc}"[:400],
            fix="确认 DSH 正在运行且 dsh-manju-workbench 插件已启用（设置页点「刷新连接」）；工坊已离线自动重连",
            http_status=503,
        ) from exc
    try:
        payload = resp.json()
    except Exception:  # noqa: BLE001
        payload = None
    if resp.status_code >= 400 or not isinstance(payload, dict) or payload.get("ok") is False:
        raise _plugin_error(payload, resp.status_code)
    return payload


async def plugin_cancel(st: Settings, session_id: str) -> dict:
    integ = load_integration(st)
    url = f"{integ['origin']}{integ['route']}/api/chat/{session_id}/cancel"
    try:
        async with httpx.AsyncClient(timeout=12.0, verify=False, trust_env=False) as client:
            resp = await client.post(url, json={})
    except Exception as exc:  # noqa: BLE001
        raise ManjuError("E_DSH_OFFLINE", f"DSH 插件不可达：{type(exc).__name__}: {exc}"[:300], http_status=503) from exc
    try:
        payload = resp.json()
    except Exception:  # noqa: BLE001
        payload = None
    if resp.status_code >= 400 or not isinstance(payload, dict) or payload.get("ok") is False:
        raise _plugin_error(payload, resp.status_code)
    return payload
