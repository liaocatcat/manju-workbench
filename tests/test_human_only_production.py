"""AI-confirm gate tests.

Production, review and deletion endpoints are risky for an AI assistant.  The
user asked to replace the old hard 403 with a soft prompt: an unconfirmed
agent call returns ``409 E_AI_CONFIRM_REQUIRED``; after the user explicitly
confirms, the AI may retry the same call with ``ai_confirm`` (header, query or
tool flag).  Owner page behaviour must stay unchanged, and each bypass must be
audited.
"""
from __future__ import annotations

import json

import pytest

from app.api.deps import assert_human_production
from app.db.conn import connect
from app.errors import ManjuError


def _new_project(client, title: str = "AI 授权确认闸门测试") -> tuple[str, str]:
    created = client.post(
        "/api/projects",
        json={
            "title": title,
            "profile": "red",
            "content_rating": "sfw",
            "episodes": 1,
            "segments": [{"ep": 1, "seg": 1, "title": "闸门段"}],
        },
    )
    assert created.status_code == 201, created.text[:800]
    pid = created.json()["data"]["project"]["id"]
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs, "project creation should have one segment"
    return pid, segs[0]["id"]


def test_gate_owner_passes_and_agent_requires_ai_confirm():
    assert assert_human_production({"actor": "owner"}) is None

    for actor_name in ("agent", "system"):
        with pytest.raises(ManjuError) as exc:
            assert_human_production({"actor": actor_name, "agent_task": "task-1"})
        err = exc.value
        assert err.code == "E_AI_CONFIRM_REQUIRED"
        assert err.http_status == 409
        assert err.details["actor"] == actor_name
        assert err.details["agent_task"] == "task-1"
        assert err.details["requires_user_confirmation"] is True
        assert "确认" in err.message
        assert "ai_confirm" in (err.fix or "")

    # Only an agent with the per-request confirmation marker may bypass.
    assert assert_human_production({"actor": "agent", "ai_confirm": True}) is None
    with pytest.raises(ManjuError) as exc:
        assert_human_production({"actor": "system", "ai_confirm": True})
    assert exc.value.code == "E_AI_CONFIRM_REQUIRED"


def test_unconfirmed_agent_cannot_enqueue_or_run_production(client):
    pid, sid = _new_project(client)
    agent = {"X-Manju-Actor": "agent", "X-Manju-Agent-Task": "task-enqueue"}

    attempts = [
        ("post", f"/api/projects/{pid}/assets/generate", {}),
        ("post", f"/api/projects/{pid}/keyframes/generate", {}),
        ("post", f"/api/projects/{pid}/video/generate", {"ep": 1, "segs": [1]}),
        ("post", f"/api/segments/{sid}/video/generate", {}),
        ("post", f"/api/projects/{pid}/continue", {}),
        ("post", f"/api/projects/{pid}/finish", {"ep": 1}),
        ("post", f"/api/projects/{pid}/deliver", {"ep": 1}),
        ("post", f"/api/projects/{pid}/edit/render", {"ep": 1}),
        ("post", f"/api/projects/{pid}/switch", {
            "scope": {"kind": "project"}, "patch": {}, "apply": "rerun", "apply_to": "existing",
        }),
    ]
    for method, url, body in attempts:
        r = getattr(client, method)(url, json=body, headers=agent)
        assert r.status_code == 409, f"{url}: {r.status_code} {r.text[:300]}"
        error = r.json()["error"]
        assert error["code"] == "E_AI_CONFIRM_REQUIRED", url
        assert error["details"]["requires_user_confirmation"] is True, url
        assert error["details"]["agent_task"] == "task-enqueue", url

    # No production jobs/events were created by the rejected calls.
    jobs = client.get(f"/api/projects/{pid}/jobs").json()["data"]
    assert jobs["total"] == 0


def test_unconfirmed_agent_cannot_select_review_or_retry(client):
    pid, sid = _new_project(client)
    agent = {"X-Manju-Actor": "agent"}
    for url, body in [
        ("/api/assets/a_fake/select", {"version_id": "v_fake"}),
        ("/api/keyframes/k_fake/select", {"segment_id": sid}),
        ("/api/clips/c_fake/select", {}),
        ("/api/gates/g_fake/confirm", {"accepted_warnings": ["*"]}),
        ("/api/jobs/j_fake/retry", {}),
        ("/api/workflows/wf_fake/run", {}),
        ("/api/projects/%s/workflows/import-clip" % pid, {"run_id": "r_fake", "segment_id": sid}),
        ("/api/segments/%s" % sid, {"approved": True}),
        ("/api/segments/%s" % sid, {"status": "done"}),
        ("/api/admin/restore", {"name": "nope.zip", "confirm": True}),
    ]:
        method = "patch" if url.startswith("/api/segments/") else "post"
        r = getattr(client, method)(url, json=body, headers=agent)
        assert r.status_code == 409, f"{url}: {r.status_code} {r.text[:300]}"
        assert r.json()["error"]["code"] == "E_AI_CONFIRM_REQUIRED", url

    # Non-production descriptive edits remain available to the assistant.
    r = client.patch(f"/api/segments/{sid}", json={"notes": "AI 建议文本"}, headers=agent)
    assert r.status_code == 200, r.text[:500]

    # Cancelling / pausing remain allowed for safety, even from an agent.
    r = client.post("/api/queue/pause", json={}, headers=agent)
    assert r.status_code == 200, r.text[:500]


def test_agent_header_and_query_authorization_and_audit(client, manju_env):
    st, _token = manju_env
    pid, sid = _new_project(client)
    agent = {"X-Manju-Actor": "agent", "X-Manju-Agent-Task": "task-ai-confirm"}

    # Explicit header authorization.
    r = client.patch(
        f"/api/segments/{sid}", json={"approved": True},
        headers={**agent, "X-Manju-AI-Confirmed": "1"},
    )
    assert r.status_code == 200, r.text[:500]

    # Explicit query authorization.
    r = client.patch(
        f"/api/segments/{sid}", json={"status": "done"},
        params={"ai_confirm": "1"}, headers=agent,
    )
    assert r.status_code == 200, r.text[:500]

    # Every bypass is audited in the events table.
    conn = connect(st.db_path)
    try:
        rows = conn.execute(
            "SELECT actor, payload_json FROM events WHERE type='ai_confirm.used' ORDER BY id"
        ).fetchall()
    finally:
        conn.close()
    assert len(rows) >= 2
    payloads = [json.loads(row["payload_json"]) for row in rows]
    assert all(row["actor"] == "agent" for row in rows)
    assert any(p.get("agent_task") == "task-ai-confirm" for p in payloads)
    assert all(p.get("requires_user_confirmation") is True for p in payloads)
    assert any(p.get("path") == f"/api/segments/{sid}" for p in payloads)


def test_owner_production_and_approval_still_allowed(client):
    pid, sid = _new_project(client)
    # The owner UI can still approve/review.
    r = client.patch(f"/api/segments/{sid}", json={"approved": True, "status": "done"})
    assert r.status_code == 200, r.text[:500]
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[0]["approved"] is True

    # The owner UI can still reach the finish endpoint, and the request gets
    # past the AI-confirm gate (it may legitimately fail for missing videos).
    r = client.post(f"/api/projects/{pid}/finish", json={"ep": 1})
    assert r.json().get("error", {}).get("code") != "E_AI_CONFIRM_REQUIRED"
