"""Tests for the one-click "stop all jobs of this project" endpoint."""
from __future__ import annotations

from app.core.ids import new_id, now_iso
from app.db.conn import connect


def _new_project(client, title: str) -> str:
    r = client.post("/api/projects", json={
        "title": title, "template": "T-PROJ-25DC-SUSPENSE", "episodes": 1,
        "segments_per_episode": 0,
    })
    assert r.status_code == 201, r.text[:500]
    return r.json()["data"]["project"]["id"]


def _insert_job(st, pid: str, status: str) -> str:
    jid = new_id("j")
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "insert into jobs(id, project_id, stage, target_type, target_id, status, created_at) "
                "values (?,?,?,?,?,?,?)",
                (jid, pid, "video", "segment", new_id("s"), status, now_iso()),
            )
    finally:
        conn.close()
    return jid


def _status(st, jid: str) -> dict:
    conn = connect(st.db_path)
    try:
        row = conn.execute(
            "select status, cancel_requested_at from jobs where id=?", (jid,)
        ).fetchone()
        return {"status": row["status"], "cancel_requested_at": row["cancel_requested_at"]}
    finally:
        conn.close()


def test_cancel_project_jobs_requires_confirm_and_scopes_to_project(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client, "项目A")
    other = _new_project(client, "项目B")
    queued = _insert_job(st, pid, "queued")
    running = _insert_job(st, pid, "running")
    other_job = _insert_job(st, other, "queued")

    # Without confirm: refused, nothing is cancelled.
    r = client.post(f"/api/projects/{pid}/jobs/cancel", json={})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFIRM_REQUIRED"
    assert _status(st, queued)["status"] == "queued"
    assert _status(st, running)["status"] == "running"
    assert _status(st, other_job)["status"] == "queued"

    # With confirm: queued is cancelled immediately; running gets a cancel request.
    r = client.post(f"/api/projects/{pid}/jobs/cancel", json={"confirm": True})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["cancelled"] == 2 and set(data["job_ids"]) == {queued, running}
    assert data["requested"] == 1 and data["requested_job_ids"] == [running]
    assert data["errors"] == []
    assert _status(st, queued)["status"] == "cancelled"
    assert _status(st, running)["status"] == "running"
    assert _status(st, running)["cancel_requested_at"] is not None

    # Other project's job is untouched.
    assert _status(st, other_job)["status"] == "queued"

    # Simulate the worker honouring the cancel request; then nothing is active
    # in project A and confirmation is no longer needed.
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "update jobs set status='cancelled', finished_at=? where id=?",
                (now_iso(), running),
            )
    finally:
        conn.close()
    r = client.post(f"/api/projects/{pid}/jobs/cancel", json={})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["cancelled"] == 0


def test_worker_startup_marks_orphaned_active_jobs_interrupted(client, manju_env):
    from app.core.jobs import Worker

    st, _token = manju_env
    pid = _new_project(client, "worker 恢复")
    running = _insert_job(st, pid, "running")
    submitting = _insert_job(st, pid, "submitting")
    queued = _insert_job(st, pid, "queued")

    worker = Worker(st, worker_id="test-recovery")
    assert worker.recover_orphaned_jobs() == 2
    assert worker.recover_orphaned_jobs() == 0

    assert _status(st, running)["status"] == "interrupted"
    assert _status(st, submitting)["status"] == "interrupted"
    assert _status(st, queued)["status"] == "queued"

    conn = connect(st.db_path)
    try:
        row = conn.execute(
            "select error_code, finished_at from jobs where id=?", (running,)
        ).fetchone()
        assert row["error_code"] == "E_INTERRUPTED"
        assert row["finished_at"]
        events = conn.execute(
            "select count(*) as n from events where job_id=? and type='job.interrupted'",
            (running,),
        ).fetchone()
        assert events["n"] == 1
    finally:
        conn.close()
