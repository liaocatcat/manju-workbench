"""AI assistant「引用技能/经验」: knowledge_ids -> context.knowledge + message chips.

No DSH / GPU required: the DSH plugin side is stubbed through the real inbox
bridge (``POST /api/assistant/inbox/result``) just like ``test_assistant_bridge``.
"""
from __future__ import annotations


def _hello(client):
    return client.post(
        "/api/integrations/dsh/hello",
        json={"origin": "http://127.0.0.1:50747", "route": "/manju-workbench",
              "assistant": True, "version": "0.2.0"},
    )


def _inbox(client):
    return client.get("/api/assistant/inbox").json()["data"]["requests"]


def _note(client, title, content, **extra):
    r = client.post("/api/knowledge/notes", json={"title": title, "content": content, **extra})
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _chat(client, message, *, knowledge_ids=None, context=None):
    body = {"message": message, "wait_ms": 0}
    if knowledge_ids is not None:
        body["knowledge_ids"] = knowledge_ids
    if context is not None:
        body["context"] = context
    return client.post("/api/assistant/chat", json=body)


def _finish(client, req, *, reply="好的", session_id="sess-kn"):
    r = client.post(
        "/api/assistant/inbox/result",
        json={"request_id": req["id"], "final": True, "session_id": session_id,
              "status": "idle", "reply": reply},
    )
    assert r.status_code == 200, r.text


def _chat_request(client):
    reqs = [x for x in _inbox(client) if x.get("type") == "chat"]
    assert len(reqs) == 1, reqs
    return reqs[0]


def _last_user(data):
    users = [m for m in data["messages"] if m.get("role") == "user"]
    assert users, data["messages"]
    return users[-1]


def test_chat_injects_referenced_note_into_context_and_message(client):
    _hello(client)
    note = _note(client, "Tela 常驻经验", "先启动 tela serve，再批量出片。关键标记：TELA_KEEPALIVE_42")
    kid = note["id"]
    assert kid.startswith("note-")

    r = _chat(client, "按我引用的经验帮我检查环境", knowledge_ids=[kid], context={"page": "assistant"})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    user_msg = data["messages"][0]
    assert user_msg["role"] == "user" and user_msg["content"] == "按我引用的经验帮我检查环境"
    assert user_msg["knowledge_refs"] == [
        {"id": kid, "title": "Tela 常驻经验", "kind": "note", "source": "我的经验"}
    ]
    # The summary survives the persisted conversation round trip (for UI chips).
    saved = client.get("/api/assistant/messages").json()["data"]
    assert saved["messages"][0]["knowledge_refs"] == user_msg["knowledge_refs"]

    req = _chat_request(client)
    ctx = req["context"]
    # Existing context fields are preserved and knowledge is merged in.
    assert ctx["page"] == "assistant"
    assert isinstance(ctx.get("knowledge_hint"), str)
    assert "引用资料已注入" in ctx["knowledge_hint"]
    assert "/api/knowledge/{id}" in ctx["knowledge_hint"]
    assert len(ctx["knowledge"]) == 1
    ref = ctx["knowledge"][0]
    assert ref["id"] == kid and ref["title"] == "Tela 常驻经验"
    assert ref["kind"] == "note" and ref["kind_label"] == "我的经验"
    assert ref["source"] == "我的经验" and ref["category"] == (note["category"] or "经验")
    assert ref["truncated"] is False
    assert "TELA_KEEPALIVE_42" in ref["content"]
    assert "先启动 tela serve" in ref["content"]


def test_missing_and_non_list_knowledge_ids_are_ignored(client):
    _hello(client)
    # Only missing / blank / duplicate ids: no knowledge injected, message kept.
    r = _chat(
        client,
        "引用不存在的内容",
        knowledge_ids=["note-does-not-exist", "", "note-does-not-exist"],
        context={"page": "assistant"},
    )
    assert r.status_code == 200, r.text
    user_msg = r.json()["data"]["messages"][0]
    assert "knowledge_refs" not in user_msg
    req = _chat_request(client)
    assert req["context"] == {"page": "assistant"}
    _finish(client, req)

    # Mixed valid + missing: only the resolvable entry is injected.
    note = _note(client, "有效经验", "有效正文 MARKER_VALID")
    r = _chat(
        client,
        "引用有效和缺失",
        knowledge_ids=[note["id"], "note-missing", note["id"]],
        context={"page": "assistant"},
    )
    assert r.status_code == 200, r.text
    req = _chat_request(client)
    refs = req["context"]["knowledge"]
    assert [x["id"] for x in refs] == [note["id"]]
    assert [x["id"] for x in _last_user(r.json()["data"])["knowledge_refs"]] == [note["id"]]
    _finish(client, req)

    # Non-list knowledge_ids is ignored (no 422, no crash).
    r = _chat(client, "非列表", knowledge_ids="note-x", context={"page": "assistant"})
    assert r.status_code == 200, r.text
    assert "knowledge_refs" not in _last_user(r.json()["data"])
    req = _chat_request(client)
    assert req["context"] == {"page": "assistant"}


def test_knowledge_ids_capped_at_eight_and_deduped(client):
    _hello(client)
    notes = [_note(client, f"经验 {i}", f"正文 {i}") for i in range(10)]
    ids = [n["id"] for n in notes]
    # 11 entries with a duplicate: dedupe in order, then cap at 8.
    payload = [ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[6], ids[7], ids[8], ids[9], ids[0]]
    r = _chat(client, "引用 8 条", knowledge_ids=payload, context={"page": "assistant"})
    assert r.status_code == 200, r.text
    req = _chat_request(client)
    got = req["context"]["knowledge"]
    assert len(got) == 8
    assert [x["id"] for x in got] == ids[:8]
    assert all(x["truncated"] is False for x in got)
    refs = r.json()["data"]["messages"][0]["knowledge_refs"]
    assert [x["id"] for x in refs] == ids[:8]


def test_knowledge_content_truncated_per_entry_and_by_total_budget(client):
    _hello(client)
    long_note = _note(client, "超长经验", "L" * 20000)
    r = _chat(client, "引用超长经验", knowledge_ids=[long_note["id"]], context={"page": "assistant"})
    assert r.status_code == 200, r.text
    req = _chat_request(client)
    ref = req["context"]["knowledge"][0]
    assert ref["truncated"] is True
    assert len(ref["content"]) <= 12000
    assert ref["content"].startswith("LLLL")
    assert "GET /api/knowledge/" in ref["content"]
    _finish(client, req)

    # Total budget 24000: three 10000-char notes -> 10000 + 10000 + 4000.
    a = _note(client, "长经验A", "A" * 10000)
    b = _note(client, "长经验B", "B" * 10000)
    c = _note(client, "长经验C", "C" * 10000)
    r = _chat(client, "引用三条长经验", knowledge_ids=[a["id"], b["id"], c["id"]], context={"page": "assistant"})
    assert r.status_code == 200, r.text
    req = _chat_request(client)
    refs = req["context"]["knowledge"]
    assert [x["truncated"] for x in refs] == [False, False, True]
    assert sum(len(x["content"]) for x in refs) <= 24000
    assert len(refs[0]["content"]) == 10000
    assert len(refs[1]["content"]) == 10000
    assert len(refs[2]["content"]) == 4000
    # All three ids are still listed on the user message (chips show what was referenced).
    assert [x["id"] for x in _last_user(r.json()["data"])["knowledge_refs"]] == [a["id"], b["id"], c["id"]]


def test_knowledge_refs_helper_dedupes_skips_and_respects_limits(client, manju_env):
    from app.api.routes_knowledge import knowledge_refs

    st, _token = manju_env
    a = _note(client, "辅助A", "A" * 100)
    b = _note(client, "辅助B", "B" * 100)
    refs = knowledge_refs(st, [a["id"], "missing", a["id"], b["id"], "  "], per_limit=50, total_limit=70)
    assert [r["id"] for r in refs] == [a["id"], b["id"]]
    assert set(refs[0]) >= {"id", "title", "kind", "kind_label", "source", "category", "path", "content", "truncated"}
    assert refs[0]["truncated"] is True and len(refs[0]["content"]) == 50
    # Only 20 chars of total budget remain for the second entry.
    assert refs[1]["truncated"] is True and len(refs[1]["content"]) == 20
    assert sum(len(r["content"]) for r in refs) <= 70
    assert knowledge_refs(st, [], per_limit=50) == []
    assert knowledge_refs(st, "note-x", per_limit=50) == []
    assert knowledge_refs(st, None) == []
