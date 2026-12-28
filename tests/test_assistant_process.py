"""AI assistant live process: reasoning + tool calls displayed while running.

Covers the workbench side of the plugin's progress bridge:

* ``POST /api/assistant/inbox/progress`` merges live process snapshots into the
  running assistant message without changing turn status/content;
* snapshots are merged by item id so resumed polls keep earlier reasoning/tool
  items; timestamps prevent stale snapshots from rolling content back;
* final results retain the process and finalize live item statuses;
* process updates after completion are ignored; cancel finalizes running items.
"""
from __future__ import annotations


def _hello(client):
    r = client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench", "assistant": True, "version": "0.2.0"},
    )
    assert r.status_code == 200 and r.json()["ok"] is True


def _start_turn(client, message="检查项目"):
    _hello(client)
    r = client.post("/api/assistant/chat", json={"message": message, "wait_ms": 0})
    assert r.status_code == 200, r.text
    req = client.get("/api/assistant/inbox").json()["data"]["requests"][0]
    return req


def _messages(client):
    return client.get("/api/assistant/messages").json()["data"]


def _progress(client, req, process, ts, **extra):
    return client.post(
        "/api/assistant/inbox/progress",
        json={
            "request_id": req["id"],
            "conversation_id": req.get("conversation_id"),
            "session_id": "session-proc-1",
            "process": process,
            "process_ts": ts,
            **extra,
        },
    )


def _item(process, item_id):
    return next(x for x in process if x["id"] == item_id)


def test_live_process_progress_is_visible_then_retained_on_final(client):
    req = _start_turn(client)
    msgs = _messages(client)
    assert msgs["messages"][-1]["content"] == ""
    assert msgs["messages"][-1]["status"] == "running"

    # 1) Reasoning starts streaming + a tool call begins.
    r = _progress(
        client,
        req,
        [
            {"id": "r:1:1:0", "kind": "reasoning", "text": "先检查项目状态", "status": "streaming", "turn": 1, "step": 1},
            {"id": "tool:call_1", "kind": "tool", "name": "mw_status", "arguments": "{}",
             "call_id": "call_1", "status": "running", "turn": 1, "step": 1},
        ],
        ts=1000,
    )
    assert r.status_code == 200 and r.json()["data"]["accepted"] is True
    msgs = _messages(client)
    msg = msgs["messages"][-1]
    assert msgs["running"] is True and msg["status"] == "running" and msg["content"] == ""
    assert [x["id"] for x in msg["process"]] == ["r:1:1:0", "tool:call_1"]
    assert _item(msg["process"], "r:1:1:0")["text"] == "先检查项目状态"

    # 2) More reasoning + tool result arrive; same ids merge in place.
    r = _progress(
        client,
        req,
        [
            {"id": "r:1:1:0", "kind": "reasoning", "text": "先检查项目状态，再调用工具。",
             "status": "done", "turn": 1, "step": 1},
            {"id": "tool:call_1", "kind": "tool", "name": "mw_status", "arguments": "{}",
             "call_id": "call_1", "result": "{\"ok\":true}", "status": "done", "turn": 1, "step": 1},
        ],
        ts=1100,
    )
    assert r.status_code == 200
    msg = _messages(client)["messages"][-1]
    assert [x["id"] for x in msg["process"]] == ["r:1:1:0", "tool:call_1"]
    assert _item(msg["process"], "r:1:1:0")["text"] == "先检查项目状态，再调用工具。"
    assert _item(msg["process"], "tool:call_1")["result"] == "{\"ok\":true}"
    assert _item(msg["process"], "tool:call_1")["status"] == "done"

    # 3) A stale snapshot (older process_ts) must not roll content back.
    r = _progress(
        client,
        req,
        [{"id": "r:1:1:0", "kind": "reasoning", "text": "旧内容", "status": "streaming"}],
        ts=900,
    )
    assert r.status_code == 200
    msg = _messages(client)["messages"][-1]
    assert _item(msg["process"], "r:1:1:0")["text"] == "先检查项目状态，再调用工具。"
    assert _item(msg["process"], "tool:call_1")["result"] == "{\"ok\":true}"

    # 4) Final reply: process is retained, live statuses finalized, content set.
    fin = client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"],
            "final": True,
            "session_id": "session-proc-1",
            "status": "idle",
            "reply": "项目状态正常，无须操作。",
            "pending_input": [],
            "after_seq": 12,
            "process_ts": 1200,
            "process": [
                {"id": "r:1:1:0", "kind": "reasoning", "text": "先检查项目状态，再调用工具。", "status": "done"},
                {"id": "tool:call_1", "kind": "tool", "name": "mw_status", "arguments": "{}",
                 "call_id": "call_1", "result": "{\"ok\":true}", "status": "done"},
            ],
        },
    )
    assert fin.status_code == 200 and fin.json()["data"]["accepted"] is True
    data = _messages(client)
    msg = data["messages"][-1]
    assert data["session_id"] == "session-proc-1"
    assert data["status"] == "idle" and data["running"] is False
    assert msg["content"] == "项目状态正常，无须操作。"
    assert msg["status"] == "done"
    assert [x["id"] for x in msg["process"]] == ["r:1:1:0", "tool:call_1"]

    # 5) Late progress after the request completed is ignored.
    late = _progress(
        client,
        req,
        [{"id": "r:1:1:0", "kind": "reasoning", "text": "迟到内容", "status": "streaming"}],
        ts=9999,
    )
    assert late.status_code == 200
    assert late.json()["data"].get("ignored") is True
    assert _item(_messages(client)["messages"][-1]["process"], "r:1:1:0")["text"] == "先检查项目状态，再调用工具。"


def test_resumed_tracker_snapshot_merges_without_wiping_earlier_steps(client):
    req = _start_turn(client)
    # First tracker saw step 1 reasoning + tool call.
    _progress(
        client,
        req,
        [
            {"id": "r:1:1:0", "kind": "reasoning", "text": "第一步思考", "status": "done", "turn": 1, "step": 1},
            {"id": "tool:call_1", "kind": "tool", "name": "mw_status", "arguments": "{}",
             "call_id": "call_1", "status": "done", "turn": 1, "step": 1},
        ],
        ts=1000,
    )
    # A new tracker after a resume only has step 2 items; merge must keep step 1.
    _progress(
        client,
        req,
        [
            {"id": "r:1:2:0", "kind": "reasoning", "text": "第二步思考", "status": "streaming", "turn": 1, "step": 2},
            {"id": "tool:call_2", "kind": "tool", "name": "mw_projects_list", "arguments": "{}",
             "call_id": "call_2", "status": "running", "turn": 1, "step": 2},
        ],
        ts=2000,
    )
    msg = _messages(client)["messages"][-1]
    assert [x["id"] for x in msg["process"]] == [
        "r:1:1:0", "tool:call_1", "r:1:2:0", "tool:call_2",
    ]
    assert _item(msg["process"], "r:1:1:0")["text"] == "第一步思考"
    assert _item(msg["process"], "r:1:2:0")["text"] == "第二步思考"


def test_input_required_keeps_pending_tool_running_then_cancel_finalizes(client):
    req = _start_turn(client, "需要审批")
    _progress(
        client,
        req,
        [
            {"id": "r:1:1:0", "kind": "reasoning", "text": "准备调用高风险工具", "status": "done"},
            {"id": "tool:call_9", "kind": "tool", "name": "mw_video_generate", "arguments": "{}",
             "call_id": "call_9", "status": "running"},
        ],
        ts=1000,
    )
    # Waiting for approval: running tool status is preserved.
    client.post(
        "/api/assistant/inbox/result",
        json={
            "request_id": req["id"], "final": False, "session_id": "session-proc-1",
            "status": "input-required", "reply": "", "pending_input": ["approval"],
            "after_seq": 5, "process_ts": 1100,
        },
    )
    msg = _messages(client)["messages"][-1]
    assert msg["status"] == "running"
    assert _item(msg["process"], "tool:call_9")["status"] == "running"

    # Cancel finalizes the live spinner but keeps the process.
    cancelled = client.post("/api/assistant/cancel", json={})
    assert cancelled.status_code == 200
    msg = _messages(client)["messages"][-1]
    assert msg["status"] == "done"
    assert _item(msg["process"], "tool:call_9")["status"] == "done"
    assert _item(msg["process"], "r:1:1:0")["text"] == "准备调用高风险工具"
