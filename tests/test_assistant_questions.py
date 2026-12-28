"""Inline answering of DSH ask_user_question from the workbench."""
from __future__ import annotations


def _hello(client):
    return client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench",
              "assistant": True, "version": "0.2.0"},
    )


def _inbox(client):
    return client.get("/api/assistant/inbox").json()["data"]["requests"]


def _question_batch(**overrides):
    batch = {
        "id": "q_test",
        "session_id": "sess-q",
        "call_id": None,
        "timed": False,
        "status": "pending",
        "questions": [
            {
                "id": "q1",
                "header": "选一个",
                "question": "用哪个方案？",
                "options": [{"label": "方案A"}, {"label": "方案B"}],
                "multiSelect": False,
            },
            {
                "id": "q2",
                "question": "还要哪些？",
                "options": [{"label": "X"}, {"label": "Y"}],
                "multiSelect": True,
            },
        ],
        "created_at": "2026-12-28T12:00:00+08:00",
    }
    batch.update(overrides)
    return batch


def _start_question_turn(client):
    _hello(client)
    conv = client.post("/api/assistant/conversations", json={}).json()["data"]
    cid = conv["conversation_id"]
    chat = client.post(
        "/api/assistant/chat",
        json={"message": "开始任务", "conversation_id": cid, "wait_ms": 0},
    )
    assert chat.status_code == 200, chat.text
    req = _inbox(client)[0]
    assert req["conversation_id"] == cid
    partial = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": False,
            "session_id": "sess-q",
            "status": "input-required",
            "reply": "",
            "pending_input": ["question"],
            "pending_questions": [_question_batch()],
        },
    )
    assert partial.status_code == 200, partial.text
    return cid, req


def test_answer_question_roundtrip_and_status(client):
    cid, chat_req = _start_question_turn(client)

    status = client.get("/api/assistant/status").json()["data"]
    assert status["status"] == "input-required"
    assert status["pending_input"] == ["question"]
    assert status["pending_questions"][0]["id"] == "q_test"

    messages = client.get("/api/assistant/messages").json()["data"]
    assert messages["pending_questions"][0]["questions"][0]["question"] == "用哪个方案？"

    answered = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [
                {"id": "q1", "selected": ["方案A"]},
                {"id": "q2", "selected": ["X", "Y"], "custom": "补充说明"},
            ],
        },
    )
    assert answered.status_code == 200, answered.text
    data = answered.json()["data"]
    # The answer endpoint acknowledges immediately; the turn is now running and
    # the card is read-only while the plugin admits the answer.
    assert data["status"] == "running"
    assert data["pending_input"] == []
    batch = data["pending_questions"][0]
    assert batch["status"] == "answered"
    assert batch["answers"][1]["selected"] == ["X", "Y"]
    assert batch["answers"][1]["custom"] == "补充说明"

    inbox = _inbox(client)
    answer_req = next(item for item in inbox if item.get("type") == "question_answer")
    assert answer_req["question_id"] == "q_test"
    assert answer_req["answers"][0] == {"id": "q1", "selected": ["方案A"]}
    assert answer_req["answers"][1] == {"id": "q2", "selected": ["X", "Y"], "custom": "补充说明"}

    ack = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": answer_req["id"],
            "final": True,
            "type": "question_answer",
            "session_id": "sess-q",
            "result": {"ok": True, "question_id": "q_test"},
        },
    )
    assert ack.status_code == 200, ack.text
    assert ack.json()["data"]["question_answer"] is True

    final = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": chat_req["id"],
            "final": True,
            "session_id": "sess-q",
            "status": "idle",
            "reply": "已按回答继续完成",
            "pending_input": [],
            "pending_questions": [],
        },
    )
    assert final.status_code == 200, final.text
    after = client.get("/api/assistant/messages").json()["data"]
    assert after["status"] == "idle"
    assert after["messages"][-1]["content"] == "已按回答继续完成"
    # Keep the answered card for this completed turn; the next user message clears it.
    assert after["pending_questions"][0]["status"] == "answered"

    nxt = client.post(
        "/api/assistant/chat",
        json={"message": "下一轮", "conversation_id": cid, "wait_ms": 0},
    )
    assert nxt.status_code == 200, nxt.text
    assert nxt.json()["data"]["pending_questions"] == []


def test_answer_validation_and_failed_delivery_unlocks_card(client):
    cid, _chat_req = _start_question_turn(client)

    bad_label = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [
                {"id": "q1", "selected": ["不存在"]},
                {"id": "q2", "selected": []},
            ],
        },
    )
    assert bad_label.status_code == 422, bad_label.text
    missing = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [{"id": "q1", "selected": ["方案A"]}],
        },
    )
    assert missing.status_code == 422, missing.text

    # A single-select custom text replaces that question's selected label.
    custom = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [
                {"id": "q1", "selected": ["方案A"], "custom": "其实选 C"},
                {"id": "q2", "selected": []},
            ],
        },
    )
    assert custom.status_code == 200, custom.text
    assert custom.json()["data"]["pending_questions"][0]["answers"][0] == {
        "id": "q1", "selected": [], "custom": "其实选 C",
    }
    # Re-submitting an answered batch is a conflict.
    repeat = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [
                {"id": "q1", "selected": ["方案A"]},
                {"id": "q2", "selected": []},
            ],
        },
    )
    assert repeat.status_code == 409, repeat.text

    answer_req = next(item for item in _inbox(client) if item.get("type") == "question_answer")
    failed = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": answer_req["id"],
            "final": True,
            "type": "question_answer",
            "session_id": "sess-q",
            "result": {"ok": False, "error": "DSH 已断开"},
        },
    )
    assert failed.status_code == 200, failed.text
    after = client.get("/api/assistant/messages").json()["data"]
    assert after["status"] == "input-required"
    assert after["pending_input"] == ["question"]
    batch = after["pending_questions"][0]
    assert batch["status"] == "pending"
    assert "answers" not in batch
    assert batch["error"] == "DSH 已断开"

    # Retrying after the failure is accepted again.
    retry = client.post(
        "/api/assistant/questions/answer",
        json={
            "conversation_id": cid,
            "question_id": "q_test",
            "answers": [
                {"id": "q1", "selected": ["方案B"]},
                {"id": "q2", "selected": ["Y"]},
            ],
        },
    )
    assert retry.status_code == 200, retry.text
    assert retry.json()["data"]["pending_questions"][0]["status"] == "answered"


def test_legacy_input_required_without_questions_stays_input_required(client):
    _hello(client)
    conv = client.post("/api/assistant/conversations", json={}).json()["data"]
    cid = conv["conversation_id"]
    client.post("/api/assistant/chat", json={"message": "老问题", "conversation_id": cid, "wait_ms": 0})
    req = _inbox(client)[0]
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": False,
            "session_id": "sess-legacy",
            "status": "input-required",
            "pending_input": ["question"],
            "reply": "",
        },
    )
    status = client.get("/api/assistant/status").json()["data"]
    assert status["status"] == "input-required"
    assert status["pending_questions"] == []
