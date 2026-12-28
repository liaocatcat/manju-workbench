"""Multiple AI assistant conversations: list/create/select/delete + routing."""
from __future__ import annotations


def _hello(client):
    return client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench",
              "assistant": True, "version": "0.2.0"},
    )


def _inbox(client):
    return client.get("/api/assistant/inbox").json()["data"]["requests"]


def _result(client, req, *, session_id, reply, final=True, status="idle"):
    return client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req["id"], "final": final, "session_id": session_id,
              "status": status, "reply": reply},
    )


def test_conversation_history_routes_results_and_preserves_old_on_reset(client):
    _hello(client)
    base = client.get("/api/assistant/conversations").json()["data"]
    assert base["total"] >= 1

    a = client.post("/api/assistant/conversations", json={"title": "会话A"}).json()["data"]
    aid = a["conversation_id"]
    b = client.post("/api/assistant/conversations", json={}).json()["data"]
    bid = b["conversation_id"]
    assert aid and bid and aid != bid and b["active_id"] == bid

    # Sending to A while B is active must not change A/B or lose A's reply.
    r = client.post("/api/assistant/chat", json={
        "message": "A 的问题", "conversation_id": aid, "wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    assert r.json()["data"]["conversation_id"] == aid
    req = _inbox(client)[0]
    assert req["conversation_id"] == aid

    _result(client, req, session_id="sess-a", reply="A 的回复")
    active_b = client.get("/api/assistant/messages").json()["data"]
    assert active_b["conversation_id"] == bid
    assert active_b["messages"] == []

    selected = client.post(f"/api/assistant/conversations/{aid}/select", json={}).json()["data"]
    assert selected["conversation_id"] == aid
    roles = [m["role"] for m in selected["messages"]]
    assert roles == ["user", "assistant"]
    assert selected["messages"][-1]["content"] == "A 的回复"
    assert selected["conversation_title"] == "会话A"

    # New conversation via legacy reset keeps A in history.
    reset = client.post("/api/assistant/reset", json={}).json()["data"]
    assert reset["reset"] is True and reset["messages"] == []
    new_id = reset["conversation_id"]
    assert new_id not in (aid, bid)
    ids = {item["id"] for item in client.get("/api/assistant/conversations").json()["data"]["items"]}
    assert aid in ids and bid in ids and new_id in ids
    again = client.post(f"/api/assistant/conversations/{aid}/select", json={}).json()["data"]
    assert again["messages"][-1]["content"] == "A 的回复"

    # Deleting the active conversation switches to another one and removes it.
    deleted = client.delete(f"/api/assistant/conversations/{aid}").json()["data"]
    assert deleted["deleted"] == aid
    assert deleted["conversation_id"] != aid
    ids = {item["id"] for item in deleted["conversations"]}
    assert aid not in ids and bid in ids


def test_delete_last_conversation_keeps_a_fresh_one(client):
    _hello(client)
    first = client.get("/api/assistant/conversations").json()["data"]["items"][0]["id"]
    out = client.delete(f"/api/assistant/conversations/{first}").json()["data"]
    assert out["deleted"] == first
    items = client.get("/api/assistant/conversations").json()["data"]
    assert items["total"] >= 1
    assert items["items"][0]["id"] != first


def test_delete_running_conversation_removes_and_cancels(client):
    _hello(client)
    c = client.post("/api/assistant/conversations", json={}).json()["data"]
    cid = c["conversation_id"]
    chat = client.post("/api/assistant/chat", json={"message": "运行中", "conversation_id": cid, "wait_ms": 0})
    assert chat.json()["data"]["conversation_title"] == "运行中"
    req = _inbox(client)[0]
    assert req["conversation_id"] == cid
    out = client.delete(f"/api/assistant/conversations/{cid}").json()["data"]
    assert out["deleted"] == cid
    ids = {item["id"] for item in out["conversations"]}
    assert cid not in ids
    # A cancel request for the removed DSH session is queued; the late chat
    # result must not recreate or touch the deleted entry.
    late = _result(client, req, session_id="sess-c", reply="不应出现")
    assert late.status_code == 200
    ids = {item["id"] for item in client.get("/api/assistant/conversations").json()["data"]["items"]}
    assert cid not in ids
