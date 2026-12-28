"""Video continuity「接上一段尾帧」: API, planning, execution, stale and assistant context.

The feature lets segment N optionally use the last frame of segment N-1's selected
video as its first frame (i2va/fl2va) or highest-priority reference <Picture 1>
(ref2va).  Resolution happens at execution time so a batch run can feed seg002
from the video seg001 produced moments earlier in the same run.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
MEDIA = ROOT / "tests" / "fixtures" / "media"
SAMPLE_PNG = MEDIA / "sample_320x180.png"
SAMPLE_MP4 = MEDIA / "sample_1s_320x180.mp4"


# ------------------------------------------------------------------ helpers
def _new_project(client, *, segs: int = 2, title: str = "接上段尾帧测试") -> str:
    r = client.post("/api/projects", json={
        "title": title, "template": "T-PROJ-REAL-A-DRAMA",
        "episodes": 1, "segments_per_episode": segs,
    })
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _segments(client, pid: str) -> list[dict]:
    r = client.get(f"/api/projects/{pid}/segments")
    assert r.status_code == 200, r.text
    return r.json()["data"]["items"]


def _compile_prompts(client, pid: str, segs: list[int]) -> None:
    r = client.post(f"/api/projects/{pid}/prompts/compile", json={"ep": 1, "segs": segs})
    assert r.status_code == 200, r.text
    for it in r.json()["data"]["items"]:
        assert it["prompt_text"]


def _add_selected_asset(client, st, pid: str, *, name: str = "林晚", kind: str = "char",
                        role: str = "portrait") -> str:
    r = client.post(f"/api/projects/{pid}/assets", json={
        "kind": kind, "name": name, "role": role,
        "visual": "26岁，齐肩发别在耳后，杏眼，米白西装外套。" if kind == "char"
        else "会议室，冷调自然光，长桌与百叶窗。",
    })
    assert r.status_code == 201, r.text
    aid = r.json()["data"]["id"]
    root = Path(st.projects_dir) / pid
    img_dir = root / "01_assets" / kind
    img_dir.mkdir(parents=True, exist_ok=True)
    img = img_dir / f"{name}_v1.png"
    shutil.copy2(SAMPLE_PNG, img)
    sha = hashlib.sha256(img.read_bytes()).hexdigest()
    vid = f"av_test_{aid[-6:]}"
    conn = sqlite3.connect(st.db_path)
    try:
        conn.execute(
            "INSERT INTO asset_versions(id,asset_id,version,recipe_id,engine,combo_hash,role,ward,lang,"
            "params_json,prompt_text,image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (vid, aid, 1, "test", "h3img_t2i", "c1", "portrait", "", "", "{}", "", str(img),
             sha, "selected", 1, "2026-12-26T00:00:00+08:00"),
        )
        conn.execute("UPDATE assets SET selected_version_id=? WHERE id=?", (vid, aid))
        conn.commit()
    finally:
        conn.close()
    return aid


def _add_selected_keyframe(st, pid: str, sid: str, *, name: str = "seg_kf") -> Path:
    root = Path(st.projects_dir) / pid
    dest = root / "02_keyframes" / f"{name}.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SAMPLE_PNG, dest)
    sha = hashlib.sha256(dest.read_bytes()).hexdigest()
    kid = f"k_test_{sid[-8:]}"
    conn = sqlite3.connect(st.db_path)
    try:
        conn.execute(
            "INSERT INTO keyframes(id,project_id,segment_id,role,idx,version,engine,params_json,prompt_text,"
            "image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (kid, pid, sid, "first", 0, 1, "qwen_edit", "{}", "测试首帧", str(dest), sha,
             "selected", 1, "2026-12-26T00:00:00+08:00"),
        )
        conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kid, sid))
        conn.commit()
    finally:
        conn.close()
    return dest


def _add_selected_clip(st, pid: str, sid: str, *, version: int = 1) -> tuple[str, Path]:
    root = Path(st.projects_dir) / pid
    dest = root / "04_clips" / f"seg_v{version}.mp4"
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SAMPLE_MP4, dest)
    sha = hashlib.sha256(dest.read_bytes()).hexdigest()
    cid = f"c_test_{sid[-6:]}_v{version}"
    conn = sqlite3.connect(st.db_path)
    try:
        conn.execute(
            "INSERT INTO clips(id,project_id,segment_id,kind,version,video_path,duration_sec,fps,width,height,"
            "status,qc_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (cid, pid, sid, "single", version, str(dest), 1.0, 24, 320, 180, "selected", "{}", sha,
             "2026-12-26T00:00:00+08:00"),
        )
        conn.execute("UPDATE segments SET selected_clip_id=?, status='video_ready' WHERE id=?", (cid, sid))
        conn.commit()
    finally:
        conn.close()
    return cid, dest


def _fake_extract(monkeypatch, calls: list[dict] | None = None):
    """Replace ffmpeg extraction with a deterministic PNG copy."""
    from app.core import continuity

    calls = calls if calls is not None else []

    def _extract(settings, video_path, dest_path):
        src = Path(video_path)
        dest = Path(dest_path)
        assert src.is_file(), f"previous video missing: {src}"
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(SAMPLE_PNG, dest)
        sha = hashlib.sha256(dest.read_bytes()).hexdigest()
        rec = {"video_path": str(src), "dest": str(dest), "sha": sha}
        calls.append(rec)
        return {"frame_path": str(dest), "frame_sha256": sha,
                "source_video_path": str(src), "warning": None}

    monkeypatch.setattr(continuity, "extract_last_frame", _extract)
    return calls


def _put_continuity(client, sid: str, *, enabled: bool, target: str | None = None):
    body: dict = {"enabled": enabled}
    if target is not None:
        body["target"] = target
    return client.put(f"/api/segments/{sid}/video-continuity", json=body)


def _plan_video(client, pid: str, segs: list[int], **extra):
    body = {"ep": 1, "segs": segs, **extra}
    return client.post(f"/api/projects/{pid}/video/generate", json=body)


def _cancel_queued(client, *jids: str) -> None:
    for jid in jids:
        r = client.post(f"/api/jobs/{jid}/cancel")
        assert r.status_code == 200, r.text


# ------------------------------------------------------------------ API / settings
def test_continuity_api_validation_save_batch_and_refs(client, reg, manju_env):
    st, _token = manju_env
    pid = _new_project(client, segs=3)
    segs = _segments(client, pid)
    s1, s2, s3 = (s["id"] for s in segs)
    _compile_prompts(client, pid, [1, 2, 3])
    _add_selected_asset(client, st, pid)

    # Default: disabled and no previous segment.
    assert segs[0]["video_continuity"]["enabled"] is False
    assert segs[1]["video_continuity"]["prev_segment_code"] == "seg001"

    # 1) The first segment has no previous video to continue from.
    r = _put_continuity(client, s1, enabled=True, target="reference")
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION" and "第一段" in err["message"]

    # 2) ref2va has no first frame → target must be reference (or off).
    r = _put_continuity(client, s2, enabled=True, target="first_frame")
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION" and "ref2va" in err["message"]
    assert "最优先参考图" in (err.get("fix") or "")

    # 3) Valid setting: reference target, previous not generated yet → saved with warning.
    r = _put_continuity(client, s2, enabled=True, target="reference")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["changed"] is True and data["saved"] == {"enabled": True, "target": "reference"}
    cont = data["continuity"]
    assert cont["enabled"] is True and cont["target"] == "reference"
    assert cont["compatible"] is True and cont["prev_segment_code"] == "seg001"
    assert cont["prev_ready"] is False
    assert any("seg001" in w and "还没有选中的视频" in w for w in cont["warnings"])
    # Synthetic <Picture 1> placeholder replaces the first effective ref for the prompt editor.
    assert data["placeholders"][0]["synthetic"] is True
    assert data["placeholders"][0]["placeholder"] == "<Picture 1>"
    assert data["placeholders"][0]["source_segment"] == "seg001"

    # Persisted in the segment list and ref-options endpoint.
    by_id = {s["id"]: s for s in _segments(client, pid)}
    assert by_id[s2]["video_continuity"]["enabled"] is True
    assert by_id[s2]["video_continuity"]["target"] == "reference"
    assert by_id[s1]["video_continuity"]["enabled"] is False
    refs = client.get(f"/api/segments/{s2}/video-refs").json()["data"]
    assert refs["continuity"]["enabled"] is True and refs["continuity"]["prev_segment_code"] == "seg001"
    assert refs["placeholders"][0]["synthetic"] is True
    assert "上一段 seg001 尾帧" in refs["placeholders"][0]["name"]

    # 4) Re-saving the same value is a no-op (no spurious stale/event churn).
    same = _put_continuity(client, s2, enabled=True, target="reference").json()["data"]
    assert same["changed"] is False

    # 5) Batch: target=auto resolves per segment mode; first segment is skipped.
    r = client.post(f"/api/projects/{pid}/video-continuity/batch", json={
        "segment_ids": [s1, s2, s3], "enabled": True, "target": "auto",
    })
    assert r.status_code == 200, r.text
    batch = r.json()["data"]
    assert batch["total"] == 3
    updated = {x["segment_id"]: x for x in batch["updated"]}
    assert updated[s2]["target"] == "reference" and updated[s2]["changed"] is False
    assert updated[s3]["target"] == "reference" and updated[s3]["changed"] is True
    assert [x["segment_id"] for x in batch["skipped"]] == [s1]
    assert "第一段" in batch["skipped"][0]["reason"]

    # Batch with an explicit incompatible target skips rather than writing bad state.
    r = client.post(f"/api/projects/{pid}/video-continuity/batch", json={
        "segment_ids": [s2], "enabled": True, "target": "first_frame",
    })
    assert r.status_code == 200, r.text
    assert r.json()["data"]["updated"] == []
    assert "ref2va" in r.json()["data"]["skipped"][0]["reason"]

    # Batch off clears all three; unknown segment ids are skipped, not fatal.
    r = client.post(f"/api/projects/{pid}/video-continuity/batch", json={
        "segment_ids": [s1, s2, s3, "s_missing"], "enabled": False,
    })
    assert r.status_code == 200, r.text
    batch = r.json()["data"]
    assert {x["segment_id"] for x in batch["updated"]} == {s1, s2, s3}
    assert all(x["enabled"] is False for x in batch["updated"])
    assert any(x["segment_id"] == "s_missing" for x in batch["skipped"])
    assert all(not s["video_continuity"]["enabled"] for s in _segments(client, pid))

    # Missing segment_ids is a validation error.
    r = client.post(f"/api/projects/{pid}/video-continuity/batch", json={"enabled": True})
    assert r.status_code == 422, r.text


def test_plan_requires_prev_or_same_batch_and_reflects_continuity(client, reg, manju_env):
    st, _token = manju_env
    pid = _new_project(client, segs=2)
    s1, s2 = (s["id"] for s in _segments(client, pid))
    _compile_prompts(client, pid, [1, 2])
    _add_selected_asset(client, st, pid)
    r = _put_continuity(client, s2, enabled=True, target="reference")
    assert r.status_code == 200, r.text

    # Alone: seg002 has no previous video yet → clear 422 before enqueueing.
    r = _plan_video(client, pid, [2])
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION" and "上一段 seg001" in err["message"]
    assert "同一批" in (err.get("fix") or "")

    # Both in one batch: allowed, with a warning that seg001 runs first.
    r = _plan_video(client, pid, [1, 2])
    assert r.status_code == 201, r.text
    data = r.json()["data"]
    assert len(data["job_ids"]) == 2 and data["run_id"]
    j1 = client.get(f"/api/jobs/{data['job_ids'][0]}").json()["data"]
    j2 = client.get(f"/api/jobs/{data['job_ids'][1]}").json()["data"]
    assert j1["params"]["segment_id"] == s1 and j1["params"]["video_continuity"]["enabled"] is False
    p2 = j2["params"]
    assert p2["segment_id"] == s2
    cont = p2["video_continuity"]
    assert cont["enabled"] is True and cont["target"] == "reference"
    assert cont["prev_segment_code"] == "seg001" and cont["prev_ready"] is False
    assert any("本批次先生成" in w for w in cont["warnings"])
    _cancel_queued(client, *data["job_ids"])

    # Once the previous segment has a selected video, seg002 can be planned alone.
    cid1, _ = _add_selected_clip(st, pid, s1)
    r = _plan_video(client, pid, [2])
    assert r.status_code == 201, r.text
    data = r.json()["data"]
    assert len(data["job_ids"]) == 1
    j2 = client.get(f"/api/jobs/{data['job_ids'][0]}").json()["data"]
    cont = j2["params"]["video_continuity"]
    assert cont["prev_ready"] is True and cont["prev_clip_id"] == cid1
    assert not any("本批次先生成" in w for w in cont["warnings"])
    _cancel_queued(client, data["job_ids"][0])

    # A per-request mode override that conflicts with the stored target is rejected.
    r = _plan_video(client, pid, [2], mode="i2va")
    assert r.status_code == 422, r.text
    # (i2va also needs a keyframe; either error is a valid pre-flight rejection.)
    assert "关键帧" in r.text or "不兼容" in r.text


def test_same_batch_check_is_scoped_to_the_same_episode(client, reg, manju_env):
    """seg001 in episode 1 must not satisfy episode 2's continuity dependency."""
    st, _token = manju_env
    r = client.post("/api/projects", json={
        "title": "跨集接尾帧", "template": "T-PROJ-REAL-A-DRAMA",
        "episodes": 2, "segments_per_episode": 2,
    })
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    segs = _segments(client, pid)
    assert [(s["ep"], s["idx"]) for s in segs] == [(1, 1), (1, 2), (2, 1), (2, 2)]
    ep2s1, ep2s2 = segs[2]["id"], segs[3]["id"]
    one = client.post(f"/api/projects/{pid}/prompts/compile", json={"ep": 1, "segs": [1]})
    assert one.status_code == 200, one.text
    two = client.post(f"/api/projects/{pid}/prompts/compile", json={"ep": 2, "segs": [1, 2]})
    assert two.status_code == 200, two.text
    _add_selected_asset(client, st, pid)
    assert _put_continuity(client, ep2s2, enabled=True, target="reference").status_code == 200

    # ep1 seg001 + ep2 seg002 is NOT a valid batch: ep2 seg001 is still missing.
    r = client.post(f"/api/projects/{pid}/video/generate", json={
        "segs": [{"ep": 1, "seg": 1}, {"ep": 2, "seg": 2}],
    })
    assert r.status_code == 422, r.text
    assert "上一段 seg001" in r.json()["error"]["message"]
    assert "同一批" in (r.json()["error"].get("fix") or "")

    # ep2 seg001 + ep2 seg002 together is valid, and the warning names the right source.
    r = client.post(f"/api/projects/{pid}/video/generate", json={
        "segs": [{"ep": 2, "seg": 1}, {"ep": 2, "seg": 2}],
    })
    assert r.status_code == 201, r.text
    data = r.json()["data"]
    assert len(data["job_ids"]) == 2
    j2 = client.get(f"/api/jobs/{data['job_ids'][1]}").json()["data"]
    cont = j2["params"]["video_continuity"]
    assert cont["prev_segment_code"] == "seg001" and cont["prev_segment_ep"] == 2
    assert cont["prev_segment_idx"] == 1
    assert any("本批次先生成" in w for w in cont["warnings"])
    _cancel_queued(client, *data["job_ids"])


# ------------------------------------------------------------------ execution
def test_apply_execution_replaces_ref_first_frame_and_fl2va_last_frame(client, reg, manju_env, monkeypatch):
    from app.core import stages

    st, _token = manju_env
    pid = _new_project(client, segs=2)
    s1, s2 = (s["id"] for s in _segments(client, pid))
    _compile_prompts(client, pid, [1, 2])
    _add_selected_asset(client, st, pid)
    cid1, prev_path = _add_selected_clip(st, pid, s1)
    calls = _fake_extract(monkeypatch)

    # Capture what execution would upload; avoid any real ComfyUI call.
    uploads: list[list[str]] = []

    def _fake_upload(client, paths, subfolder="manju"):
        paths = [str(p) for p in paths if p]
        uploads.append(paths)
        return {p: f"up_{len(uploads)}_{i}_{Path(p).name}" for i, p in enumerate(paths)}

    monkeypatch.setattr(stages, "_upload_local", _fake_upload)

    try:
        # --- ref2va: previous last frame becomes <Picture 1> and stays first in refs.
        r = _put_continuity(client, s2, enabled=True, target="reference")
        assert r.status_code == 200, r.text
        specs, _plan = stages.plan_video_jobs(reg, st, pid, {"ep": 1, "segs": [2]})
        params = specs[0]["params"]
        orig_refs = list(params["refs"])
        assert orig_refs, "test requires at least one ref2va reference"
        graph, meta, info = stages._build_video_graph(params, None, settings=st)
        assert graph and meta["continuity"]["applied"] is True
        cont = info["continuity"]
        frame_path = Path(cont["frame_path"])
        assert frame_path.is_file() and frame_path.parent.name == "_continuity"
        assert cont["prev_clip_id"] == cid1 and cont["target"] == "reference"
        assert cont["effective_refs_local"][0] == str(frame_path)
        assert cont["effective_refs_local"][1:] == orig_refs[1:]
        assert cont["effective_first_frame_local"] is None
        assert calls[-1]["video_path"] == str(prev_path)
        # The synthetic frame is uploaded and replaces refs[0] in the graph inputs.
        up_names = uploads[-1]
        assert up_names[0] == str(frame_path)
        assert info["refs"][0].endswith(frame_path.name)
        assert cont["uploaded_refs"][0] == info["refs"][0]

        # --- i2va: previous last frame becomes first_frame; no last_frame.
        _add_selected_keyframe(st, pid, s2, name="seg002_kf")
        r = client.patch(f"/api/segments/{s2}", json={"mode": "i2va"})
        assert r.status_code == 200, r.text
        r = _put_continuity(client, s2, enabled=True, target="first_frame")
        assert r.status_code == 200, r.text
        refs_opts = client.get(f"/api/segments/{s2}/video-refs").json()["data"]
        assert refs_opts["mode"] == "i2va"
        assert [p["placeholder"] for p in refs_opts["placeholders"]] == ["<Picture 1>"]
        assert refs_opts["placeholders"][0]["synthetic"] is True
        specs, _plan = stages.plan_video_jobs(reg, st, pid, {"ep": 1, "segs": [2]})
        graph, meta, info = stages._build_video_graph(specs[0]["params"], None, settings=st)
        cont = info["continuity"]
        frame_path = Path(cont["frame_path"])
        assert frame_path.is_file() and meta["continuity"]["target"] == "first_frame"
        assert cont["effective_first_frame_local"] == str(frame_path)
        assert cont["effective_last_frame_local"] is None
        assert info["refs"] == []
        assert uploads[-1] == [str(frame_path)]
        assert info["first_frame"].endswith(frame_path.name)

        # --- fl2va: prev last frame → first frame; this segment's keyframe remains last frame.
        r = client.patch(f"/api/segments/{s2}", json={"mode": "fl2va"})
        assert r.status_code == 200, r.text
        refs_opts = client.get(f"/api/segments/{s2}/video-refs").json()["data"]
        assert [p["placeholder"] for p in refs_opts["placeholders"]] == ["<Picture 1>", "<Picture 2>"]
        assert refs_opts["placeholders"][0]["synthetic"] is True
        assert refs_opts["placeholders"][1]["is_last"] is True
        specs, _plan = stages.plan_video_jobs(reg, st, pid, {"ep": 1, "segs": [2]})
        kf_path = specs[0]["params"]["first_frame"]
        assert kf_path and Path(kf_path).is_file()
        graph, meta, info = stages._build_video_graph(specs[0]["params"], None, settings=st)
        cont = info["continuity"]
        frame_path = Path(cont["frame_path"])
        assert cont["target"] == "first_frame" and cont["mode"] == "fl2va"
        assert cont["effective_first_frame_local"] == str(frame_path)
        assert cont["effective_last_frame_local"] == kf_path
        assert cont["kept_last_frame"] == kf_path
        assert uploads[-1] == [str(frame_path), kf_path]
        assert info["first_frame"].endswith(frame_path.name)
        assert info["last_frame"].endswith(Path(kf_path).name)
        assert len(calls) == 3
    finally:
        pass


def test_compile_prompt_aligns_with_continuity(client, reg, manju_env):
    """Compiled <Picture N> text must describe the previous last frame, not the replaced asset."""
    st, _token = manju_env
    pid = _new_project(client, segs=2)
    s1, s2 = (s["id"] for s in _segments(client, pid))
    _compile_prompts(client, pid, [1, 2])
    _add_selected_asset(client, st, pid, name="会议室", kind="env", role="landscape")
    _add_selected_asset(client, st, pid, name="林晚", kind="char")
    assert _put_continuity(client, s2, enabled=True, target="reference").status_code == 200

    def _compile_forced(seg: int = 2) -> dict:
        r = client.post(f"/api/projects/{pid}/prompts/compile",
                        json={"ep": 1, "segs": [seg], "force": True})
        assert r.status_code == 200, r.text
        return r.json()["data"]["items"][0]

    # ref2va: env was auto Picture 1; with continuity, prev last frame is Picture 1
    # and the character shifts into Picture 2 (the replaced env is not described as Picture 1).
    item = _compile_forced()
    text = item["prompt_text"]
    assert item["format"] == "ref2va" and item["dialect"] == "zh"
    assert "<Picture 1> 是上一段 seg001 视频的最后一帧" in text
    assert "<Picture 1> 是环境参考" not in text
    assert "<Subject 1> 是 <Picture 1> 中的会议室" not in text
    assert "<Picture 2> 是角色多视图参考" in text
    assert "<Subject 2> 是 <Picture 2> 中的林晚" in text
    assert item["lint"]["ok"] is True

    # English action prompt uses the English continuity wording.
    r = client.patch(f"/api/segments/{s2}", json={"motion": "action"})
    assert r.status_code == 200, r.text
    item = _compile_forced()
    text_en = item["prompt_text"]
    assert item["dialect"] == "en"
    assert "the previous segment's last frame (extracted automatically at generation time)" in text_en
    assert "<Picture 1> is the highest-priority reference" in text_en
    assert "<Subject 2> is 林晚 shown in <Picture 2>" in text_en
    r = client.patch(f"/api/segments/{s2}", json={"motion": "dialogue"})
    assert r.status_code == 200, r.text

    # i2va: Picture 1 is the previous last frame; keyframe is no longer Picture 1.
    _add_selected_keyframe(st, pid, s2, name="seg002_kf")
    r = client.patch(f"/api/segments/{s2}", json={"mode": "i2va"})
    assert r.status_code == 200, r.text
    assert _put_continuity(client, s2, enabled=True, target="first_frame").status_code == 200
    item = _compile_forced()
    assert item["format"] == "i2va"
    assert "<Picture 1> 是上一段 seg001 视频的最后一帧" in item["prompt_text"]
    assert "<Picture 1> 是起始画面/首帧参考" not in item["prompt_text"]

    # fl2va: Picture 1 = previous last frame, Picture 2 = this segment's keyframe.
    r = client.patch(f"/api/segments/{s2}", json={"mode": "fl2va"})
    assert r.status_code == 200, r.text
    item = _compile_forced()
    assert item["format"] == "fl2va"
    text = item["prompt_text"]
    assert "<Picture 1> 是上一段 seg001 视频的最后一帧" in text
    assert "<Picture 2> 是本段关键帧，作为尾帧参考" in text


def test_extract_last_frame_missing_source_raises_continuity_error(manju_env):
    from app.core import continuity
    from app.errors import ManjuError

    st, _token = manju_env
    with pytest.raises(ManjuError) as exc:
        continuity.extract_last_frame(st, st.projects_dir / "nope.mp4",
                                      st.projects_dir / "frame.png")
    assert exc.value.code == "E_CONTINUITY_FRAME"
    assert exc.value.http_status == 422


def test_prev_video_switch_and_delete_mark_next_continuity_segment_stale(client, reg, manju_env):
    st, _token = manju_env
    pid = _new_project(client, segs=2)
    s1, s2 = (s["id"] for s in _segments(client, pid))
    _compile_prompts(client, pid, [1, 2])
    _add_selected_asset(client, st, pid)
    assert _put_continuity(client, s2, enabled=True, target="reference").status_code == 200
    cid1, _ = _add_selected_clip(st, pid, s1, version=1)
    cid2, _ = _add_selected_clip(st, pid, s2, version=1)

    # Add a candidate v2 for seg001 and switch to it.
    root = Path(st.projects_dir) / pid
    v2 = root / "04_clips" / "seg001_v2.mp4"
    shutil.copy2(SAMPLE_MP4, v2)
    conn = sqlite3.connect(st.db_path)
    try:
        cid_v2 = "c_test_seg1_v2"
        conn.execute(
            "INSERT INTO clips(id,project_id,segment_id,kind,version,video_path,duration_sec,fps,width,height,"
            "status,qc_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (cid_v2, pid, s1, "single", 2, str(v2), 1.0, 24, 320, 180, "candidate", "{}",
             "2026-12-26T00:01:00+08:00"),
        )
        conn.commit()
    finally:
        conn.close()

    r = client.post(f"/api/clips/{cid_v2}/select", json={})
    assert r.status_code == 200, r.text
    # Existing response contract is preserved (no extra fields).
    assert r.json()["data"] == {
        "clip_id": cid_v2, "segment_id": s1, "project_id": pid,
        "version": 2, "status": "selected", "stale_segments": 0,
    }
    segs = {s["id"]: s for s in _segments(client, pid)}
    stale2 = {x["stage"]: x["reasons"] for x in segs[s2]["stale"]}
    assert "video" in stale2 and any("接上段尾帧" in reason for reason in stale2["video"])
    # The downstream segment did not change its own video; it just became stale.
    assert segs[s2]["selected"]["clip_id"] == cid2

    # Deleting the selected v2 falls back to v1 and again marks seg002 stale.
    conn = sqlite3.connect(st.db_path)
    try:
        conn.execute(
            "UPDATE segments SET stale_json='[]' WHERE id=?", (s2,)
        )
        conn.commit()
    finally:
        conn.close()
    r = client.delete(f"/api/clips/{cid_v2}?confirm=true")
    assert r.status_code == 200, r.text
    segs = {s["id"]: s for s in _segments(client, pid)}
    stale2 = {x["stage"]: x["reasons"] for x in segs[s2]["stale"]}
    assert "video" in stale2 and any("接上段尾帧" in reason for reason in stale2["video"])


# ------------------------------------------------------------------ AI assistant context
def _hello(client):
    r = client.post("/api/integrations/dsh/hello", json={
        "origin": "http://127.0.0.1:50747", "route": "/manju-workbench",
        "assistant": True, "version": "0.2.0",
    })
    assert r.status_code == 200, r.text


def _inbox_chat(client) -> dict:
    reqs = [x for x in client.get("/api/assistant/inbox").json()["data"]["requests"]
            if x.get("type") == "chat"]
    assert reqs, "no chat request enqueued"
    return reqs[-1]


def _finish(client, req: dict) -> None:
    r = client.post("/api/assistant/inbox/result", json={
        "request_id": req["id"], "final": True, "session_id": "sess-cont",
        "status": "idle", "reply": "好的",
    })
    assert r.status_code == 200, r.text


def test_assistant_context_notices_enabled_continuity(client, reg, manju_env):
    st, _token = manju_env
    _hello(client)
    pid = _new_project(client, segs=2)
    s1, s2 = (s["id"] for s in _segments(client, pid))
    _compile_prompts(client, pid, [1, 2])
    assert _put_continuity(client, s2, enabled=True, target="reference").status_code == 200
    _add_selected_clip(st, pid, s1)

    # Opened from the video page on seg002: project summary + current segment.
    r = client.post("/api/assistant/chat", json={
        "message": "这段视频为什么和上一段接不上？", "wait_ms": 0,
        "context": {"page": "video", "project_id": pid,
                    "video_segment_idx": 2, "video_ep": 1},
    })
    assert r.status_code == 200, r.text
    req = _inbox_chat(client)
    ctx = req["context"]
    vc = ctx["video_continuity"]
    assert vc["enabled"] is True
    assert [e["code"] for e in vc["segments"]] == ["seg002"]
    entry = vc["segments"][0]
    assert entry["target"] == "reference" and entry["prev_segment"] == "seg001"
    assert entry["prev_ready"] is True
    assert entry["prompt_effect"] and "<Picture 1>" in entry["prompt_effect"]
    assert "最优先参考图" in entry["note"]
    assert vc["current_segment"]["code"] == "seg002"
    assert "seg002" in vc["summary"] and "最优先参考图" in vc["summary"]
    assert "接上段尾帧" in vc["hint"]
    _finish(client, req)

    # Opened from another page with only project_id: still lists enabled segments.
    r = client.post("/api/assistant/chat", json={
        "message": "这个项目有哪些段开启了接上段尾帧？", "wait_ms": 0,
        "context": {"page": "assistant", "project_id": pid},
    })
    assert r.status_code == 200, r.text
    req = _inbox_chat(client)
    vc = req["context"]["video_continuity"]
    assert vc["enabled"] is True and [e["code"] for e in vc["segments"]] == ["seg002"]
    assert vc["current_segment"] is None
    _finish(client, req)

    # With continuity off, the context extension is omitted entirely.
    assert _put_continuity(client, s2, enabled=False).status_code == 200
    r = client.post("/api/assistant/chat", json={
        "message": "现在还有接上段尾帧吗？", "wait_ms": 0,
        "context": {"page": "assistant", "project_id": pid},
    })
    assert r.status_code == 200, r.text
    req = _inbox_chat(client)
    assert "video_continuity" not in req["context"]
    _finish(client, req)


# ------------------------------------------------------------------ FakeComfy chain
@pytest.fixture()
def fake_chain(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app.config import Settings, reset_settings
    from app.main import create_app
    from tests.fake_comfy import FakeComfy
    from tests.helpers.mini_registry import write_mini_registry

    fake = FakeComfy()
    fake.start()
    home = tmp_path / "home"
    env = {
        "MANJU_HOME": str(home),
        "MANJU_PROJECTS_DIR": str(home / "projects"),
        "MANJU_DATA_DIR": str(home / "data"),
        "MANJU_LOGS_DIR": str(home / "logs"),
        "MANJU_EXPORTS_DIR": str(home / "exports"),
        "MANJU_REGISTRY_DIR": str(home / "registry"),
        "MANJU_WEB_DIST": str(home / "web" / "dist"),
        "MANJU_DB_PATH": str(home / "data" / "workbench.db"),
        "MANJU_TOKEN_FILE": str(home / "data" / "token.txt"),
        "COMFY_URL": fake.url,
        "TELA_SERVE_URL": "http://127.0.0.1:18190",
        "TELA_EXE": str(home / "no-tela.exe"),
        "MANJU_WORKER": "0",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    reset_settings()
    st = Settings()
    st.ensure_dirs()
    write_mini_registry(st.registry_dir)
    app = create_app(st)
    worker = None
    with TestClient(app) as client:
        client.headers.update({"X-Manju-Token": st.read_token()})
        yield {"client": client, "app": app, "st": st, "fake": fake, "worker": None}
    reset_settings()
    fake.stop()


def _start_worker(ctx: dict):
    from app.core.jobs import Worker

    w = Worker(ctx["st"], poll_interval=0.03, worker_id="continuity-test-worker")
    ctx["app"].state.worker = w
    w.start()
    ctx["worker"] = w
    return w


def _stop_worker(ctx: dict):
    w = ctx.get("worker")
    if w:
        w.stop()
        ctx["worker"] = None


def _wait_job(client, jid: str, timeout: float = 30.0) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = client.get(f"/api/jobs/{jid}").json()["data"]
        if last["status"] in ("succeeded", "failed", "cancelled", "interrupted"):
            return last
        time.sleep(0.03)
    raise AssertionError(f"job {jid} did not finish: {last}")


def test_batch_generate_feeds_seg002_from_seg001_last_frame(fake_chain, monkeypatch):
    ctx = fake_chain
    client, st, fake = ctx["client"], ctx["st"], ctx["fake"]
    _fake_extract(monkeypatch)
    pid = _new_project(client, segs=2)
    segs = _segments(client, pid)
    s1, s2 = segs[0]["id"], segs[1]["id"]
    _compile_prompts(client, pid, [1, 2])
    _add_selected_asset(client, st, pid)
    r = _put_continuity(client, s2, enabled=True, target="reference")
    assert r.status_code == 200, r.text
    assert r.json()["data"]["continuity"]["prev_ready"] is False

    _start_worker(ctx)
    try:
        r = _plan_video(client, pid, [1, 2])
        assert r.status_code == 201, r.text
        data = r.json()["data"]
        j1, j2 = data["job_ids"]
        r1 = client.get(f"/api/runs/{data['run_id']}").json()["data"]
        assert r1["status"] in ("queued", "running", "succeeded")
        f1 = _wait_job(client, j1)
        f2 = _wait_job(client, j2)
        assert f1["status"] == "succeeded", f1
        assert f2["status"] == "succeeded", f2
        assert f1["result"]["selected"] is True and f2["result"]["selected"] is True
        c1 = f1["result"]["clip_id"]
        c2 = f2["result"]["clip_id"]

        clips = {c["id"]: c for c in client.get(f"/api/projects/{pid}/clips").json()["data"]["items"]}
        assert clips[c1]["params"]["mode"] == "ref2va"
        p2 = clips[c2]["params"]
        cont = p2["continuity"]
        assert cont["applied"] is True and cont["target"] == "reference"
        assert cont["prev_clip_id"] == c1 and cont["prev_segment_code"] == "seg001"
        assert cont["frame_path"] and Path(cont["frame_path"]).is_file()
        assert cont["effective_refs_local"][0] == cont["frame_path"]
        assert p2["video_continuity"]["enabled"] is True
        assert p2["video_continuity"]["prev_segment_code"] == "seg001"

        # The extracted frame really was uploaded to ComfyUI for the second video prompt.
        frame_name = Path(cont["frame_path"]).name
        assert any(key.endswith("/" + frame_name) or key == frame_name
                   for key in fake.state.uploads), list(fake.state.uploads)
        # Two video prompts were submitted (one per segment), and no real ffmpeg ran.
        video_reqs = [req for req in fake.state.requests if isinstance(req.get("prompt"), dict)]
        assert len(video_reqs) == 2

        # Media endpoint serves the extracted continuity frame for preview.
        rel = Path(cont["frame_path"]).resolve().relative_to(Path(st.projects_dir).resolve()).as_posix()
        r = client.get(f"/api/media/{rel}")
        assert r.status_code == 200 and r.content.startswith(b"\x89PNG")
    finally:
        _stop_worker(ctx)
