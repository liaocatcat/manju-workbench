"""DSH inbox bridge + AI assistant conversation tests (no DSH / GPU required)."""
from __future__ import annotations

import time


def _hello(client, origin="http://127.0.0.1:50747", models=None, default_model=None, dsh_default_model=None):
    body = {"origin": origin, "route": "/manju-workbench", "assistant": True, "version": "0.2.0"}
    if models is not None:
        body["models"] = models
    if default_model is not None:
        body["default_model"] = default_model
    if dsh_default_model is not None:
        body["dsh_default_model"] = dsh_default_model
    return client.post("/api/integrations/dsh/hello", json=body)


MODELS = [
    {
        "provider": "company",
        "model": "deepseek-v4.1-flash-1214",
        "name": "DeepSeek V4.1",
        "description": "主力云端",
        "provider_name": "Company",
    },
    {"provider": "local", "model": "qwen3", "name": "Qwen3"},
]


def test_hello_marks_dsh_connected(client):
    r = _hello(client)
    assert r.status_code == 200 and r.json()["ok"] is True
    status = client.get("/api/assistant/status").json()["data"]
    assert status["dsh"]["connected"] is True
    assert status["dsh"]["assistant"] is True
    assert status["dsh"]["origin"] == "http://127.0.0.1:50747"
    assert status["dsh"]["error"] is None
    # /api/status carries the same bridge status for the topbar/settings.
    full = client.get("/api/status").json()["data"]
    assert full["dsh"]["connected"] is True
    assert full["dsh"]["assistant"] is True


def test_hello_rejects_non_loopback_origin(client):
    r = _hello(client, origin="http://example.com:50747")
    assert r.status_code == 422
    assert r.json()["ok"] is False


def test_chat_inbox_roundtrip_and_poll(client):
    _hello(client)
    r = client.post(
        "/api/assistant/chat",
        json={"message": "列出项目", "wait_ms": 0, "context": {"page": "assistant"}},
    )
    assert r.status_code == 200
    data = r.json()["data"]
    assert data["status"] == "running" and data["running"] is True
    assert [m["role"] for m in data["messages"]] == ["user", "assistant"]
    assert data["messages"][-1]["status"] == "running"
    assert data["session_id"] is None

    inbox = client.get("/api/assistant/inbox").json()["data"]["requests"]
    assert len(inbox) == 1
    req = inbox[0]
    assert req["type"] == "chat" and req["message"] == "列出项目"
    assert req["context"] == {"page": "assistant"}

    # Heartbeat: session id + baseline cursor are learned, still running.
    hb = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": False,
            "session_id": "session-test-1",
            "status": "running",
            "reply": "",
            "pending_input": [],
            "after_seq": 10,
        },
    )
    assert hb.status_code == 200 and hb.json()["data"]["accepted"] is True
    assert client.get("/api/assistant/inbox").json()["data"]["requests"] == []

    # Final result completes the placeholder (no duplicate message).
    fin = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": True,
            "session_id": "session-test-1",
            "status": "idle",
            "reply": "共有 3 个项目。",
            "pending_input": [],
            "after_seq": 10,
        },
    )
    assert fin.status_code == 200 and fin.json()["data"]["accepted"] is True
    msgs = client.get("/api/assistant/messages").json()["data"]
    assert msgs["session_id"] == "session-test-1"
    assert msgs["running"] is False and msgs["status"] == "idle"
    assert len(msgs["messages"]) == 2
    assert msgs["messages"][-1]["content"] == "共有 3 个项目。"
    assert msgs["messages"][-1]["status"] == "done"
    # Poll on an idle conversation is a cheap no-op.
    polled = client.post("/api/assistant/poll", json={"wait_ms": 0}).json()["data"]
    assert polled["status"] == "idle" and polled["running"] is False


def test_chat_conflict_while_running_and_cancel(client):
    _hello(client)
    first = client.post("/api/assistant/chat", json={"message": "第一条", "wait_ms": 0})
    assert first.status_code == 200
    second = client.post("/api/assistant/chat", json={"message": "第二条", "wait_ms": 0})
    assert second.status_code == 409
    assert second.json()["error"]["code"] == "E_CONFLICT"
    inbox = client.get("/api/assistant/inbox").json()["data"]["requests"]
    assert len(inbox) == 1
    client.post(
        "/api/assistant/inbox/result",
        json={"request_id": inbox[0]["id"], "final": False, "session_id": "session-test-2", "status": "running"},
    )
    cancelled = client.post("/api/assistant/cancel", json={}).json()["data"]
    assert cancelled["cancelled"] is True
    assert cancelled["running"] is False
    # The plugin picks up the cancel request; posting its result must not duplicate text.
    cancel_reqs = client.get("/api/assistant/inbox").json()["data"]["requests"]
    assert any(x["type"] == "cancel" for x in cancel_reqs)
    cancel_req = next(x for x in cancel_reqs if x["type"] == "cancel")
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": cancel_req["id"],
            "final": True,
            "cancelled": True,
            "session_id": "session-test-2",
            "status": "idle",
            "reply": "（已停止）",
        },
    )
    msgs = client.get("/api/assistant/messages").json()["data"]
    assert msgs["running"] is False
    assert len(msgs["messages"]) == 2  # user + one assistant placeholder, no extra


def test_input_required_then_poll_creates_continuation(client):
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "需要审批的操作", "wait_ms": 0})
    req = client.get("/api/assistant/inbox").json()["data"]["requests"][0]
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": True,
            "session_id": "session-test-3",
            "status": "input-required",
            "reply": "",
            "pending_input": ["approval"],
            "after_seq": 5,
        },
    )
    data = client.get("/api/assistant/messages").json()["data"]
    assert data["running"] is True and data["status"] == "input-required"
    assert data["pending_input"] == ["approval"]
    # Clicking "continue" polls: a poll request is queued for the plugin.
    polled = client.post("/api/assistant/poll", json={"wait_ms": 0}).json()["data"]
    assert polled["running"] is True
    poll_reqs = client.get("/api/assistant/inbox").json()["data"]["requests"]
    assert len(poll_reqs) == 1 and poll_reqs[0]["type"] == "poll"
    assert poll_reqs[0]["after_seq"] == 5
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": poll_reqs[0]["id"],
            "final": True,
            "session_id": "session-test-3",
            "status": "idle",
            "reply": "已继续完成。",
            "pending_input": [],
            "after_seq": 5,
        },
    )
    done = client.get("/api/assistant/messages").json()["data"]
    assert done["running"] is False and done["status"] == "idle"
    assert done["messages"][-1]["content"] == "已继续完成。"


def test_reset_starts_new_conversation_and_ignores_stale_result(client):
    _hello(client)
    client.post("/api/assistant/chat", json={"message": "旧会话", "wait_ms": 0})
    req = client.get("/api/assistant/inbox").json()["data"]["requests"][0]
    client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req["id"], "final": False, "session_id": "session-old", "status": "running"},
    )
    reset = client.post("/api/assistant/reset", json={}).json()["data"]
    assert reset["reset"] is True and reset["session_id"] is None
    assert reset["messages"] == [] and reset["running"] is False
    # A late result from the old session must not resurrect the cleared chat.
    late = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req["id"], "final": True, "session_id": "session-old", "status": "idle", "reply": "旧回复"},
    )
    assert late.status_code == 200
    msgs = client.get("/api/assistant/messages").json()["data"]
    assert msgs["messages"] == [] and msgs["session_id"] is None


def test_heartbeat_expiry_marks_dsh_offline(client, manju_env):
    from app.core import dsh_bridge as bridge

    st, _token = manju_env
    _hello(client)
    assert client.get("/api/assistant/status").json()["data"]["dsh"]["connected"] is True
    # Simulate an old heartbeat.
    saved = bridge._read_setting(st, bridge.SETTINGS_KEY_INTEGRATION, None)
    saved["updated_at"] = "2020-01-01T00:00:00+08:00"
    bridge._write_setting(st, bridge.SETTINGS_KEY_INTEGRATION, saved)
    status = client.get("/api/assistant/status").json()["data"]
    assert status["dsh"]["connected"] is False
    assert "过期" in (status["dsh"]["error"] or "")


def test_model_catalog_and_switch_roundtrip(client):
    default_model = {"provider": "company", "model": "deepseek-v4.1-flash-1214", "reasoningEffort": "max"}
    dsh_default_model = {"provider": "company", "model": "dsh-default-model"}
    hello = _hello(client, models=MODELS, default_model=default_model, dsh_default_model=dsh_default_model)
    assert hello.status_code == 200
    saved = hello.json()["data"]
    assert saved["models"][0]["provider"] == "company"
    assert saved["models"][1]["name"] == "Qwen3"
    assert saved["default_model"] == default_model
    assert saved["dsh_default_model"] == dsh_default_model
    assert saved["selected_model"] is None

    # An older plugin heartbeat without model fields must not wipe the catalog.
    _hello(client)
    models = client.get("/api/assistant/models").json()["data"]
    assert [m["provider"] for m in models["models"]] == ["company", "local"]
    assert models["default_model"] == default_model
    assert models["dsh_default_model"] == dsh_default_model
    assert models["selected_model"] is None
    assert models["dsh"]["connected"] is True
    assert "models" not in models["dsh"]

    put = client.put(
        "/api/assistant/model",
        json={"provider": "local", "model": "qwen3", "reasoningEffort": "high"},
    )
    assert put.status_code == 200
    selected = put.json()["data"]["selected_model"]
    assert selected == {"provider": "local", "model": "qwen3", "reasoningEffort": "high"}
    assert put.json()["data"]["default_model"] == default_model

    models = client.get("/api/assistant/models").json()["data"]
    assert models["selected_model"] == selected
    status = client.get("/api/assistant/status").json()["data"]
    assert status["selected_model"] == selected
    assert status["default_model"] == default_model

    chat = client.post("/api/assistant/chat", json={"message": "你好", "wait_ms": 0})
    assert chat.status_code == 200
    inbox = client.get("/api/assistant/inbox").json()["data"]["requests"]
    assert len(inbox) == 1
    assert inbox[0]["type"] == "chat" and inbox[0]["message"] == "你好"
    assert inbox[0]["model"] == selected

    deleted = client.delete("/api/assistant/model")
    assert deleted.status_code == 200
    assert deleted.json()["data"]["selected_model"] is None
    assert client.get("/api/assistant/models").json()["data"]["selected_model"] is None
    assert client.get("/api/assistant/status").json()["data"]["selected_model"] is None


def test_model_put_rejects_unknown_and_empty(client):
    _hello(client, models=MODELS)

    unknown = client.put("/api/assistant/model", json={"provider": "local", "model": "not-in-catalog"})
    assert unknown.status_code == 422
    err = unknown.json()["error"]
    assert err["code"] == "E_VALIDATION"
    assert err.get("fix")
    assert client.get("/api/assistant/models").json()["data"]["selected_model"] is None

    for body in (
        {"provider": "", "model": "qwen3"},
        {"provider": "local", "model": "   "},
        {},
        {"provider": 1, "model": "qwen3"},
    ):
        r = client.put("/api/assistant/model", json=body)
        assert r.status_code == 422, body
        assert r.json()["error"]["code"] == "E_VALIDATION", body


def test_model_put_without_catalog_accepts_nonempty(client):
    _hello(client)  # old plugin: no model catalog reported
    r = client.put("/api/assistant/model", json={"provider": "company", "model": "any-model"})
    assert r.status_code == 200
    assert r.json()["data"]["selected_model"] == {"provider": "company", "model": "any-model"}


def test_model_catalog_is_sanitized_and_capped(client):
    many = [{"provider": "p", "model": f"m{i}"} for i in range(350)]
    many.insert(0, {"provider": "", "model": "bad"})
    many.insert(1, "not-a-dict")
    hello = _hello(client, models=many)
    assert hello.status_code == 200
    models = hello.json()["data"]["models"]
    assert len(models) == 300
    assert all(m["provider"] == "p" and m["name"] == m["model"] for m in models)


def test_reasoning_efforts_catalog_and_validation(client):
    """DSH reasoning effort ranges survive hello; invalid explicit effort is rejected."""
    model = {
        "provider": "company",
        "model": "deepseek-reasoner",
        "name": "DeepSeek Reasoner",
        "reasoning": {
            "efforts": [
                {"id": "low", "name": "低", "description": "更快"},
                {"id": "high", "name": "高", "description": "更深"},
            ],
            "defaultEffort": "high",
        },
    }
    hello = _hello(client, models=[model])
    assert hello.status_code == 200
    data = hello.json()["data"]
    saved = data["models"][0]
    assert [e["id"] for e in saved["reasoning"]["efforts"]] == ["low", "high"]
    assert saved["reasoning"]["defaultEffort"] == "high"

    ok = client.put(
        "/api/assistant/model",
        json={"provider": "company", "model": "deepseek-reasoner", "reasoningEffort": "high"},
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["data"]["selected_model"]["reasoningEffort"] == "high"

    bad = client.put(
        "/api/assistant/model",
        json={"provider": "company", "model": "deepseek-reasoner", "reasoningEffort": "max"},
    )
    assert bad.status_code == 422, bad.text
    assert bad.json()["error"]["code"] == "E_VALIDATION"
    assert "可选" in bad.json()["error"]["message"]

    # Empty effort means follow the model default; it must be accepted and
    # must clear any previously saved explicit depth.
    default = client.put(
        "/api/assistant/model",
        json={"provider": "company", "model": "deepseek-reasoner"},
    )
    assert default.status_code == 200, default.text
    assert "reasoningEffort" not in default.json()["data"]["selected_model"]


def test_health_check_roundtrip_is_programmatic(client, manju_env):
    """Health probe answers via the inbox without any AI turn or conversation."""
    import threading

    from app.core import dsh_bridge as bridge

    st, _ = manju_env
    _hello(client)
    before = client.get("/api/assistant/messages").json()["data"]
    done = threading.Event()

    def responder():
        deadline = time.time() + 3
        while time.time() < deadline:
            items = bridge.load_inbox(st)
            req = next((x for x in items if x.get("type") == "health"), None)
            if req is not None:
                req["result"] = {
                    "ok": True,
                    "service": "dsh-manju-workbench",
                    "version": "0.2.0",
                    "session_controller": True,
                }
                req["status"] = "done"
                req["finished_at"] = "2026-12-26T00:00:00+08:00"
                bridge.save_inbox(st, items)
                done.set()
                return
            time.sleep(0.02)

    worker = threading.Thread(target=responder, daemon=True)
    worker.start()
    r = client.post("/api/health/check", json={"timeout_ms": 1500})
    worker.join(timeout=2)
    assert done.is_set(), "probe request should reach the inbox"
    assert r.status_code == 200
    data = r.json()["data"]
    assert data["ok"] is True
    assert data["mode"] == "programmatic"
    assert data["ai_invoked"] is False
    assert data["conversation_created"] is False
    assert data["dsh"]["connected"] is True
    assert data["dsh"]["probe"]["ok"] is True
    assert data["dsh"]["probe"]["plugin"]["service"] == "dsh-manju-workbench"
    # No message, session or conversation was created, and the probe request
    # does not linger in the inbox.
    after = client.get("/api/assistant/messages").json()["data"]
    assert after["messages"] == before["messages"]
    assert after["session_id"] == before["session_id"]
    assert all(req.get("type") != "health" for req in bridge.load_inbox(st))


def test_health_check_rejects_non_probe_reply(client, manju_env):
    """An old plugin answering health as a poll must not look like success."""
    import threading

    from app.core import dsh_bridge as bridge

    st, _ = manju_env
    _hello(client)
    done = threading.Event()

    def responder():
        deadline = time.time() + 3
        while time.time() < deadline:
            items = bridge.load_inbox(st)
            req = next((x for x in items if x.get("type") == "health"), None)
            if req is not None:
                req["result"] = {"session_id": None, "status": "idle", "reply": ""}
                req["status"] = "done"
                bridge.save_inbox(st, items)
                done.set()
                return
            time.sleep(0.02)

    worker = threading.Thread(target=responder, daemon=True)
    worker.start()
    r = client.post("/api/health/check", json={"timeout_ms": 1500})
    worker.join(timeout=2)
    assert done.is_set()
    data = r.json()["data"]
    assert data["ok"] is False
    assert data["dsh"]["probe"]["ok"] is False
    assert "非探针回执" in data["dsh"]["probe"]["error"]
    assert data["conversation_created"] is False


def test_health_check_timeout_does_not_touch_conversation(client):
    _hello(client)
    before = client.get("/api/assistant/messages").json()["data"]
    r = client.post("/api/health/check", json={"timeout_ms": 120})
    assert r.status_code == 200
    data = r.json()["data"]
    assert data["ok"] is False
    assert data["mode"] == "programmatic"
    assert data["ai_invoked"] is False
    assert data["conversation_created"] is False
    assert data["dsh"]["connected"] is True
    assert data["dsh"]["probe"]["ok"] is False
    assert "未在限定时间内回复" in data["dsh"]["probe"]["error"]
    after = client.get("/api/assistant/messages").json()["data"]
    assert after["messages"] == before["messages"]
    assert after["session_id"] == before["session_id"]


def test_health_probe_result_route_is_isolated(client, manju_env):
    """A health result must never fall through to conversation handling."""
    from app.core import dsh_bridge as bridge
    from app.core.ids import new_id

    st, _ = manju_env
    _hello(client)
    before = client.get("/api/assistant/messages").json()["data"]
    request_id = new_id("areq")
    bridge.enqueue_request(st, {"id": request_id, "type": "health"})
    r = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": request_id, "final": True, "result": {"ok": True, "version": "0.2.0"}},
    )
    assert r.status_code == 200
    assert r.json()["data"]["accepted"] is True and r.json()["data"]["probe"] is True
    item = bridge.find_request(st, request_id)
    assert item is not None and item["status"] == "done"
    assert item["result"]["version"] == "0.2.0"
    after = client.get("/api/assistant/messages").json()["data"]
    assert after["messages"] == before["messages"]
    assert after["session_id"] == before["session_id"]
    bridge.remove_request(st, request_id)
