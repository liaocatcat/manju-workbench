"""DSH-side conversation history sync for the workbench AI assistant.

The DSH session is the source of truth: users may continue the same session in
DSH Desktop, and the workbench AI assistant must be able to pull that history
(including turns typed directly in DSH) into its own conversation, and import an
existing DSH conversation as a workbench conversation.
"""
from __future__ import annotations

import threading
import time

from app.core.ids import now_iso


def _hello(client):
    return client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench", "assistant": True, "version": "0.2.0"},
    )


def _seed_conv(st, *, session_id=None, messages=None, running=False, title=None):
    from app.core import dsh_bridge as bridge

    conv = bridge.load_conversation(st)
    if title is not None:
        conv["title"] = title
    conv["session_id"] = session_id
    conv["messages"] = messages or []
    conv["running"] = running
    conv["active_request_id"] = None
    conv["pending_input"] = []
    bridge.save_conversation(st, conv)
    return conv


def _start_responder(st, handler, *, stop: threading.Event | None = None):
    """Simulate the DSH plugin claiming history/session requests and replying."""
    from app.core import dsh_bridge as bridge

    stop = stop or threading.Event()
    seen: list[str] = []

    def run():
        deadline = time.time() + 10
        while time.time() < deadline and not stop.is_set():
            items = bridge.load_inbox(st)
            changed = False
            for req in items:
                if req.get("status") == "done" or req.get("type") not in ("dsh_history", "dsh_sessions"):
                    continue
                rid = str(req.get("id") or "")
                if not rid or rid in seen:
                    continue
                seen.append(rid)
                result = handler(req)
                req["result"] = result
                req["status"] = "done"
                req["finished_at"] = now_iso()
                changed = True
            if changed:
                bridge.save_inbox(st, items)
            time.sleep(0.02)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return stop, seen, thread


def _history(session_id: str, turns: list[dict], **extra) -> dict:
    return {
        "ok": True,
        "session_id": session_id,
        "title": extra.pop("title", ""),
        "turns": turns,
        "running": extra.pop("running", False),
        "pending_input": extra.pop("pending_input", []),
        "cursor": extra.pop("cursor", 100),
        "records_count": extra.pop("records_count", 20),
        "has_more": extra.pop("has_more", False),
        **extra,
    }


def _turn(users: list[str], assistant: str | None, *, open_: bool = False, ts: str = "2026-12-27T10:00:00+08:00") -> dict:
    return {
        "turn": 1,
        "open": open_,
        "end_reason": "" if open_ else "completed",
        "users": [{"text": u, "ts": ts, "seq": i + 1, "wrapped": False} for i, u in enumerate(users)],
        "assistant": {"text": assistant, "ts": ts, "seq": 10, "step": 1} if assistant is not None else None,
    }


def test_sync_rebuilds_messages_and_preserves_metadata(client, manju_env):
    st, _token = manju_env
    _hello(client)
    old = [
        {
            "id": "msg_u_old", "role": "user", "content": "旧问题",
            "ts": "2026-12-27T09:00:00+08:00", "status": "done",
            "knowledge_refs": [{"id": "skill-x", "title": "技能 X", "kind": "skill", "source": "DSH 技能"}],
        },
        {
            "id": "msg_a_old", "role": "assistant", "content": "旧回答",
            "ts": "2026-12-27T09:00:05+08:00", "status": "done",
            "process": [{"id": "p1", "kind": "text", "text": "旧过程"}],
            "process_ts": 111,
        },
    ]
    conv = _seed_conv(st, session_id="session-hist-1", messages=old, title="旧标题")

    stop, seen, thread = _start_responder(
        st,
        lambda req: _history(
            req["session_id"],
            [
                _turn(["旧问题"], "旧回答"),
                _turn(["在 DSH 里直接追问"], "DSH 里直接回答"),
            ],
            title="DSH 会话标题",
        ),
    )
    try:
        r = client.post("/api/assistant/sync", json={"conversation_id": conv["id"]})
    finally:
        stop.set()
        thread.join(timeout=2)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert seen and len(seen) == 1
    msgs = data["messages"]
    assert [m["role"] for m in msgs] == ["user", "assistant", "user", "assistant"]
    assert [m["content"] for m in msgs] == ["旧问题", "旧回答", "在 DSH 里直接追问", "DSH 里直接回答"]
    # Existing metadata survives the rebuild.
    assert msgs[0]["id"] == "msg_u_old" and msgs[0]["knowledge_refs"][0]["id"] == "skill-x"
    assert msgs[1]["id"] == "msg_a_old" and msgs[1]["process"][0]["text"] == "旧过程"
    # DSH-only turn is imported with DSH timestamps.
    assert msgs[2]["id"] not in ("msg_u_old", "msg_a_old")
    assert data["session_id"] == "session-hist-1"
    assert data["running"] is False and data["status"] == "idle"
    assert data["conversation_title"] == "旧标题"  # existing non-generic title kept
    assert data["sync"]["turns"] == 2
    assert data["sync"]["imported"] >= 2
    # No request lingers in the inbox.
    from app.core import dsh_bridge as bridge

    assert not [x for x in bridge.load_inbox(st) if x.get("type") == "dsh_history"]


def test_import_dsh_session_creates_then_reuses_conversation(client, manju_env):
    st, _token = manju_env
    _hello(client)
    _seed_conv(st, session_id="session-other", messages=[
        {"id": "m1", "role": "user", "content": "别的会话", "ts": now_iso(), "status": "done"},
    ], title="已有会话")
    before = client.get("/api/assistant/conversations").json()["data"]["total"]

    def handler(req):
        sid = req["session_id"]
        if sid == "session-import-1":
            return _history(sid, [_turn(["导入问题一"], "导入回答一")], title="导入的 DSH 会话")
        if sid == "session-import-2":
            return _history(sid, [_turn(["导入问题二"], "导入回答二")], title="第二个 DSH 会话")
        return _history(sid, [])

    stop, seen, thread = _start_responder(st, handler)
    try:
        first = client.post("/api/assistant/conversations/import-dsh", json={"session_id": "session-import-1"})
        assert first.status_code == 200, first.text
        d1 = first.json()["data"]
        assert d1["reused"] is False
        cid1 = d1["conversation_id"]
        assert cid1 and cid1 != "session-other"
        assert d1["session_id"] == "session-import-1"
        assert d1["conversation_title"] == "导入的 DSH 会话"
        assert [m["content"] for m in d1["messages"]] == ["导入问题一", "导入回答一"]
        assert d1["active_id"] == cid1
        after_first = client.get("/api/assistant/conversations").json()["data"]["total"]
        assert after_first == before + 1

        # Same DSH session again: reuse the linked workbench conversation and sync it.
        second = client.post("/api/assistant/conversations/import-dsh", json={"session_id": "session-import-1"})
        assert second.status_code == 200, second.text
        d2 = second.json()["data"]
        assert d2["reused"] is True and d2["conversation_id"] == cid1
        assert d2["active_id"] == cid1
        assert client.get("/api/assistant/conversations").json()["data"]["total"] == after_first

        # A different DSH session creates another workbench conversation.
        third = client.post("/api/assistant/conversations/import-dsh", json={"session_id": "session-import-2"})
        assert third.status_code == 200, third.text
        d3 = third.json()["data"]
        assert d3["reused"] is False and d3["conversation_id"] != cid1
        assert [m["content"] for m in d3["messages"]] == ["导入问题二", "导入回答二"]
        assert client.get("/api/assistant/conversations").json()["data"]["total"] == before + 2
    finally:
        stop.set()
        thread.join(timeout=2)
    assert len(seen) >= 3


def test_list_dsh_sessions_annotates_links_and_filters_noise(client, manju_env):
    st, _token = manju_env
    _hello(client)
    linked_conv = _seed_conv(st, session_id="session-linked", messages=[], title="工坊关联会话")

    stop, seen, thread = _start_responder(
        st,
        lambda req: {
            "ok": True,
            "sessions": [
                {"session_id": "session-linked", "title": "DSH 标题", "updated_at_ms": 1798371840000, "running": False, "blank": False},
                {"session_id": "session-new", "title": "", "updated_at_ms": 1798371842000, "running": True, "blank": False},
                {"session_id": "session-blank", "title": "空会话", "updated_at_ms": 1798371844000, "blank": True},
                {"session_id": "session-sub", "title": "子代理", "updated_at_ms": 1798371845000, "origin": "subagent"},
            ],
        },
    )
    try:
        r = client.get("/api/assistant/dsh/sessions")
    finally:
        stop.set()
        thread.join(timeout=2)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert seen and len(seen) == 1
    sessions = data["sessions"]
    ids = [s["session_id"] for s in sessions]
    assert ids == ["session-new", "session-linked"]  # sorted by updated desc; blank/subagent filtered
    linked = next(s for s in sessions if s["session_id"] == "session-linked")
    assert linked["linked"] is True
    assert linked["linked_conversation_id"] == linked_conv["id"]
    assert linked["linked_conversation_title"] == "工坊关联会话"
    assert linked["title"] == "DSH 标题"
    assert linked["updated_at"].startswith("2026-")
    new = next(s for s in sessions if s["session_id"] == "session-new")
    assert new["linked"] is False and new["running"] is True
    assert new["title"] == "DSH 会话 new"
    assert data["current_session_id"] == "session-linked"


def test_sync_running_dsh_session_sets_running_placeholder(client, manju_env):
    st, _token = manju_env
    _hello(client)
    conv = _seed_conv(st, session_id="session-running", messages=[], title="运行中 DSH 会话")
    stop, seen, thread = _start_responder(
        st,
        lambda req: _history(
            req["session_id"],
            [_turn(["正在 DSH 里执行"], "阶段文本", open_=True)],
            running=True,
            pending_input=[],
            cursor=55,
        ),
    )
    try:
        r = client.post("/api/assistant/sync", json={"conversation_id": conv["id"]})
    finally:
        stop.set()
        thread.join(timeout=2)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["running"] is True and data["status"] == "running"
    last = data["messages"][-1]
    assert last["role"] == "assistant" and last["status"] == "running"
    assert data["sync"]["running"] is True
    from app.core import dsh_bridge as bridge

    saved = bridge.load_conversation(st, conv["id"])
    assert saved["running"] is True and saved["active_request_id"] is None
    assert saved["after_seq"] == 55


def test_sync_and_import_validation_errors(client, manju_env):
    st, _token = manju_env
    _hello(client)
    # No linked session yet.
    r = client.post("/api/assistant/sync", json={})
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "E_VALIDATION"

    conv = _seed_conv(st, session_id="session-v", messages=[], title="校验")
    # Running workbench turn cannot be overwritten.
    running = dict(conv, running=True, active_request_id="areq_x")
    from app.core import dsh_bridge as bridge

    bridge.save_conversation(st, running)
    r = client.post("/api/assistant/sync", json={"conversation_id": conv["id"]})
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "E_CONFLICT"
    # Different session cannot be attached to an already-linked conversation.
    _seed_conv(st, session_id="session-v", messages=[], title="校验")
    r = client.post("/api/assistant/sync", json={"conversation_id": conv["id"], "session_id": "session-other"})
    assert r.status_code == 409
    # Import requires session_id.
    r = client.post("/api/assistant/conversations/import-dsh", json={})
    assert r.status_code == 422


def test_messages_auto_sync_when_idle(client, manju_env):
    st, _token = manju_env
    _hello(client)
    conv = _seed_conv(st, session_id="session-auto", messages=[
        {"id": "old-u", "role": "user", "content": "旧问题", "ts": now_iso(), "status": "done"},
    ], title="自动同步")
    # Without sync_dsh the endpoint is a pure snapshot (no plugin roundtrip).
    r0 = client.get("/api/assistant/messages")
    assert r0.status_code == 200
    assert [m["content"] for m in r0.json()["data"]["messages"]] == ["旧问题"]

    stop, seen, thread = _start_responder(
        st,
        lambda req: _history(req["session_id"], [
            _turn(["旧问题"], "旧回答"),
            _turn(["DSH 侧追加"], "DSH 侧回复"),
        ]),
    )
    try:
        r = client.get("/api/assistant/messages", params={"sync_dsh": "1"})
    finally:
        stop.set()
        thread.join(timeout=2)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert seen and len(seen) == 1
    assert [m["content"] for m in data["messages"]] == ["旧问题", "旧回答", "DSH 侧追加", "DSH 侧回复"]
    assert data["session_id"] == "session-auto"


def test_select_conversation_syncs_dsh_history(client, manju_env):
    st, _token = manju_env
    _hello(client)
    conv_a = _seed_conv(st, session_id="session-a", messages=[
        {"id": "ua", "role": "user", "content": "旧A", "ts": now_iso(), "status": "done"},
    ], title="会话 A")
    from app.core import dsh_bridge as bridge

    conv_b = bridge.create_conversation(st, title="会话 B")
    conv_b["session_id"] = "session-b"
    bridge.save_conversation(st, conv_b, activate=True)

    stop, seen, thread = _start_responder(
        st,
        lambda req: _history(req["session_id"], [
            _turn(["旧A"], "A 的回答"),
            _turn(["A 的 DSH 追加"], "A 的 DSH 回复"),
        ]),
    )
    try:
        r = client.post(f"/api/assistant/conversations/{conv_a['id']}/select", params={"sync_dsh": "1"})
    finally:
        stop.set()
        thread.join(timeout=2)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert seen and len(seen) == 1
    assert data["conversation_id"] == conv_a["id"]
    assert data["active_id"] == conv_a["id"]
    assert [m["content"] for m in data["messages"]] == ["旧A", "A 的回答", "A 的 DSH 追加", "A 的 DSH 回复"]


def test_inbox_trim_keeps_newly_completed_roundtrip_request(client, manju_env):
    """A just-finished history/sessions request must survive inbox trimming.

    Regression: live requests are stored first; once completed they were at the
    front of the done list and positional [-20:] trimming dropped the newest
    done item, making round-trip endpoints time out.
    """
    from app.core import dsh_bridge as bridge
    from app.core.ids import now_iso

    st, _token = manju_env
    old = [
        {"id": f"old-{i}", "type": "chat", "status": "done",
         "finished_at": f"2026-12-26T10:{i:02d}:00+08:00"}
        for i in range(25)
    ]
    bridge.save_inbox(st, old)
    bridge.enqueue_request(st, {
        "id": "areq-new-hist", "type": "dsh_history", "status": "claimed",
        "session_id": "s-new", "claimed_at": now_iso(), "created_at": now_iso(),
    })
    r = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": "areq-new-hist", "final": True, "type": "dsh_history",
              "result": {"ok": True, "turns": []}},
    )
    assert r.status_code == 200, r.text
    saved = bridge.find_request(st, "areq-new-hist")
    assert saved is not None, "newly completed history request was trimmed away"
    assert saved["status"] == "done" and saved["result"]["ok"] is True
    inbox = bridge.load_inbox(st)
    assert len(inbox) <= 25


def test_inbox_result_accepts_history_and_sessions_payloads(client, manju_env):
    from app.core import dsh_bridge as bridge

    st, _token = manju_env
    _hello(client)
    req_id = "areq_hist_http"
    bridge.enqueue_request(st, {"id": req_id, "type": "dsh_history", "session_id": "s1", "created_at": now_iso()})
    r = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req_id, "final": True, "type": "dsh_history", "result": {"ok": True, "turns": [{"turn": 1}]}},
    )
    assert r.status_code == 200, r.text
    payload = r.json()["data"]
    assert payload["accepted"] is True and payload["final"] is True and payload["probe"] is False
    saved = bridge.find_request(st, req_id)
    assert saved is not None and saved["status"] == "done"
    assert saved["result"] == {"ok": True, "turns": [{"turn": 1}]}

    req_id2 = "areq_sessions_http"
    bridge.enqueue_request(st, {"id": req_id2, "type": "dsh_sessions", "created_at": now_iso()})
    r2 = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req_id2, "final": True, "type": "dsh_sessions", "result": {"ok": True, "sessions": []}},
    )
    assert r2.status_code == 200
    saved2 = bridge.find_request(st, req_id2)
    assert saved2 is not None and saved2["status"] == "done" and saved2["result"]["ok"] is True
