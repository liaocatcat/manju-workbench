"""Tests for the video edit timeline backend (kind=edit).

Covers the document default/save/version-conflict contract, the clips-table
sources mapping, timeline ops (add/update/split/delete/overlap/out-of-range)
and the synchronous render (1x + 1.25x, h264/yuv420p/24fps + AAC 32k stereo,
libass subtitles, Pillow cards).

Render tests use real ffmpeg/ffprobe and are skipped when they are not on
PATH.  The router is spliced into the test app when the lead has not wired it
into ``app.main`` yet (same pattern as ``test_workflow_import``).
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core import creative_docs
from app.core import finish as finish_mod
from app.core.ids import new_id, now_iso
from app.db.conn import connect

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = shutil.which("ffprobe") or "ffprobe"
HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 ffmpeg/ffprobe 在 PATH")

CLIP_W = 360
CLIP_H = 640


# ================================================================ fixtures / helpers
def _build_client(st):
    from app.api.routes_edit import router as edit_router
    from app.main import create_app

    app = create_app(st)
    # Lead wires the router in app.main; until then splice it before the
    # /api catch-all so tests exercise the real app error handlers.
    if not any(getattr(r, "path", "") == "/api/projects/{pid}/edit"
               for r in app.router.routes):
        routes = list(edit_router.routes)
        inserted = False
        for i, r in enumerate(app.router.routes):
            if getattr(r, "path", "") == "/api/{rest:path}":
                app.router.routes[i:i] = routes
                inserted = True
                break
        if not inserted:
            app.router.routes.extend(routes)
    return app


@pytest.fixture()
def edit_client(manju_env):
    st, token = manju_env
    if HAS_FFMPEG:
        st.ffmpeg = FFMPEG
        st.ffprobe = FFPROBE
    app = _build_client(st)
    with TestClient(app) as c:
        c.headers.update({"X-Manju-Token": token})
        yield c, st


def _run(cmd: list[str], timeout: float = 120.0) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout, check=False)
    assert proc.returncode == 0, f"cmd failed: {cmd}\n{proc.stderr[-800:]}"
    return proc


def _gen_clip(path: Path, *, w: int = CLIP_W, h: int = CLIP_H, dur: float = 2.0,
              audio: bool = True, freq: int = 440) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
           "-f", "lavfi", "-i", f"testsrc2=size={w}x{h}:rate=24:duration={dur}"]
    if audio:
        cmd += ["-f", "lavfi", "-i", f"sine=frequency={freq}:sample_rate=32000:duration={dur}"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if audio:
        cmd += ["-c:a", "aac", "-ar", "32000", "-ac", "2", "-shortest"]
    cmd += [str(path)]
    _run(cmd)
    return path


@pytest.fixture(scope="session")
def sample_media(tmp_path_factory):
    d = tmp_path_factory.mktemp("edit_media")
    a = d / "clip_a_360x640_2s.mp4"
    b = d / "clip_b_360x640_2s.mp4"
    if HAS_FFMPEG:
        _gen_clip(a, freq=440)
        _gen_clip(b, freq=660)
    else:
        # Sources/ops tests only need a real file inside the project dir.
        a.write_bytes(b"dummy clip a")
        b.write_bytes(b"dummy clip b")
    return {"a": a, "b": b}


def _probe(path: Path) -> dict:
    proc = _run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format",
                 "-show_streams", str(path)])
    data = json.loads(proc.stdout)
    v = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    return {"duration": float(data["format"]["duration"]), "video": v, "audio": a}


def _assert_av_format(path: Path, *, width: int, height: int) -> dict:
    info = _probe(path)
    v, a = info["video"], info["audio"]
    assert v is not None and a is not None, f"缺少视频/音频流: {path}"
    assert v["codec_name"] == "h264", v
    assert v["pix_fmt"] == "yuv420p", v
    assert (int(v["width"]), int(v["height"])) == (width, height), v
    fps = v["r_frame_rate"].split("/")
    assert abs(float(fps[0]) / float(fps[1]) - 24.0) < 0.05, v
    assert a["codec_name"] == "aac", a
    assert int(a["sample_rate"]) == 32000, a
    assert int(a["channels"]) == 2, a
    return info


def _new_project(client, *, segs: int = 2, title: str = "剪辑台测试") -> str:
    r = client.post("/api/projects", json={
        "title": title, "episodes": 1, "segments_per_episode": segs,
    })
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _attach_clips(st, pid: str, clips: list[Path]) -> list[dict]:
    """Copy clips into projects/<pid>/04_clips, insert rows and select them."""
    conn = connect(st.db_path)
    try:
        rows = conn.execute(
            "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
            "WHERE s.project_id=? AND e.idx=1 ORDER BY s.idx", (pid,),
        ).fetchall()
        segs = [dict(r) for r in rows]
        assert len(segs) == len(clips)
        dest_dir = Path(st.projects_dir) / pid / "04_clips"
        dest_dir.mkdir(parents=True, exist_ok=True)
        with conn:
            for seg, src in zip(segs, clips):
                dest = dest_dir / f"ep01_seg{int(seg['idx']):03d}.mp4"
                shutil.copy2(src, dest)
                cid = new_id("c")
                conn.execute(
                    "INSERT INTO clips(id, project_id, segment_id, kind, version, video_path, "
                    "sha256, duration_sec, fps, width, height, status, qc_json, created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (cid, pid, seg["id"], "single", 1, str(dest), "0" * 64, 2.0, 24,
                     CLIP_W, CLIP_H, "selected", "{}", now_iso()),
                )
                conn.execute(
                    "UPDATE segments SET selected_clip_id=?, status='video_ready' WHERE id=?",
                    (cid, seg["id"]),
                )
        return segs
    finally:
        conn.close()


def _ops(client, pid: str, ops: list[dict], *, base_version=None):
    body = {"ep": 1, "ops": ops}
    if base_version is not None:
        body["base_version"] = base_version
    return client.post(f"/api/projects/{pid}/edit/ops", json=body)


# ================================================================ document
def test_edit_doc_default_save_and_version_conflict(edit_client):
    client, _st = edit_client
    pid = _new_project(client, segs=1)

    r = client.get(f"/api/projects/{pid}/edit", params={"ep": 1})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 0
    doc = data["doc"]
    assert doc["schema_version"] == 1
    assert doc["ep"] == 1
    assert len(doc["tracks"]) == 1
    track = doc["tracks"][0]
    assert track["id"] == "v1"
    assert track["kind"] == "video"
    assert track["clips"] == []
    assert doc["view"] == {"zoom": 80, "scroll": 0}

    doc["view"]["zoom"] = 120
    r = client.put(f"/api/projects/{pid}/edit",
                   json={"ep": 1, "doc": doc, "base_version": 0})
    assert r.status_code == 200, r.text
    saved = r.json()["data"]
    assert saved["version"] == 1
    assert saved["doc"]["view"]["zoom"] == 120

    r = client.get(f"/api/projects/{pid}/edit", params={"ep": 1})
    assert r.json()["data"]["version"] == 1
    assert r.json()["data"]["doc"]["view"]["zoom"] == 120

    # stale base_version → 409 E_CONFLICT
    r = client.put(f"/api/projects/{pid}/edit",
                   json={"ep": 1, "doc": doc, "base_version": 0})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFLICT"

    # without base_version the write succeeds and bumps the version
    r = client.put(f"/api/projects/{pid}/edit", json={"ep": 1, "doc": doc})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["version"] == 2

    # malformed document → 422
    r = client.put(f"/api/projects/{pid}/edit",
                   json={"ep": 1, "doc": {"tracks": "not-a-list"}})
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_VALIDATION"


# ================================================================ sources
def test_edit_sources_maps_clips_table(edit_client, sample_media):
    client, st = edit_client
    pid = _new_project(client, segs=2)
    _attach_clips(st, pid, [sample_media["a"], sample_media["b"]])

    r = client.get(f"/api/projects/{pid}/edit/sources", params={"ep": 1})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["total"] == 2
    items = data["items"]
    assert [it["segment_code"] for it in items] == ["seg001", "seg002"]
    for it in items:
        assert it["id"]
        assert it["segment_id"]
        assert it["version"] == 1
        assert it["rel_path"].startswith("04_clips/")
        assert it["url"] == f"/api/media/{pid}/{it['rel_path']}"
        assert it["duration_sec"] == pytest.approx(2.0, abs=0.05)
        assert (it["width"], it["height"]) == (CLIP_W, CLIP_H)
        assert it["selected"] is True
        assert it["created_at"]
        assert it["exists"] is True

    # the media URL is actually served by the app
    r = client.get(items[0]["url"])
    assert r.status_code == 200, r.text


# ================================================================ ops
def test_edit_ops_add_update_split_delete_and_validation(edit_client, sample_media):
    client, st = edit_client
    pid = _new_project(client, segs=2)
    _attach_clips(st, pid, [sample_media["a"], sample_media["b"]])
    sources = client.get(f"/api/projects/{pid}/edit/sources",
                         params={"ep": 1}).json()["data"]["items"]
    src1, src2 = sources[0], sources[1]

    # add from clips table (start defaults to track tail)
    r = _ops(client, pid, [{"op": "add_clip", "clip_id": src1["id"]}])
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert len(data["created_ids"]) == 1
    first_id = data["created_ids"][0]
    clip = data["doc"]["tracks"][0]["clips"][0]
    assert clip["start"] == 0.0
    assert clip["in"] == 0.0
    assert clip["duration"] == pytest.approx(2.0)
    assert clip["source"]["clip_id"] == src1["id"]
    assert clip["source"]["path"] == src1["rel_path"]
    assert clip["source"]["duration"] == pytest.approx(2.0)

    r = _ops(client, pid, [{"op": "add_clip", "clip_id": src2["id"]}])
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    second_id = data["created_ids"][0]
    second = next(c for c in data["doc"]["tracks"][0]["clips"] if c["id"] == second_id)
    assert second["start"] == pytest.approx(2.0)

    # add from an explicit project-relative source path
    r = _ops(client, pid, [{
        "op": "add_clip",
        "source": {"kind": "clip", "path": src1["rel_path"], "duration": 2.0,
                   "label": "custom label"},
        "start": 5.0, "in": 0.0, "duration": 1.5,
    }])
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    third_id = data["created_ids"][0]
    third = next(c for c in data["doc"]["tracks"][0]["clips"] if c["id"] == third_id)
    assert third["start"] == pytest.approx(5.0)
    assert third["duration"] == pytest.approx(1.5)
    assert third["source"]["label"] == "custom label"

    # update_clip: move the second clip to 2.5 (leaves a gap)
    r = _ops(client, pid, [{
        "op": "update_clip", "track_id": "v1", "clip_id": second_id,
        "patch": {"start": 2.5},
    }])
    assert r.status_code == 200, r.text
    clips = {c["id"]: c for c in r.json()["data"]["doc"]["tracks"][0]["clips"]}
    assert clips[second_id]["start"] == pytest.approx(2.5)

    # overlapping move → 422 and nothing persisted
    version_before = client.get(f"/api/projects/{pid}/edit",
                                params={"ep": 1}).json()["data"]["version"]
    r = _ops(client, pid, [{
        "op": "move_clip", "track_id": "v1", "clip_id": second_id, "start": 1.0,
    }])
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_VALIDATION"
    got = client.get(f"/api/projects/{pid}/edit", params={"ep": 1}).json()["data"]
    assert got["version"] == version_before
    assert {c["id"]: c for c in got["doc"]["tracks"][0]["clips"]}[second_id]["start"] == pytest.approx(2.5)

    # in+duration beyond source.duration → 422
    r = _ops(client, pid, [{
        "op": "add_clip", "clip_id": src1["id"], "start": 10.0, "duration": 3.0,
    }])
    assert r.status_code == 422, r.text
    # trim beyond source.duration → 422
    r = _ops(client, pid, [{
        "op": "trim_clip", "track_id": "v1", "clip_id": first_id,
        "in": 1.0, "duration": 1.5,
    }])
    assert r.status_code == 422, r.text

    # split the first clip at timeline second 1.0
    r = _ops(client, pid, [{
        "op": "split_clip", "track_id": "v1", "clip_id": first_id, "at": 1.0,
    }])
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert len(data["created_ids"]) == 1
    right_id = data["created_ids"][0]
    by_id = {c["id"]: c for c in data["doc"]["tracks"][0]["clips"]}
    assert by_id[first_id]["duration"] == pytest.approx(1.0)
    assert by_id[right_id]["start"] == pytest.approx(1.0)
    assert by_id[right_id]["in"] == pytest.approx(1.0)
    assert by_id[right_id]["duration"] == pytest.approx(1.0)

    # split outside the clip → 422
    r = _ops(client, pid, [{
        "op": "split_clip", "track_id": "v1", "clip_id": first_id, "at": 0.0,
    }])
    assert r.status_code == 422, r.text

    # delete the right half
    r = _ops(client, pid, [{
        "op": "delete_clip", "track_id": "v1", "clip_id": right_id,
    }])
    assert r.status_code == 200, r.text
    ids = [c["id"] for c in r.json()["data"]["doc"]["tracks"][0]["clips"]]
    assert right_id not in ids

    # set_view
    r = _ops(client, pid, [{"op": "set_view", "zoom": 150, "scroll": 40}])
    assert r.status_code == 200, r.text
    assert r.json()["data"]["doc"]["view"] == {"zoom": 150, "scroll": 40}

    # path escaping the project directory → 422
    r = _ops(client, pid, [{
        "op": "add_clip",
        "source": {"kind": "clip", "path": "../outside.mp4", "duration": 1.0},
        "start": 20.0,
    }])
    assert r.status_code == 422, r.text
    # unknown clip id → 422
    r = _ops(client, pid, [{"op": "add_clip", "clip_id": "c_missing", "start": 30.0}])
    assert r.status_code == 422, r.text
    # unknown op → 422
    r = _ops(client, pid, [{"op": "nope"}])
    assert r.status_code == 422, r.text

    # stale base_version → 409
    version = client.get(f"/api/projects/{pid}/edit",
                         params={"ep": 1}).json()["data"]["version"]
    r = _ops(client, pid, [{"op": "set_view", "zoom": 90}], base_version=version - 1)
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFLICT"


# ================================================================ render
def test_subtitle_style_conversion():
    """Subtitles-doc style (1080-wide px base) must reach libass force_style."""
    from app.core.edit_render import _subtitle_force_style

    base = {
        "font": "Microsoft YaHei", "font_size": 48, "color": "#FFFFFF",
        "outline": 2, "outline_color": "#000000", "position": "bottom",
        "margin_v": 80, "alignment": 2,
    }
    out = _subtitle_force_style(base, "Microsoft YaHei", 672, 1216)
    assert "FontSize=7.07" in out
    assert "Alignment=2" in out
    assert "MarginV=11.79" in out
    assert "PrimaryColour=&H00FFFFFF" in out
    assert "OutlineColour=&H00000000" in out

    top_left = _subtitle_force_style(
        {**base, "position": "top", "alignment": 7, "color": "#FF0000"},
        "Microsoft YaHei", 672, 1216,
    )
    assert "Alignment=7" in top_left
    assert "PrimaryColour=&H000000FF" in top_left

    middle = _subtitle_force_style(
        {**base, "position": "middle"}, "Microsoft YaHei", 672, 1216,
    )
    assert "Alignment=5" in middle
    assert "MarginV=0.00" in middle


def test_edit_render_requires_clips(edit_client):
    client, _st = edit_client
    pid = _new_project(client, segs=1)
    r = client.post(f"/api/projects/{pid}/edit/render", json={"ep": 1})
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_VALIDATION"


@requires_ffmpeg
def test_edit_render_with_subtitles_and_cards(edit_client, sample_media):
    client, st = edit_client
    pid = _new_project(client, segs=2)
    _attach_clips(st, pid, [sample_media["a"], sample_media["b"]])
    sources = client.get(f"/api/projects/{pid}/edit/sources",
                         params={"ep": 1}).json()["data"]["items"]
    r = _ops(client, pid, [{"op": "add_clip", "clip_id": s["id"]} for s in sources])
    assert r.status_code == 200, r.text
    added = r.json()["data"]["created_ids"]
    assert len(added) == 2
    # leave a 0.5s gap between the two clips (black + silence in the render)
    r = _ops(client, pid, [{
        "op": "move_clip", "track_id": "v1", "clip_id": added[1], "start": 2.5,
    }])
    assert r.status_code == 200, r.text

    creative_docs.write_doc(st, pid, "subtitles", "ep:1", {
        "schema_version": 1, "ep": 1,
        "cues": [
            {"id": "cue_1", "start": 0.2, "end": 1.5, "text": "第一句字幕", "speaker": ""},
            {"id": "cue_2", "start": 2.2, "end": 3.5, "text": "第二句字幕", "speaker": ""},
        ],
        "style": {"font": "Microsoft YaHei", "font_size": 48, "color": "#FFFFFF",
                  "outline": 2, "outline_color": "#000000", "position": "bottom",
                  "margin_v": 80, "alignment": 2},
    })
    creative_docs.write_doc(st, pid, "cards", "ep:1", {
        "schema_version": 1, "ep": 1, "canvas": [1088, 1920], "pad": 96,
        "cards": [{
            "id": "card_1", "kind": "character", "title": "角色名片",
            "text": "林晚\n24岁 · 插画师", "start": 0.3, "end": 1.8,
            "anchor": {"x": 60, "y": 120}, "size": [420, 220],
            "style": {"font": "Microsoft YaHei", "font_size": 36, "color": "#FFFFFF",
                      "background": "rgba(0,0,0,0.55)", "border_radius": 18,
                      "padding": 18, "align": "left"},
            "fade": {"in": 0.2, "out": 0.2}, "visible": True,
        }],
    })

    r = client.post(f"/api/projects/{pid}/edit/render", json={
        "ep": 1, "subtitles": True, "cards": True, "rate_1_25": True,
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]

    assert data["duration_sec"] == pytest.approx(4.5, abs=0.4)
    files = {f["tier"]: f for f in data["files"]}
    assert set(files) == {"1x", "1.25x"}
    for tier, entry in files.items():
        path = Path(entry["path"])
        assert path.is_file(), entry
        assert entry["rel_path"].startswith("06_edit/ep01/")
        assert entry["url"] == f"/api/media/{pid}/{entry['rel_path']}"
        assert (entry["width"], entry["height"]) == (CLIP_W, CLIP_H)
        assert entry["size_bytes"] > 0
        info = _assert_av_format(path, width=CLIP_W, height=CLIP_H)
        if tier == "1x":
            assert info["duration"] == pytest.approx(4.5, abs=0.4)
        else:
            assert info["duration"] == pytest.approx(3.6, abs=0.4)

    # subtitles: SRT written; burned flag follows real libass availability
    assert data["subtitles"]["cues"] == 2
    srt_path = Path(data["subtitles"]["srt_path"])
    assert srt_path.is_file()
    srt_text = srt_path.read_text(encoding="utf-8")
    assert "第一句字幕" in srt_text and "第二句字幕" in srt_text
    if finish_mod.ffmpeg_has_filter(st.ffmpeg, "subtitles"):
        assert data["subtitles"]["burned"] is True
    else:
        assert data["subtitles"]["burned"] is False
        assert any("libass" in w or "字幕" in w for w in data["warnings"])

    # cards: one eligible card; when rendered the PNG and report entry exist
    assert data["cards"]["count"] == 1
    if data["cards"]["burned"]:
        items = data["cards"]["items"]
        assert len(items) == 1
        assert Path(items[0]["png_path"]).is_file()
    else:
        assert any("卡片" in w or "字体" in w for w in data["warnings"])

    report = json.loads(Path(data["report_path"]).read_text(encoding="utf-8"))
    assert report["project_id"] == pid
    assert report["ep"] == 1
    assert report["subtitles"]["cues"] == 2
    assert report["cards"]["count"] == 1
    assert report["clip_count"] == 2
    assert report["gap_count"] == 1
    assert [f["tier"] for f in report["files"]] == ["1x", "1.25x"]


@requires_ffmpeg
def test_edit_render_single_clip_no_overlays(edit_client, sample_media):
    client, st = edit_client
    pid = _new_project(client, segs=1)
    _attach_clips(st, pid, [sample_media["a"]])
    sources = client.get(f"/api/projects/{pid}/edit/sources",
                         params={"ep": 1}).json()["data"]["items"]
    r = _ops(client, pid, [{"op": "add_clip", "clip_id": sources[0]["id"]}])
    assert r.status_code == 200, r.text

    r = client.post(f"/api/projects/{pid}/edit/render", json={
        "ep": 1, "subtitles": False, "cards": False, "rate_1_25": False,
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert [f["tier"] for f in data["files"]] == ["1x"]
    assert data["duration_sec"] == pytest.approx(2.0, abs=0.4)
    info = _assert_av_format(Path(data["files"][0]["path"]),
                             width=CLIP_W, height=CLIP_H)
    assert info["duration"] == pytest.approx(2.0, abs=0.4)


@requires_ffmpeg
def test_edit_render_flags_off_ignore_subtitles_and_cards(edit_client, sample_media):
    client, st = edit_client
    pid = _new_project(client, segs=2)
    _attach_clips(st, pid, [sample_media["a"], sample_media["b"]])
    sources = client.get(f"/api/projects/{pid}/edit/sources",
                         params={"ep": 1}).json()["data"]["items"]
    r = _ops(client, pid, [{"op": "add_clip", "clip_id": s["id"]} for s in sources])
    assert r.status_code == 200, r.text

    # documents exist, but the switches turn them off
    creative_docs.write_doc(st, pid, "subtitles", "ep:1", {
        "schema_version": 1, "ep": 1,
        "cues": [{"id": "cue_1", "start": 0.2, "end": 1.5, "text": "不应被烧录"}],
        "style": {},
    })
    creative_docs.write_doc(st, pid, "cards", "ep:1", {
        "schema_version": 1, "ep": 1, "canvas": [1088, 1920], "pad": 96,
        "cards": [{"id": "card_1", "text": "不应被叠加", "start": 0.2, "end": 1.5,
                   "anchor": {"x": 0, "y": 0}, "size": [420, 220],
                   "style": {}, "fade": {"in": 0.1, "out": 0.1}, "visible": True}],
    })

    r = client.post(f"/api/projects/{pid}/edit/render", json={
        "ep": 1, "subtitles": False, "cards": False, "rate_1_25": False,
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert [f["tier"] for f in data["files"]] == ["1x"]
    assert data["duration_sec"] == pytest.approx(4.0, abs=0.4)
    assert data["subtitles"]["cues"] == 0
    assert data["subtitles"]["burned"] is False
    assert data["cards"]["count"] == 0
    assert data["cards"]["burned"] is False
    out_dir = Path(data["report_path"]).parent
    assert not (out_dir / "edit_1.25x.mp4").exists()
    assert not (out_dir / "subtitles.srt").exists()
