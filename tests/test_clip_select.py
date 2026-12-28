"""Video version rollback: POST /api/clips/{cid}/select.

Covers the real API against an isolated temporary MANJU_HOME:

* rolling back to an older clip flips clip statuses and segments.selected_clip_id;
* the segment stays video_ready/done, loses its old ``approved*`` acceptance;
* an existing delivery adds a ``finish`` stale marker (no delivery → no marker);
* project revision/updated_at and the ``clip.selected`` event are written;
* unknown clip → 404, unbound/mismatched clip → 422, orphan segment → 404.
"""
from __future__ import annotations

import json

from app.core.ids import new_id, now_iso
from app.db.conn import connect


def _new_project(client, *, segs: int = 1, title: str = "版本回滚测试") -> str:
    r = client.post("/api/projects", json={"title": title, "episodes": 1, "segments_per_episode": segs})
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _first_segment(client, pid: str) -> dict:
    r = client.get(f"/api/projects/{pid}/segments")
    assert r.status_code == 200, r.text
    items = r.json()["data"]["items"]
    assert items
    return items[0]


def _insert_clip(conn, *, pid: str, sid: str, version: int, status: str) -> str:
    cid = new_id("c")
    conn.execute(
        "INSERT INTO clips(id, project_id, segment_id, kind, version, video_path, duration_sec, "
        "fps, width, height, status, qc_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (cid, pid, sid, "single", version, f"projects/{pid}/04_clips/seg_v{version}.mp4",
         2.0, 24, 320, 180, status, "{}", now_iso()),
    )
    return cid


def _insert_delivery(conn, pid: str) -> str:
    did = new_id("dlv")
    conn.execute(
        "INSERT INTO deliveries(id, project_id, files_json, checklist_json, created_at) VALUES (?,?,?,?,?)",
        (did, pid, "[]", "{}", now_iso()),
    )
    return did


def test_select_old_clip_rolls_back_status_approval_and_marks_finish_stale(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client)
    seg = _first_segment(client, pid)
    sid = seg["id"]

    conn = connect(st.db_path)
    try:
        with conn:
            old_cid = _insert_clip(conn, pid=pid, sid=sid, version=1, status="candidate")
            new_cid = _insert_clip(conn, pid=pid, sid=sid, version=2, status="selected")
            # v2 is current and approved; keep an unrelated meta field too.
            conn.execute(
                "UPDATE segments SET selected_clip_id=?, status='video_ready', meta_json=? WHERE id=?",
                (new_cid, json.dumps({"approved": True, "approved_at": "2026-01-01T00:00:00+08:00",
                                      "approved_by": "owner", "dialogue": ["你好"]}, ensure_ascii=False), sid),
            )
            _insert_delivery(conn, pid)
        before = conn.execute("SELECT revision FROM projects WHERE id=?", (pid,)).fetchone()["revision"]

        r = client.post(f"/api/clips/{old_cid}/select", json={})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["ok"] is True
        data = body["data"]
        assert data == {
            "clip_id": old_cid, "segment_id": sid, "project_id": pid,
            "version": 1, "status": "selected", "stale_segments": 1,
        }

        # one selected per segment; the old current version becomes candidate
        clips = {c["id"]: c for c in conn.execute("SELECT * FROM clips WHERE segment_id=?", (sid,)).fetchall()}
        assert clips[old_cid]["status"] == "selected"
        assert clips[new_cid]["status"] == "candidate"

        srow = conn.execute("SELECT * FROM segments WHERE id=?", (sid,)).fetchone()
        assert srow["selected_clip_id"] == old_cid
        assert srow["status"] == "video_ready"  # completion state kept
        meta = json.loads(srow["meta_json"])
        assert "approved" not in meta and "approved_at" not in meta and "approved_by" not in meta
        assert meta["dialogue"] == ["你好"]  # unrelated meta preserved
        stale = json.loads(srow["stale_json"])
        assert any(item["stage"] == "finish" for item in stale), stale

        # project revision/updated_at bump
        prow = conn.execute("SELECT revision, updated_at FROM projects WHERE id=?", (pid,)).fetchone()
        assert prow["revision"] == before + 1
        assert prow["updated_at"]

        # event recorded
        ev = conn.execute(
            "SELECT * FROM events WHERE project_id=? AND type='clip.selected' ORDER BY rowid DESC LIMIT 1",
            (pid,),
        ).fetchone()
        assert ev is not None and ev["actor"] == "owner"
        payload = json.loads(ev["payload_json"])
        assert payload["clip_id"] == old_cid and payload["segment_id"] == sid
        assert payload["previous_clip_id"] == new_cid and payload["stale_segments"] == 1
    finally:
        conn.close()

    # list endpoints expose the new selection
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[0]["selected"]["clip_id"] == old_cid
    assert segs[0]["approved"] is False
    items = client.get(f"/api/projects/{pid}/clips").json()["data"]["items"]
    by_id = {c["id"]: c for c in items}
    assert by_id[old_cid]["status"] == "selected" and by_id[new_cid]["status"] == "candidate"


def test_select_clip_without_deliveries_and_done_status_kept(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client)
    seg = _first_segment(client, pid)
    sid = seg["id"]

    conn = connect(st.db_path)
    try:
        with conn:
            v1 = _insert_clip(conn, pid=pid, sid=sid, version=1, status="selected")
            v2 = _insert_clip(conn, pid=pid, sid=sid, version=2, status="candidate")
            conn.execute(
                "UPDATE segments SET selected_clip_id=?, status='done', meta_json=? WHERE id=?",
                (v1, json.dumps({"approved": True, "approved_at": "x", "approved_by": "owner"}), sid),
            )
        # No deliveries yet → rollback succeeds but no finish stale marker is added.
        r = client.post(f"/api/clips/{v2}/select", json={})
        assert r.status_code == 200, r.text
        assert r.json()["data"]["stale_segments"] == 0

        srow = conn.execute("SELECT * FROM segments WHERE id=?", (sid,)).fetchone()
        assert srow["selected_clip_id"] == v2
        assert srow["status"] == "done"  # done completion state kept
        assert json.loads(srow["stale_json"]) == []
        meta = json.loads(srow["meta_json"])
        assert "approved" not in meta
    finally:
        conn.close()


def test_select_clip_404_and_422(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client, segs=1)
    pid2 = _new_project(client, segs=1, title="另一个项目")
    sid = _first_segment(client, pid)["id"]

    conn = connect(st.db_path)
    try:
        with conn:
            cid = _insert_clip(conn, pid=pid, sid=sid, version=1, status="selected")
            conn.execute("UPDATE segments SET selected_clip_id=? WHERE id=?", (cid, sid))
            # Clip row owned by project B but attached to project A's segment.
            bad_project = _insert_clip(conn, pid=pid2, sid=sid, version=1, status="candidate")
            # Clip without a segment reference.
            null_seg = new_id("c")
            conn.execute(
                "INSERT INTO clips(id, project_id, segment_id, kind, version, status, qc_json, created_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (null_seg, pid, None, "single", 1, "candidate", "{}", now_iso()),
            )
        # Orphan segment reference (legacy DB with FKs off).
        orphan = new_id("c")
        conn.execute("PRAGMA foreign_keys=OFF")
        conn.execute(
            "INSERT INTO clips(id, project_id, segment_id, kind, version, status, qc_json, created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (orphan, pid, "s_ghost", "single", 1, "candidate", "{}", now_iso()),
        )
        conn.execute("PRAGMA foreign_keys=ON")

        # Unknown clip → 404
        r = client.post("/api/clips/c_does_not_exist/select", json={})
        assert r.status_code == 404, r.text
        assert r.json()["error"]["code"] == "E_NOT_FOUND"

        # Clip unbound to a segment → 422
        r = client.post(f"/api/clips/{null_seg}/select", json={})
        assert r.status_code == 422, r.text
        assert r.json()["error"]["code"] == "E_VALIDATION"

        # The segment exists but the clip belongs to another project → 422
        r = client.post(f"/api/clips/{bad_project}/select", json={})
        assert r.status_code == 422, r.text
        assert r.json()["error"]["code"] == "E_VALIDATION"

        # Request names a different segment than the clip's → 422
        r = client.post(f"/api/clips/{cid}/select", json={"segment_id": "s_other"})
        assert r.status_code == 422, r.text
        assert r.json()["error"]["code"] == "E_VALIDATION"

        # Clip points at a segment row that no longer exists → 404
        r = client.post(f"/api/clips/{orphan}/select", json={})
        assert r.status_code == 404, r.text
        assert r.json()["error"]["code"] == "E_NOT_FOUND"

        # Nothing was mutated by the rejected requests.
        srow = conn.execute("SELECT selected_clip_id FROM segments WHERE id=?", (sid,)).fetchone()
        assert srow["selected_clip_id"] == cid
        assert conn.execute("SELECT status FROM clips WHERE id=?", (cid,)).fetchone()["status"] == "selected"
    finally:
        conn.close()
