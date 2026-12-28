"""Platform-UI deletion must cover every generated artifact.

Owner requests (the 8780 UI) may delete assets/keyframes/clips/finish/prompt
versions; an agent actor needs the user's explicit AI-confirmation marker
(``ai_confirm``) and gets a soft ``409 E_AI_CONFIRM_REQUIRED`` otherwise.
"""
from __future__ import annotations

import json
from pathlib import Path

from app.core import workflow_import as wf
from app.core.ids import new_id, now_iso
from app.db.conn import connect


def _new_project(client) -> tuple[str, dict]:
    r = client.post("/api/projects", json={"title": "删除功能验收", "episodes": 1, "segments_per_episode": 1})
    assert r.status_code == 201, r.text[:500]
    pid = r.json()["data"]["project"]["id"]
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    return pid, seg


def _write(path: Path, data: bytes = b"generated") -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return str(path)


def _seed(client, st, *, with_finish: bool = True) -> dict:
    pid, seg = _new_project(client)
    sid = seg["id"]
    root = Path(st.projects_dir) / pid
    root.mkdir(parents=True, exist_ok=True)
    now = now_iso()
    asset_id = new_id("a")
    av_id = new_id("av")
    asset_path = _write(root / "01_assets" / "hero_v1.png")
    k1, k2 = new_id("k"), new_id("k")
    k1_path = _write(root / "02_keyframes" / "k1.png")
    k2_path = _write(root / "02_keyframes" / "k2.png")
    c1, c2 = new_id("c"), new_id("c")
    c1_path = _write(root / "04_clips" / "seg_v1.mp4")
    c2_path = _write(root / "04_clips" / "seg_v2.mp4")
    pv1, pv2 = new_id("pv"), new_id("pv")
    delivery_id = new_id("dlv")
    run_dir = root / "05_finish" / "ep01" / "20260101-000000"
    finish_path = _write(run_dir / "成片_1x.mp4")
    srt_path = _write(run_dir / "subtitles.srt", b"1\n00:00:00,000 --> 00:00:01,000\nhello\n")
    report_path = _write(run_dir / "delivery.json", b"{}")
    manifest_path = root / "05_finish" / "deliver-manifest.json"
    files = [{"tier": "1x", "path": finish_path, "rel_path": "05_finish/ep01/20260101-000000/成片_1x.mp4"}]
    report = {
        "delivery_id": delivery_id, "project_id": pid, "ep": 1, "created_at": now,
        "files": files, "subtitles": {"cues": 1, "srt_path": srt_path, "burned": True},
    }
    if with_finish:
        manifest_path.write_text(json.dumps({"delivery_id": delivery_id}, ensure_ascii=False), encoding="utf-8")

    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "INSERT INTO assets(id,project_id,kind,name,role,locked,meta_json,selected_version_id,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (asset_id, pid, "char", "主角", "portrait", 0, "{}", av_id, now, now),
            )
            conn.execute(
                "INSERT INTO asset_versions(id,asset_id,version,role,ward,lang,params_json,image_path,status,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (av_id, asset_id, 1, "portrait", "", "", "{}", asset_path, "selected", now),
            )
            for kid, path, version, status in ((k1, k1_path, 1, "selected"), (k2, k2_path, 2, "candidate")):
                conn.execute(
                    "INSERT INTO keyframes(id,project_id,role,idx,version,ward,params_json,source_refs_json,image_path,status,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (kid, pid, "first", 0, version, "", "{}", "[]", path, status, now),
                )
                conn.execute(
                    "INSERT INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                    (kid, sid, 0, "first"),
                )
            for cid, path, version, status in ((c1, c1_path, 1, "selected"), (c2, c2_path, 2, "candidate")):
                conn.execute(
                    "INSERT INTO clips(id,project_id,segment_id,kind,version,video_path,status,qc_json,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?)",
                    (cid, pid, sid, "single", version, path, status, "{}", now),
                )
            conn.execute(
                "INSERT INTO prompt_versions(id,segment_id,version,format,dialect,prompt_text,prompt_hash,created_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (pv1, sid, 1, "ref2va", "zh", "old prompt", "hash1", now),
            )
            conn.execute(
                "INSERT INTO prompt_versions(id,segment_id,version,format,dialect,prompt_text,prompt_hash,created_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (pv2, sid, 2, "ref2va", "zh", "new prompt", "hash2", now),
            )
            conn.execute(
                "UPDATE segments SET selected_keyframe_id=?, selected_clip_id=?, selected_prompt_version=2, "
                "status='video_ready', stale_json='[]' WHERE id=?",
                (k1, c1, sid),
            )
            if with_finish:
                conn.execute(
                    "INSERT INTO deliveries(id,project_id,episode_id,files_json,checklist_json,created_at) "
                    "VALUES (?,?,?,?,?,?)",
                    (delivery_id, pid, None, json.dumps(files, ensure_ascii=False),
                     json.dumps(report, ensure_ascii=False), now),
                )
            for kind, role, path in (
                ("asset", "portrait", asset_path), ("keyframe", "first", k1_path),
                ("keyframe", "first", k2_path), ("clip", "video", c1_path), ("clip", "video", c2_path),
                ("finish", "1x", finish_path), ("finish", "subtitles", srt_path),
                ("delivery", "report", report_path), ("delivery", "manifest", str(manifest_path)),
            ):
                conn.execute(
                    "INSERT INTO artifacts(id,project_id,kind,role,path,created_at) VALUES (?,?,?,?,?,?)",
                    (new_id("art"), pid, kind, role, path, now),
                )
    finally:
        conn.close()
    return {
        "pid": pid, "sid": sid, "asset": asset_id, "av": av_id, "k1": k1, "k2": k2,
        "c1": c1, "c2": c2, "pv1": pv1, "pv2": pv2, "delivery": delivery_id,
        "paths": [asset_path, k1_path, k2_path, c1_path, c2_path, finish_path, srt_path,
                  report_path, str(manifest_path)],
        "run_dir": str(run_dir), "manifest": str(manifest_path),
    }


def _count(st, table: str, where: str, args: tuple) -> int:
    conn = connect(st.db_path)
    try:
        return int(conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {where}", args).fetchone()[0])
    finally:
        conn.close()


def test_owner_deletes_clip_and_keyframe_with_fallback_and_files(client, manju_env):
    st, _token = manju_env
    x = _seed(client, st)
    pid, sid = x["pid"], x["sid"]

    r = client.delete(f"/api/clips/{x['c1']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert r.json()["data"]["replacement"] == x["c2"]
    assert not Path(x["paths"][3]).exists()
    assert _count(st, "clips", "id=?", (x["c1"],)) == 0
    assert _count(st, "artifacts", "path=?", (x["paths"][3],)) == 0
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[0]["selected"]["clip_id"] == x["c2"]

    r = client.delete(f"/api/keyframes/{x['k1']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["paths"][1]).exists()
    assert _count(st, "keyframes", "id=?", (x["k1"],)) == 0
    assert _count(st, "keyframe_links", "keyframe_id=?", (x["k1"],)) == 0
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[0]["selected"]["keyframe_id"] == x["k2"]


def test_owner_deletes_asset_prompt_and_finish(client, manju_env):
    st, _token = manju_env
    x = _seed(client, st)
    pid, sid = x["pid"], x["sid"]

    r = client.delete(f"/api/assets/{x['asset']}/versions/{x['av']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["paths"][0]).exists()
    assert _count(st, "asset_versions", "id=?", (x["av"],)) == 0
    assets = client.get(f"/api/projects/{pid}/assets").json()["data"]["items"]
    assert assets[0]["selected_version_id"] is None

    r = client.delete(f"/api/segments/{sid}/prompts/{x['pv2']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert _count(st, "prompt_versions", "id=?", (x["pv2"],)) == 0
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[0]["selected"]["prompt_version"] == 1

    r = client.delete(f"/api/projects/{pid}/deliveries/{x['delivery']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["run_dir"]).exists()
    assert not Path(x["manifest"]).exists()
    assert _count(st, "deliveries", "id=?", (x["delivery"],)) == 0
    for idx in (5, 6, 7, 8):
        assert _count(st, "artifacts", "path=?", (x["paths"][idx],)) == 0

    r = client.delete(f"/api/assets/{x['asset']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert _count(st, "assets", "id=?", (x["asset"],)) == 0


def test_owner_deletes_workflow_run_and_outputs(client, manju_env):
    st, _token = manju_env
    wid, rid = new_id("wf"), new_id("wfr")
    out_dir = Path(st.exports_dir) / wf.RUNS_DIR_NAME / wid / rid
    _write(out_dir / "out.png")
    runs_path = Path(st.data_dir) / wf.RUNS_FILE
    runs_path.write_text(json.dumps({
        "schema_version": wf.SCHEMA_VERSION,
        "items": {
            rid: {"run_id": rid, "workflow_id": wid, "status": "succeeded", "output_dir": str(out_dir)},
        },
    }), encoding="utf-8")
    r = client.delete(f"/api/workflows/{wid}/runs/{rid}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert not out_dir.exists()
    remaining = json.loads(runs_path.read_text(encoding="utf-8"))["items"]
    assert rid not in remaining


def test_delete_requires_confirm_and_owner_actor(client, manju_env):
    st, _token = manju_env
    x = _seed(client, st, with_finish=False)
    pid = x["pid"]
    # Owner without confirm: refused, nothing removed.
    r = client.delete(f"/api/assets/{x['asset']}")
    assert r.status_code == 409 and r.json()["error"]["code"] == "E_CONFIRM_REQUIRED"
    assert Path(x["paths"][0]).exists()
    # Agent even with confirm: soft AI-confirm gate (409), nothing removed.
    agent = {"X-Manju-Actor": "agent"}
    for url in (
        f"/api/assets/{x['asset']}?confirm=true",
        f"/api/keyframes/{x['k1']}?confirm=true",
        f"/api/clips/{x['c1']}?confirm=true",
        f"/api/segments/{x['sid']}/prompts/{x['pv2']}?confirm=true",
        "/api/segments/%s?confirm=true" % x["sid"],
        "/api/workflows/wf_fake",
        "/api/assistant/conversations/conv_fake",
    ):
        method = "delete"
        r = getattr(client, method)(url, headers=agent)
        assert r.status_code == 409, url
        assert r.json()["error"]["code"] == "E_AI_CONFIRM_REQUIRED", url
    assert Path(x["paths"][0]).exists()
    assert _count(st, "assets", "id=?", (x["asset"],)) == 1
    # Owner can delete.
    r = client.delete(f"/api/assets/{x['asset']}?confirm=true")
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["paths"][0]).exists()


def test_agent_delete_requires_explicit_ai_confirmation(client, manju_env):
    st, _token = manju_env
    x = _seed(client, st, with_finish=False)
    agent = {"X-Manju-Actor": "agent", "X-Manju-Agent-Task": "task-delete"}

    # Without user authorization the deletion is only softly prompted (409),
    # and nothing is removed.
    r = client.delete(f"/api/assets/{x['asset']}?confirm=true", headers=agent)
    assert r.status_code == 409, r.text[:500]
    assert r.json()["error"]["code"] == "E_AI_CONFIRM_REQUIRED"
    assert Path(x["paths"][0]).exists()
    assert _count(st, "assets", "id=?", (x["asset"],)) == 1

    # Header form of the confirmation (ai_confirm:true from the plugin).
    r = client.delete(
        f"/api/assets/{x['asset']}?confirm=true",
        headers={**agent, "X-Manju-AI-Confirmed": "1"},
    )
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["paths"][0]).exists()
    assert _count(st, "assets", "id=?", (x["asset"],)) == 0

    # Query form of the confirmation also works for delete endpoints.
    r = client.delete(
        f"/api/keyframes/{x['k1']}?confirm=true&ai_confirm=1", headers=agent,
    )
    assert r.status_code == 200, r.text[:500]
    assert not Path(x["paths"][1]).exists()
    assert _count(st, "keyframes", "id=?", (x["k1"],)) == 0
