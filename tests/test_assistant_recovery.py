"""AI assistant interruption recovery tests.

Covers the failure mode where an interrupted turn left the workbench stuck in
``running`` forever:

* cancelling retires the old chat/poll request so the plugin never re-runs it;
* a new message after cancel starts a fresh turn and reaches ``idle``;
* late results from the cancelled turn cannot overwrite the new turn;
* a claimed request whose plugin heartbeat vanished is recovered by ``/poll``
  (old request retired, fresh poll enqueued) instead of hanging forever;
* a stale running turn is healed when the user sends a new message;
* a stale turn without a DSH session fails cleanly instead of spinning;
* a queued cancel blocks a new message until acknowledged (no cancel/prompt race).
"""
from __future__ import annotations

import time


def _hello(client):
    return client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench", "assistant": True, "version": "0.2.0"},
    )


def _inbox(client):
    return client.get("/api/assistant/inbox").json()["data"]["requests"]


def _messages(client):
    return client.get("/api/assistant/messages").json()["data"]


def _claim_and_heartbeat(client, *, session="session-recover-1"):
    reqs = _inbox(client)
    assert len(reqs) == 1, reqs
    req = reqs[0]
    hb = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": False,
            "session_id": session,
            "status": "running",
            "reply": "",
            "pending_input": [],
        },
    )
    assert hb.status_code == 200 and hb.json()["data"]["accepted"] is True
    return req


def _age_claimed_request(st, request_id: str, seconds: float):
    from app.core import dsh_bridge as bridge

    items = bridge.load_inbox(st)
    changed = False
    for item in items:
        if item.get("id") == request_id:
            item["claimed_ts"] = time.time() - seconds
            changed = True
    assert changed, f"request not found: {request_id}"
    bridge.save_inbox(st, items)


def test_cancel_retires_old_request_and_next_turn_completes(client):
    _hello(client)
    first = client.post("/api/assistant/chat", json={"message": "第一轮", "wait_ms": 0})
    assert first.status_code == 200
    req_a = _claim_and_heartbeat(client)

    cancelled = client.post("/api/assistant/cancel", json={})
    assert cancelled.status_code == 200
    data = cancelled.json()["data"]
    assert data["running"] is False and data["status"] == "idle"
    assert req_a["id"] in data["cancelled_request_ids"]

    # The old chat request is retired (not claimable) and the cancel request
    # carries the exact ids so the plugin can stop the matching wait loop.
    cancel_reqs = _inbox(client)
    assert len(cancel_reqs) == 1 and cancel_reqs[0]["type"] == "cancel"
    assert cancel_reqs[0]["cancelled_request_ids"] == [req_a["id"]]
    cancel_req = cancel_reqs[0]
    ack = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": cancel_req["id"],
            "final": True,
            "cancelled": True,
            "session_id": "session-recover-1",
            "status": "idle",
            "reply": "（已停止）",
        },
    )
    assert ack.status_code == 200

    # Continuing the same conversation starts a brand-new turn normally.
    second = client.post("/api/assistant/chat", json={"message": "继续对话", "wait_ms": 0})
    assert second.status_code == 200, second.text
    second_data = second.json()["data"]
    assert second_data["running"] is True and second_data["status"] == "running"
    assert second_data["messages"][-2]["role"] == "user"
    assert second_data["messages"][-2]["content"] == "继续对话"
    assert second_data["messages"][-1]["status"] == "running"
    req_b = _claim_and_heartbeat(client)

    # A late result from the cancelled turn is ignored and cannot overwrite B.
    late = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req_a["id"],
            "final": True,
            "session_id": "session-recover-1",
            "status": "idle",
            "reply": "旧回复不应出现",
        },
    )
    assert late.status_code == 200 and late.json()["data"]["ignored"] is True
    mid = _messages(client)
    assert mid["running"] is True and mid["status"] == "running"
    assert mid["messages"][-1]["content"] == ""

    fin = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req_b["id"],
            "final": True,
            "session_id": "session-recover-1",
            "status": "idle",
            "reply": "第二轮完成。",
            "pending_input": [],
        },
    )
    assert fin.status_code == 200 and fin.json()["data"]["final"] is True
    done = _messages(client)
    assert done["running"] is False and done["status"] == "idle"
    assert done["messages"][-1]["content"] == "第二轮完成。"
    assert done["messages"][-1]["status"] == "done"
    # No leftover active requests remain for this conversation.
    assert _inbox(client) == []


def test_poll_recovers_stale_claimed_turn_with_fresh_poll(client, manju_env):
    st, _token = manju_env
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "长任务", "wait_ms": 0})
    req_a = _claim_and_heartbeat(client, session="session-recover-2")
    _age_claimed_request(st, req_a["id"], 120)

    polled = client.post("/api/assistant/poll", json={"wait_ms": 0})
    assert polled.status_code == 200
    data = polled.json()["data"]
    assert data["running"] is True and data["status"] == "running"
    from app.core import dsh_bridge as bridge

    conv = bridge.load_conversation(st)
    assert conv["active_request_id"] and conv["active_request_id"] != req_a["id"]
    poll_reqs = _inbox(client)
    assert len(poll_reqs) == 1
    poll_req = poll_reqs[0]
    assert poll_req["type"] == "poll" and poll_req["conversation_id"] == conv["id"]
    assert poll_req["session_id"] == "session-recover-2"
    assert poll_req["id"] == conv["active_request_id"]
    # Old stale request was retired, not left for re-claim.
    old = next(x for x in bridge.load_inbox(st) if x["id"] == req_a["id"])
    assert old["status"] == "done"

    fin = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": poll_req["id"],
            "final": True,
            "session_id": "session-recover-2",
            "status": "idle",
            "reply": "已恢复并完成。",
            "pending_input": [],
        },
    )
    assert fin.status_code == 200
    done = _messages(client)
    assert done["running"] is False and done["status"] == "idle"
    assert done["messages"][-1]["content"] == "已恢复并完成。"


def test_fresh_active_request_poll_does_not_duplicate_poll(client, manju_env):
    st, _token = manju_env
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "进行中", "wait_ms": 0})
    req_a = _claim_and_heartbeat(client, session="session-recover-3")
    before = _messages(client)
    assert before["running"] is True

    polled = client.post("/api/assistant/poll", json={"wait_ms": 0}).json()["data"]
    assert polled["running"] is True and polled["status"] == "running"
    # A fresh claimed request is live: no extra poll is enqueued.
    assert _inbox(client) == []
    from app.core import dsh_bridge as bridge

    old = next(x for x in bridge.load_inbox(st) if x["id"] == req_a["id"])
    assert old["status"] == "claimed"
    assert bridge.load_conversation(st)["active_request_id"] == req_a["id"]


def test_stale_running_chat_auto_heals_on_new_message(client, manju_env):
    st, _token = manju_env
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "被中断的回合", "wait_ms": 0})
    req_a = _claim_and_heartbeat(client, session="session-recover-4")
    _age_claimed_request(st, req_a["id"], 120)

    # Instead of blocking with 409 forever, the next message retires the stale
    # turn and starts a new one.
    nxt = client.post("/api/assistant/chat", json={"message": "继续", "wait_ms": 0})
    assert nxt.status_code == 200, nxt.text
    data = nxt.json()["data"]
    assert data["running"] is True and data["status"] == "running"
    roles = [(m["role"], m["status"], m["content"]) for m in data["messages"]]
    assert roles[-3][0] == "assistant" and roles[-3][1] == "done" and "中断" in roles[-3][2]
    assert roles[-2][0] == "user" and roles[-2][2] == "继续"
    assert roles[-1][0] == "assistant" and roles[-1][1] == "running"
    req_b = _claim_and_heartbeat(client, session="session-recover-4")
    assert req_b["id"] != req_a["id"]
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req_b["id"], "final": True, "session_id": "session-recover-4",
            "status": "idle", "reply": "继续后的答复。", "pending_input": [],
        },
    )
    done = _messages(client)
    assert done["running"] is False and done["status"] == "idle"
    assert done["messages"][-1]["content"] == "继续后的答复。"


def test_no_session_stale_turn_heals_to_error(client, manju_env):
    st, _token = manju_env
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "尚未建立会话", "wait_ms": 0})
    req = _inbox(client)[0]  # claimed; plugin never reported a session id
    _age_claimed_request(st, req["id"], 120)

    polled = client.post("/api/assistant/poll", json={"wait_ms": 0})
    assert polled.status_code == 200
    data = polled.json()["data"]
    assert data["running"] is False and data["status"] == "error"
    last = data["messages"][-1]
    assert last["status"] == "error" and "未建立 DSH 会话" in (last.get("error") or last.get("content") or "")
    assert _inbox(client) == []


def test_stale_claimed_chat_is_reclaimed_as_poll_not_reprompted(client, manju_env):
    st, _token = manju_env
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "旧提示词", "wait_ms": 0})
    req = _claim_and_heartbeat(client, session="session-recover-5")
    # Age beyond the claim timeout so claim_inbox reclaims it.
    from app.core import dsh_bridge as bridge

    _age_claimed_request(st, req["id"], bridge.CLAIM_TIMEOUT_SECONDS + 30)
    reclaimed = _inbox(client)
    assert len(reclaimed) == 1
    item = reclaimed[0]
    assert item["id"] == req["id"]
    assert item["type"] == "poll" and item.get("resumed_from_chat") is True
    assert "message" not in item and "context" not in item


def test_pending_cancel_blocks_new_message_until_ack(client, monkeypatch):
    from app.api import routes_assistant

    monkeypatch.setattr(routes_assistant, "CANCEL_ACK_WAIT_SECONDS", 0.2)
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "正在停止", "wait_ms": 0})
    _claim_and_heartbeat(client, session="session-recover-6")
    client.post("/api/assistant/cancel", json={})

    # Cancel request is still queued (not acknowledged): a new message must not
    # race sessionController.cancel against the new prompt.
    blocked = client.post("/api/assistant/chat", json={"message": "马上继续", "wait_ms": 0})
    assert blocked.status_code == 409
    assert blocked.json()["error"]["code"] == "E_CONFLICT"

    cancel_req = _inbox(client)[0]
    assert cancel_req["type"] == "cancel"
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": cancel_req["id"], "final": True, "cancelled": True,
            "session_id": "session-recover-6", "status": "idle", "reply": "（已停止）",
        },
    )
    ok = client.post("/api/assistant/chat", json={"message": "马上继续", "wait_ms": 0})
    assert ok.status_code == 200, ok.text
    assert ok.json()["data"]["running"] is True
