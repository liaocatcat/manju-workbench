"""M5 成片/交付测试：真实 ffmpeg 小素材（2s / 320×180 / 32k 音频），临时 MANJU_HOME。

覆盖：
* 纯函数：<d> 台词抽取、标点切分（≤26 字）、SRT 空行/条数/逐字、时间轴；
* 成片闭环：2 段 → SRT → 1x 硬字幕 → 1.25x → delivery.json/DB/事件/媒体 URL；
* 只读验收：四档/两档、时长、1.25×、32k、解码 0 行、SRT 篡改检测（改字/去空行/缺文件）；
* 覆盖保护：未 confirm → 409，confirm → 新版本且旧文件保留；
* 缺 clip → 422；未知项目/集 → 404；无台词也能出片；
* 配乐：meta.dialogue 抽取 + 四档（-c:v copy MD5 一致）；music 缺失降级两档；
  subtitles=false 不烧录且不假成功。
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app.core import finish as finish_mod
from app.core.ids import new_id, now_iso
from app.db.conn import connect

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = shutil.which("ffprobe") or "ffprobe"
HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 ffmpeg/ffprobe 在 PATH")


# ================================================================ fixtures / helpers
def _run(cmd: list[str], timeout: float = 90.0) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout, check=False)
    assert proc.returncode == 0, f"cmd failed: {cmd}\n{proc.stderr[-800:]}"
    return proc


def _gen_clip(path: Path, *, w: int, h: int, dur: float, audio: bool,
              sr: int = 32000, ch: int = 2, freq: int = 440,
              audio_dur: float | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
           "-f", "lavfi", "-i", f"testsrc2=size={w}x{h}:rate=24:duration={dur}"]
    if audio:
        adur = dur if audio_dur is None else audio_dur
        cmd += ["-f", "lavfi", "-i", f"sine=frequency={freq}:sample_rate={sr}:duration={adur}"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if audio:
        cmd += ["-c:a", "aac", "-ar", str(sr), "-ac", str(ch)]
        if audio_dur is None:
            cmd += ["-shortest"]
    cmd += [str(path)]
    _run(cmd)
    return path


@pytest.fixture(scope="session")
def sample_media(tmp_path_factory):
    """Small real clips generated once per session (fast)."""
    d = tmp_path_factory.mktemp("finish_media")
    return {
        "av": _gen_clip(d / "clip_av_320x180_2s.mp4", w=320, h=180, dur=2.0, audio=True),
        "noaudio": _gen_clip(d / "clip_noaudio_320x180_2s.mp4", w=320, h=180, dur=2.0, audio=False),
        # 360x240 / 48k 单声道：验证 scale+pad 与 32k 立体声重编码
        "av_360": _gen_clip(d / "clip_av_360x240_2s.mp4", w=360, h=240, dur=2.0,
                            audio=True, sr=48000, ch=1, freq=550),
        # 视频 2.0s + 音频 2.5s：段时长以视频流为准，音频裁到视频长度
        "longaudio": _gen_clip(d / "clip_longaudio_320x180_2s.mp4", w=320, h=180, dur=2.0,
                               audio=True, audio_dur=2.5, freq=660),
        "music": _gen_audio(d / "music_1s.m4a"),
    }


def _gen_audio(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    _run([FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=1",
          "-c:a", "aac", "-b:a", "96k", str(path)])
    return path


def _probe(path: Path) -> dict:
    proc = _run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)])
    data = json.loads(proc.stdout)
    v = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    return {"duration": float(data["format"]["duration"]), "video": v, "audio": a}


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    h.update(Path(path).read_bytes())
    return h.hexdigest()


def _new_project(client, *, segs: int = 2, title: str = "成片测试") -> str:
    r = client.post("/api/projects", json={"title": title, "episodes": 1, "segments_per_episode": segs})
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _attach_clips(st, pid: str, clips: list[Path | None]) -> list[dict]:
    """Copy clips into ``projects/<pid>/04_clips``, insert clip rows and select them."""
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
                if src is None:
                    continue
                dest = dest_dir / f"ep01_seg{int(seg['idx']):03d}.mp4"
                shutil.copy2(src, dest)
                cid = new_id("c")
                conn.execute(
                    "INSERT INTO clips(id, project_id, segment_id, kind, version, video_path, sha256, "
                    "duration_sec, fps, width, height, status, qc_json, created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (cid, pid, seg["id"], "single", 1, str(dest), _sha256(dest), 2.0, 24,
                     320, 180, "selected", "{}", now_iso()),
                )
                conn.execute("UPDATE segments SET selected_clip_id=?, status='video_ready' WHERE id=?",
                             (cid, seg["id"]))
                seg["selected_clip_id"] = cid
        return segs
    finally:
        conn.close()


def _set_prompt(st, seg_id: str, text: str, *, version: int = 1, select: bool = False) -> None:
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "INSERT INTO prompt_versions(id, segment_id, version, format, dialect, prompt_text, "
                "prompt_hash, compiler, deps_json, rules_version, lint_json, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (new_id("pv"), seg_id, version, "ref2va", "zh", text,
                 hashlib.sha256(text.encode("utf-8")).hexdigest(), "test", "{}", "2.22", "{}", now_iso()),
            )
            if select:
                conn.execute("UPDATE segments SET selected_prompt_version=? WHERE id=?", (version, seg_id))
    finally:
        conn.close()


def _set_dialogue_meta(st, seg_id: str, dialogue: list[str]) -> None:
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute("UPDATE segments SET meta_json=? WHERE id=?",
                         (json.dumps({"dialogue": dialogue}, ensure_ascii=False), seg_id))
    finally:
        conn.close()


def _checks_by_name(data: dict) -> dict[str, dict]:
    return {c["name"]: c for c in data["checks"]}


def _assert_av_format(path: Path, *, width: int, height: int) -> dict:
    info = _probe(path)
    v, a = info["video"], info["audio"]
    assert v is not None and a is not None, f"缺少视频/音频流: {path}"
    assert v["codec_name"] == "h264", v
    assert v["pix_fmt"] == "yuv420p", v
    assert (int(v["width"]), int(v["height"])) == (width, height), v
    assert abs(float(v["r_frame_rate"].split("/")[0]) / float(v["r_frame_rate"].split("/")[1]) - 24.0) < 0.05
    assert a["codec_name"] == "aac", a
    assert int(a["sample_rate"]) == 32000, a
    assert int(a["channels"]) == 2, a
    return info


# ================================================================ pure helpers (no ffmpeg)
def test_dialogue_cues_srt_helpers():
    # 1) 标签/类别前缀剥离；未知括号保留（逐字）
    assert finish_mod.clean_dialogue_text("[中文] 你好") == "你好"
    assert finish_mod.clean_dialogue_text("[Chinese] Hello there") == "Hello there"
    assert finish_mod.clean_dialogue_text("[中文][旁白] 天黑了") == "天黑了"
    assert finish_mod.clean_dialogue_text("[笑] 你好") == "[笑] 你好"
    assert finish_mod.clean_dialogue_text("   ") == ""

    lines = finish_mod.extract_dialogues_from_prompt(
        "【整体】画面描述…… <d>[中文] 你好</d> 中间 <d>[Chinese] 再见</d> <d>[中文][对白] 第三句</d>"
    )
    assert lines == ["你好", "再见", "第三句"]
    assert finish_mod.extract_dialogues_from_prompt("没有台词标签") == []

    # 2) 切分：每条 ≤26 字、按标点优先、拼回逐字相同、不产生单标点 cue
    long = "这是一句比较长的台词，用来测试按标点切分以及每条不超过二十六个字的上限规则。"
    cues = finish_mod.split_cues(long)
    assert cues and all(len(c) <= 26 for c in cues)
    assert "".join(cues) == long
    assert cues[0].endswith("，"), cues
    assert not any(all(ch in "。！？!?；;…，,、：:" for ch in c) for c in cues)

    hard = "一二三四五六七八九十一二三四五六七八九十一二三四五六。"
    assert len(hard) == 27
    hc = finish_mod.split_cues(hard)
    assert all(len(c) <= 26 for c in hc) and "".join(hc) == hard
    assert all(len(c) > 1 for c in hc), hc

    assert finish_mod.split_cues("Hello world.") == ["Hello world."]
    assert finish_mod.split_cues("   ") == []

    # 3) cue 时间轴：段内按字数比例、不重叠、不超段尾
    segs = [
        {"idx": 1, "code": "seg001", "start": 0.0, "end": 2.0, "dialogue": ["你好"]},
        {"idx": 2, "code": "seg002", "start": 2.0, "end": 4.0, "dialogue": ["再见"]},
        {"idx": 3, "code": "seg003", "start": 4.0, "end": 6.0, "dialogue": []},
    ]
    built = finish_mod.build_cues(segs)
    assert built["count"] == 2 and built["lines"] == ["你好", "再见"]
    c1, c2 = built["cues"]
    assert 0.0 <= c1["start"] < c1["end"] <= 2.0
    assert 2.0 <= c2["start"] < c2["end"] <= 4.0
    assert c1["end"] <= c2["start"]
    assert (c1["text"], c2["text"]) == ("你好", "再见")
    assert built["last_dialogue_end_sec"] == 4.0

    w = finish_mod.build_cues([{"idx": 1, "code": "seg001", "start": 0.0, "end": 4.0,
                                "dialogue": ["一二三四五六七八九十。", "好。"]}])
    assert w["count"] == 2
    dur0 = w["cues"][0]["end"] - w["cues"][0]["start"]
    dur1 = w["cues"][1]["end"] - w["cues"][1]["start"]
    assert 2.8 <= dur0 <= 3.8 and 0.2 <= dur1 <= 1.0, (dur0, dur1)
    assert w["cues"][0]["end"] <= w["cues"][1]["start"]

    # 4) SRT：UTF-8/LF、每条 \n 结尾、块间空行、条数、时间格式
    srt = finish_mod.format_srt(built["cues"])
    assert srt.endswith("\n") and not srt.endswith("\n\n")
    assert "\n\n" in srt and srt.count("-->") == 2
    blocks = srt.rstrip("\n").split("\n\n")
    assert len(blocks) == 2
    for i, b in enumerate(blocks, 1):
        ls = b.split("\n")
        assert ls[0] == str(i) and " --> " in ls[1] and ls[2]
    assert "1\n00:00:00,050 --> 00:00:01,950\n你好\n" in srt
    parsed = finish_mod.parse_srt(srt)
    assert parsed["errors"] == [] and parsed["count"] == 2 and parsed["arrow_count"] == 2
    assert [c["text"] for c in parsed["cues"]] == ["你好", "再见"]
    assert finish_mod.check_verbatim(srt, ["你好", "再见"])[0] is True

    # 5) FN-01/FN-03：去空行 / 改字 / 重叠必须能检出
    no_blank = srt.replace("\n\n", "\n")
    bad = finish_mod.parse_srt(no_blank)
    assert bad["errors"] or bad["arrow_count"] != bad["count"]
    assert finish_mod.check_verbatim(no_blank, ["你好", "再见"])[0] is False
    assert finish_mod.check_verbatim(srt.replace("你好", "你坏"), ["你好", "再见"])[0] is False
    overlap = "1\n00:00:00,000 --> 00:00:02,000\n甲\n\n2\n00:00:01,500 --> 00:00:03,000\n乙\n"
    assert any("重叠" in e for e in finish_mod.parse_srt(overlap)["errors"])

    # 6) 画布：首段尺寸，短边≤720 / 长边≤1280，偶数
    assert finish_mod.fit_canvas(320, 180) == (320, 180)
    assert finish_mod.fit_canvas(1080, 1920) == (720, 1280)
    assert finish_mod.fit_canvas(1920, 1080) == (1280, 720)
    assert finish_mod.fit_canvas(360, 240) == (360, 240)
    assert finish_mod.fit_canvas(1344, 768) == (1260, 720)


# ================================================================ happy path
@requires_ffmpeg
def test_finish_happy_path_srt_validate_deliver(client, manju_env, sample_media):
    st, _token = manju_env
    pid = _new_project(client, segs=2)
    segs = _attach_clips(st, pid, [sample_media["av"], sample_media["av"]])
    # seg1：有旧版本 v1（不该被用）+ 选中 v2；seg2：未显式选中 → 用最新 v1
    _set_prompt(st, segs[0]["id"], "<d>[中文] 旧版台词不该出现</d>", version=1)
    _set_prompt(st, segs[0]["id"], "【整体】<d>[中文] 你好</d>", version=2, select=True)
    _set_prompt(st, segs[1]["id"], "【整体】<d>[Chinese] 再见</d>", version=1)

    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True
    data = body["data"]
    did = data["delivery_id"]
    assert did and data["ep"] == 1 and data["status"] == "succeeded"
    assert data["music_missing"] is True
    files = data["files"]
    assert [f["tier"] for f in files] == ["1x", "1.25x"]
    by_tier = {f["tier"]: f for f in files}

    # 文件存在 / rel_path / 媒体 URL / sha256 / 尺寸
    for f in files:
        p = Path(f["path"])
        assert p.is_file() and p.stat().st_size > 0
        assert f["rel_path"].startswith("05_finish/ep01/"), f["rel_path"]
        assert f["rel_path"].endswith(f["path"].split("\\")[-1].split("/")[-1])
        assert f["url"] == f"/api/media/{pid}/{f['rel_path']}"
        assert f["size_bytes"] == p.stat().st_size
        assert f["sha256"] == _sha256(p)
        assert (f["width"], f["height"]) == (320, 180)
    assert abs(by_tier["1x"]["duration_sec"] - 4.0) <= 0.3
    assert abs(by_tier["1.25x"]["duration_sec"] - 3.2) <= 0.3
    assert by_tier["1.25x"]["path"] != by_tier["1x"]["path"]
    assert "_1.25x" in by_tier["1.25x"]["path"]

    # 真实 ffprobe：H.264 yuv420p 24fps / AAC 32k 立体声 / 时长
    info_1x = _assert_av_format(Path(by_tier["1x"]["path"]), width=320, height=180)
    info_125 = _assert_av_format(Path(by_tier["1.25x"]["path"]), width=320, height=180)
    assert abs(info_1x["duration"] - 4.0) <= 0.3
    assert abs(info_125["duration"] - 3.2) <= 0.3
    assert abs(info_125["duration"] - info_1x["duration"] / 1.25) <= 0.3

    # 字幕：逐字来自选中/最新 <d>，不带 [中文]/[Chinese] 标签，SRT 空行/条数正确
    subs = data["subtitles"]
    assert subs["cues"] == 2
    srt_path = Path(subs["srt_path"])
    assert srt_path.is_file() and subs["srt_url"] == f"/api/media/{pid}/{subs['srt_rel_path']}"
    srt_text = srt_path.read_text(encoding="utf-8")
    assert "你好" in srt_text and "再见" in srt_text
    assert "旧版台词" not in srt_text
    assert "[中文]" not in srt_text and "[Chinese]" not in srt_text
    assert srt_text.count("-->") == 2 and "\n\n" in srt_text and srt_text.endswith("\n")
    parsed = finish_mod.parse_srt(srt_text)
    assert parsed["errors"] == [] and parsed["count"] == 2
    assert [c["text"] for c in parsed["cues"]] == ["你好", "再见"]
    assert parsed["cues"][0]["end"] <= parsed["cues"][1]["start"]
    assert parsed["cues"][-1]["end"] <= info_1x["duration"] + 0.01
    assert subs["verbatim"] is True
    assert isinstance(subs["burned"], bool)
    if subs["burned"]:
        # 本机 ffmpeg 带 libass + 微软雅黑/SimHei：应真实烧录并写明字体
        assert subs["font"] in ("Microsoft YaHei", "SimHei"), subs
        assert subs["warning"] is None
        assert subs["libass"] is True
    else:
        # 若环境无 libass/字体：不假成功，必须给出原因
        assert subs["warning"]

    # report / delivery.json
    rep = data["report"]
    assert rep["delivery_id"] == did and rep["ep"] == 1
    assert rep["tiers"] == ["1x", "1.25x"]
    assert rep["files"] == files
    assert [s["code"] for s in rep["source"]["segments"]] == ["seg001", "seg002"]
    assert all(s["clip_id"] and Path(s["video_path"]).is_file() for s in rep["source"]["segments"])
    assert abs(rep["source"]["total_duration_sec"] - 4.0) <= 0.2
    assert rep["music_missing"] is True and rep["music"]["applied"] is False
    assert rep["rules_version"] == "2.22" and rep["created_at"]
    dj_path = Path(data["delivery_json_path"])
    assert dj_path.is_file() and dj_path.name == "delivery.json"
    assert json.loads(dj_path.read_text(encoding="utf-8"))["delivery_id"] == did

    # DB：deliveries / artifacts / events(finish.completed, actor=system)
    conn = connect(st.db_path)
    try:
        drow = conn.execute("SELECT * FROM deliveries WHERE id=?", (did,)).fetchone()
        assert drow is not None and drow["project_id"] == pid
        assert [f["tier"] for f in json.loads(drow["files_json"])] == ["1x", "1.25x"]
        arts = conn.execute(
            "SELECT kind, role, path FROM artifacts WHERE project_id=? ORDER BY role", (pid,)
        ).fetchall()
        kinds = {(a["kind"], a["role"]) for a in arts}
        assert {("finish", "1x"), ("finish", "1.25x"), ("finish", "subtitles"),
                ("delivery", "report")} <= kinds
        ev = conn.execute(
            "SELECT * FROM events WHERE project_id=? AND type='finish.completed'", (pid,)
        ).fetchall()
        assert len(ev) == 1 and ev[0]["actor"] == "system"
        payload = json.loads(ev[0]["payload_json"])
        assert payload["delivery_id"] == did and payload["ep"] == 1
    finally:
        conn.close()

    # 媒体端点可访问（免鉴权）
    rm = client.get(by_tier["1x"]["url"])
    assert rm.status_code == 200 and len(rm.content) == by_tier["1x"]["size_bytes"]
    rs = client.get(subs["srt_url"])
    assert rs.status_code == 200 and "你好" in rs.content.decode("utf-8")

    # GET /finish /deliveries
    r = client.get(f"/api/projects/{pid}/finish", params={"ep": 1})
    assert r.status_code == 200
    g = r.json()["data"]
    assert g["available"] is True and g["latest"]["delivery_id"] == did
    assert len(g["deliveries"]) == 1
    assert [f["tier"] for f in g["latest"]["files"]] == ["1x", "1.25x"]
    r = client.get(f"/api/projects/{pid}/deliveries")
    assert r.status_code == 200
    assert r.json()["data"]["total"] == 1
    assert r.json()["data"]["items"][0]["delivery_id"] == did

    # 只读验收：全部通过
    r = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1})
    assert r.status_code == 200, r.text
    v = r.json()["data"]
    assert v["ok"] is True, [c for c in v["checks"] if not c["ok"]]
    cm = _checks_by_name(v)
    for name in ("delivery_exists", "files_exist", "tiers_complete", "probe", "video_format",
                 "audio_32k_stereo", "duration_1x", "ratio_125", "music_tiers", "srt_format",
                 "srt_timeline", "srt_verbatim", "srt_matches_report", "subtitles_burned",
                 "decode_clean", "delivery_json"):
        assert name in cm, name
    assert all(c["ok"] for c in v["checks"])
    assert cm["srt_verbatim"]["ok"] is True and cm["ratio_125"]["ok"] is True
    assert cm["subtitles_burned"]["ok"] is True
    assert v["passed"] == len(v["checks"]) and v["failed"] == 0

    # --- 只读验收能抓假成功（FN-01/FN-03/FN-05）：篡改后 validate 必须 ok=false，且不写文件
    orig_srt = srt_path.read_bytes()
    deliveries_before = client.get(f"/api/projects/{pid}/deliveries").json()["data"]["total"]

    srt_path.write_bytes(orig_srt.replace(b"\n\n", b"\n"))  # 去空行
    v_no_blank = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
    assert v_no_blank["ok"] is False
    cm2 = _checks_by_name(v_no_blank)
    assert cm2["srt_format"]["ok"] is False
    assert cm2["srt_matches_report"]["ok"] is False
    srt_path.write_bytes(orig_srt)

    srt_path.write_bytes(orig_srt.replace("你好".encode("utf-8"), "你坏".encode("utf-8")))  # 改字
    v_changed = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
    assert v_changed["ok"] is False
    cm3 = _checks_by_name(v_changed)
    assert cm3["srt_verbatim"]["ok"] is False
    assert cm3["srt_matches_report"]["ok"] is False
    srt_path.write_bytes(orig_srt)

    # 缺 1.25x 文件 → files_exist 失败
    p125 = Path(by_tier["1.25x"]["path"])
    bak = p125.with_suffix(".bak")
    p125.rename(bak)
    try:
        v_missing = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
        assert v_missing["ok"] is False
        assert _checks_by_name(v_missing)["files_exist"]["ok"] is False
    finally:
        bak.rename(p125)
    # validate 全程只读：文件恢复原样、DB 无新增
    assert srt_path.read_bytes() == orig_srt
    assert client.get(f"/api/projects/{pid}/deliveries").json()["data"]["total"] == deliveries_before

    # --- 交付：写 deliver-manifest.json + 标记 delivered
    r = client.post(f"/api/projects/{pid}/deliver", json={"ep": 1})
    assert r.status_code == 200, r.text
    dl = r.json()["data"]
    assert dl["delivery_id"] == did and dl["ep"] == 1
    assert [f["tier"] for f in dl["files"]] == ["1x", "1.25x"]
    manifest_path = Path(dl["manifest_path"])
    assert manifest_path.is_file() and manifest_path.name == "deliver-manifest.json"
    assert manifest_path.parent == Path(st.projects_dir) / pid / "05_finish"
    assert dl["manifest_rel_path"] == "05_finish/deliver-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["delivery_id"] == did and manifest["ep"] == 1
    assert manifest["delivered_at"] and manifest["ai_disclosure"]
    assert [f["tier"] for f in manifest["files"]] == ["1x", "1.25x"]
    assert manifest["report"]["delivered"] is True
    # run 目录 delivery.json 同步标记；DB 标记 delivered
    dj = json.loads(dj_path.read_text(encoding="utf-8"))
    assert dj["delivered"] is True and dj["status"] == "delivered"
    g2 = client.get(f"/api/projects/{pid}/finish", params={"ep": 1}).json()["data"]
    assert g2["latest"]["delivered"] is True and g2["latest"]["delivered_at"]
    assert g2["latest"]["status"] == "delivered"
    conn = connect(st.db_path)
    try:
        chk = json.loads(conn.execute("SELECT checklist_json FROM deliveries WHERE id=?", (did,)).fetchone()["checklist_json"])
        assert chk["delivered"] is True and chk["delivered_at"]
        ev = conn.execute(
            "SELECT * FROM events WHERE project_id=? AND type='delivery.completed'", (pid,)
        ).fetchall()
        assert len(ev) == 1
    finally:
        conn.close()
    # 交付后 delivery.json 已标记 delivered（delivery_json 校验字段仍完整，见上）
    assert dj["status"] == "delivered" and dj["delivered_at"]


# ================================================================ overwrite protection + no dialogue
@requires_ffmpeg
def test_finish_no_dialogue_and_overwrite_requires_confirm(client, manju_env, sample_media):
    st, _token = manju_env
    pid = _new_project(client, segs=2, title="无台词项目")
    # 第二段：视频 2.0s + 音频 2.5s → 段时长以视频流为准（合计 4.0s，音频裁到视频长度）
    _attach_clips(st, pid, [sample_media["av"], sample_media["longaudio"]])

    # 无台词也能出片：cues=0、空 SRT、不烧录
    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 200, r.text
    first = r.json()["data"]
    did1 = first["delivery_id"]
    assert first["subtitles"]["cues"] == 0
    assert first["subtitles"]["burned"] is False
    assert "无台词" in (first["subtitles"]["warning"] or "")
    srt_path = Path(first["subtitles"]["srt_path"])
    assert srt_path.is_file() and srt_path.read_text(encoding="utf-8") == ""
    assert [f["tier"] for f in first["files"]] == ["1x", "1.25x"]
    assert abs(first["duration_sec"] - 4.0) <= 0.3
    assert abs(first["report"]["planned_duration_sec"] - 4.0) <= 0.01  # 以视频流为准，不被 2.5s 音频拉长
    # 段内 32k 立体声音轨仍在
    info = _assert_av_format(Path(first["files"][0]["path"]), width=320, height=180)
    assert abs(info["duration"] - 4.0) <= 0.3
    # 无台词场景验收也通过
    v0 = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
    assert v0["ok"] is True, [c for c in v0["checks"] if not c["ok"]]
    assert _checks_by_name(v0)["subtitles_burned"]["ok"] is True

    # 未 confirm 覆盖 → 409 E_CONFIRM_REQUIRED（details 带 ep/已有文件）
    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 409, r.text
    err = r.json()["error"]
    assert err["code"] == "E_CONFIRM_REQUIRED"
    assert err["details"]["ep"] == 1
    assert did1 in err["details"]["existing_deliveries"]
    assert any("成片_1x.mp4" in f for f in err["details"]["existing_files"])
    assert "confirm" in (err.get("fix") or "")

    # confirm=true → 新版本；旧版文件保留
    old_paths = [Path(f["path"]) for f in first["files"]]
    r = client.post(f"/api/projects/{pid}/finish", json={"confirm": True})
    assert r.status_code == 200, r.text
    second = r.json()["data"]
    did2 = second["delivery_id"]
    assert did2 != did1
    new_paths = [Path(f["path"]) for f in second["files"]]
    assert all(p.is_file() for p in old_paths), "旧版成片文件必须保留"
    assert all(p.is_file() for p in new_paths)
    assert {p.parent for p in old_paths}.isdisjoint({p.parent for p in new_paths}), "新 run 必须用新子目录"
    assert second["report"]["created_at"] and first["report"]["created_at"]

    # 列表/最新/历史
    g = client.get(f"/api/projects/{pid}/finish", params={"ep": 1}).json()["data"]
    assert g["available"] is True and len(g["deliveries"]) == 2
    assert g["latest"]["delivery_id"] == did2
    assert {d["delivery_id"] for d in g["deliveries"]} == {did1, did2}
    items = client.get(f"/api/projects/{pid}/deliveries").json()["data"]
    assert items["total"] == 2
    # 旧版可按 delivery_id 单独校验（最新版在其它用例按 ep 校验）
    v_old = client.post(f"/api/projects/{pid}/finish/validate", json={"delivery_id": did1}).json()["data"]
    assert v_old["ok"] is True and v_old["delivery_id"] == did1

    # 交付：文件缺失 → 422（不假成功，不写 manifest）；恢复后按 delivery_id 交付成功
    p1x = Path(second["files"][0]["path"])
    bak2 = p1x.with_suffix(".bak2")
    p1x.rename(bak2)
    try:
        r = client.post(f"/api/projects/{pid}/deliver", json={"ep": 1})
        assert r.status_code == 422, r.text
        assert r.json()["error"]["code"] == "E_VALIDATION"
        assert not (Path(st.projects_dir) / pid / "05_finish" / "deliver-manifest.json").exists()
    finally:
        bak2.rename(p1x)
    # delivery_id 与 ep 不匹配 → 422
    r = client.post(f"/api/projects/{pid}/deliver", json={"ep": 2, "delivery_id": did2})
    assert r.status_code == 422 and r.json()["error"]["code"] == "E_VALIDATION"
    r = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 2, "delivery_id": did2})
    assert r.status_code == 422 and r.json()["error"]["code"] == "E_VALIDATION"
    r = client.post(f"/api/projects/{pid}/deliver", json={"delivery_id": did2})
    assert r.status_code == 200, r.text
    dl = r.json()["data"]
    assert dl["delivery_id"] == did2 and dl["ep"] == 1
    assert Path(dl["manifest_path"]).is_file()
    assert client.get(f"/api/projects/{pid}/finish", params={"ep": 1}).json()["data"]["latest"]["delivered"] is True


# ================================================================ validation / 404 / 422
@requires_ffmpeg
def test_finish_missing_clip_422_and_not_found(client, manju_env, sample_media):
    st, _token = manju_env
    pid = _new_project(client, segs=2, title="缺片段项目")
    _attach_clips(st, pid, [sample_media["av"], None])  # seg002 没有选中 clip

    # 无成片时：GET /finish available=false；validate 返回 ok=false（不 500）；deliver 404
    g = client.get(f"/api/projects/{pid}/finish", params={"ep": 1})
    assert g.status_code == 200
    assert g.json()["data"]["available"] is False and g.json()["data"]["latest"] is None
    assert g.json()["data"]["deliveries"] == []
    v = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1})
    assert v.status_code == 200
    vd = v.json()["data"]
    assert vd["ok"] is False and _checks_by_name(vd)["delivery_exists"]["ok"] is False
    assert client.post(f"/api/projects/{pid}/deliver", json={"ep": 1}).status_code == 404

    # 缺 clip → 422 E_VALIDATION（message 指明缺失段、fix=先生成视频）
    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION"
    assert "缺失视频段" in err["message"] and "seg002" in err["message"]
    assert err["fix"] == "先生成视频"
    assert any(e.get("seg") == "seg002" for e in err["details"]["errors"])
    assert not (Path(st.projects_dir) / pid / "05_finish" / "ep01").exists()

    # clip 行存在但文件丢失 → 也是 422（不假成功）
    conn = connect(st.db_path)
    try:
        seg2 = conn.execute(
            "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
            "WHERE s.project_id=? AND e.idx=1 AND s.idx=2", (pid,),
        ).fetchone()
        cid = new_id("c")
        with conn:
            conn.execute(
                "INSERT INTO clips(id, project_id, segment_id, kind, version, video_path, status, created_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (cid, pid, seg2["id"], "single", 1, str(Path(st.projects_dir) / pid / "04_clips" / "gone.mp4"),
                 "selected", now_iso()),
            )
            conn.execute("UPDATE segments SET selected_clip_id=? WHERE id=?", (cid, seg2["id"]))
    finally:
        conn.close()
    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION" and "缺失视频段" in err["message"] and "视频文件不存在" in err["message"]
    assert err["fix"] == "先生成视频"

    # 该集没有段 → 422
    pid_empty = _new_project(client, segs=0, title="空项目")
    r = client.post(f"/api/projects/{pid_empty}/finish", json={})
    assert r.status_code == 422, r.text
    err = r.json()["error"]
    assert err["code"] == "E_VALIDATION" and "没有段" in err["message"]

    # 未知项目 → 404；不存在的集 → 404
    for method, url in (("post", "/api/projects/p_nope/finish"), ("get", "/api/projects/p_nope/finish"),
                        ("get", "/api/projects/p_nope/deliveries"), ("post", "/api/projects/p_nope/deliver"),
                        ("post", "/api/projects/p_nope/finish/validate")):
        rr = client.post(url, json={}) if method == "post" else client.get(url)
        assert rr.status_code == 404, (url, rr.status_code, rr.text)
        assert rr.json()["error"]["code"] == "E_NOT_FOUND"
    r = client.post(f"/api/projects/{pid}/finish", json={"ep": 9})
    assert r.status_code == 404 and r.json()["error"]["code"] == "E_NOT_FOUND"
    assert client.post(f"/api/projects/{pid}/finish/validate", json={"delivery_id": "dlv_nope"}).status_code == 404
    assert client.post(f"/api/projects/{pid}/deliver", json={"delivery_id": "dlv_nope"}).status_code == 404


# ================================================================ music 4 tiers + meta.dialogue + subtitles=false
@requires_ffmpeg
def test_finish_meta_dialogue_music_four_tiers_and_missing_music(client, manju_env, sample_media):
    st, _token = manju_env
    pid = _new_project(client, segs=2, title="配乐四档项目")
    segs = _attach_clips(st, pid, [sample_media["av_360"], sample_media["noaudio"]])
    # 无 prompt_versions：字幕回退 meta.dialogue；且第一段 360x240@48k mono → 画布 360x240 + 32k 立体声
    _set_dialogue_meta(st, segs[0]["id"], ["[中文] 第一句旁白"])
    _set_dialogue_meta(st, segs[1]["id"], ["[旁白] 第二句台词"])

    music = sample_media["music"]
    r = client.post(f"/api/projects/{pid}/finish", json={"ep": 1, "music": str(music)})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    did = data["delivery_id"]
    assert data["music_missing"] is False
    files = data["files"]
    by_tier = {f["tier"]: f for f in files}
    assert list(by_tier) == ["1x", "1.25x", "1x_music", "1.25x_music"]
    assert data["report"]["tiers"] == ["1x", "1.25x", "1x_music", "1.25x_music"]
    assert data["report"]["music"]["applied"] is True
    assert data["report"]["music"]["found"] is True
    assert data["report"]["music"]["path"] == str(music.resolve())

    # 四档均为 360x240、32k 立体声、24fps；时长符合 4.0 / 3.2
    for tier in ("1x", "1.25x", "1x_music", "1.25x_music"):
        f = by_tier[tier]
        assert Path(f["path"]).is_file() and f["rel_path"].startswith("05_finish/ep01/")
        info = _assert_av_format(Path(f["path"]), width=360, height=240)
        expected = 4.0 if tier.startswith("1x") else 3.2
        assert abs(info["duration"] - expected) <= 0.3, (tier, info["duration"])
    # 1x_配乐 视频流 MD5 == 1x（-c:v copy）
    md5_1x = finish_mod._video_stream_md5(FFMPEG, Path(by_tier["1x"]["path"]))
    md5_1x_music = finish_mod._video_stream_md5(FFMPEG, Path(by_tier["1x_music"]["path"]))
    assert md5_1x and md5_1x == md5_1x_music
    assert abs(by_tier["1.25x_music"]["duration_sec"] - by_tier["1x_music"]["duration_sec"] / 1.25) <= 0.3

    # meta.dialogue 字幕：cues=2，逐字且剥离 [中文]/[旁白]
    subs = data["subtitles"]
    assert subs["cues"] == 2 and subs["verbatim"] is True
    srt_text = Path(subs["srt_path"]).read_text(encoding="utf-8")
    assert "第一句旁白" in srt_text and "第二句台词" in srt_text
    assert "[中文]" not in srt_text and "[旁白]" not in srt_text
    parsed = finish_mod.parse_srt(srt_text)
    assert parsed["errors"] == [] and [c["text"] for c in parsed["cues"]] == ["第一句旁白", "第二句台词"]

    # 验收：四档 + 配乐 MD5 通过
    v = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
    assert v["ok"] is True, [c for c in v["checks"] if not c["ok"]]
    cm = _checks_by_name(v)
    assert cm["music_tiers"]["ok"] is True and "四档" in cm["music_tiers"]["detail"]
    assert cm["tiers_complete"]["ok"] is True and "四档" in cm["tiers_complete"]["detail"]
    assert cm["audio_32k_stereo"]["ok"] is True

    # 第二次（confirm）：music 指向不存在文件 + subtitles=false → 两档降级、不烧录、不假成功
    old_paths = [Path(f["path"]) for f in files]
    r = client.post(f"/api/projects/{pid}/finish", json={
        "confirm": True, "music": "definitely-missing-music-xyz.m4a", "subtitles": False,
    })
    assert r.status_code == 200, r.text
    data2 = r.json()["data"]
    did2 = data2["delivery_id"]
    assert did2 != did
    assert [f["tier"] for f in data2["files"]] == ["1x", "1.25x"]
    assert data2["music_missing"] is True
    assert data2["report"]["music"]["found"] is False and data2["report"]["music"]["applied"] is False
    assert any("配乐文件不存在" in w for w in data2["report"]["warnings"])
    subs2 = data2["subtitles"]
    assert subs2["cues"] == 2 and subs2["burned"] is False
    assert subs2["requested"] is False
    assert "subtitles=false" in (subs2["warning"] or "")
    assert Path(subs2["srt_path"]).is_file()
    assert all(p.is_file() for p in old_paths), "四档旧版文件必须保留"
    # 降级两档仍可验收（按请求不烧录 → subtitles_burned 通过）
    v2 = client.post(f"/api/projects/{pid}/finish/validate", json={"ep": 1}).json()["data"]
    assert v2["ok"] is True, [c for c in v2["checks"] if not c["ok"]]
    cm2 = _checks_by_name(v2)
    assert cm2["tiers_complete"]["ok"] is True and "两档" in cm2["tiers_complete"]["detail"]
    assert cm2["subtitles_burned"]["ok"] is True and "subtitles=false" in cm2["subtitles_burned"]["detail"]
    assert any("配乐文件不存在" in w for w in v2["warnings"])
    # 新旧两版都在
    g = client.get(f"/api/projects/{pid}/finish", params={"ep": 1}).json()["data"]
    assert g["available"] is True and {d["delivery_id"] for d in g["deliveries"]} == {did, did2}


# ================================================================ no fake success: burn fallback
@requires_ffmpeg
def test_finish_burn_failure_is_reported_not_faked(client, manju_env, sample_media, monkeypatch):
    """libass 不可用 / 烧录失败：仍出片、仍 200，但必须 burned=false + 原因，validate 判 FAIL。"""
    st, _token = manju_env
    pid = _new_project(client, segs=1, title="烧录降级项目")
    segs = _attach_clips(st, pid, [sample_media["av"]])
    _set_prompt(st, segs[0]["id"], "<d>[中文] 降级测试</d>")

    # 1) 模拟 ffmpeg 无 libass subtitles 滤镜
    monkeypatch.setattr(finish_mod, "ffmpeg_has_filter", lambda *a, **k: False)
    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["subtitles"]["burned"] is False
    assert data["subtitles"]["font"] is None
    assert "libass" in (data["subtitles"]["warning"] or "")
    assert any("libass" in w for w in data["report"]["warnings"])
    srt_path = Path(data["subtitles"]["srt_path"])
    assert srt_path.is_file() and "降级测试" in srt_path.read_text(encoding="utf-8")
    assert [f["tier"] for f in data["files"]] == ["1x", "1.25x"]
    for f in data["files"]:
        _assert_av_format(Path(f["path"]), width=320, height=180)

    v = client.post(f"/api/projects/{pid}/finish/validate",
                    json={"delivery_id": data["delivery_id"]}).json()["data"]
    assert v["ok"] is False
    cm = _checks_by_name(v)
    assert cm["subtitles_burned"]["ok"] is False
    assert "burned=false" in cm["subtitles_burned"]["detail"]
    assert any("硬字幕未烧录" in w for w in v["warnings"])
    # 诚实标注：其余成片项仍通过（不连坐、不假成功）
    for name in ("files_exist", "tiers_complete", "video_format", "audio_32k_stereo",
                 "duration_1x", "ratio_125", "srt_format", "srt_timeline",
                 "srt_verbatim", "srt_matches_report", "decode_clean"):
        assert cm[name]["ok"] is True, (name, cm[name])

    # 2) libass 存在但带字幕滤镜的 1x 渲染失败 → 回退无字幕成片，burned=false + 失败原因
    monkeypatch.setattr(finish_mod, "ffmpeg_has_filter", lambda *a, **k: True)
    real_render = finish_mod._render_1x
    calls = {"n": 0}

    def flaky_render(st_, sources, canvas, run_dir, out_path, sub_filter):
        if sub_filter is not None:
            calls["n"] += 1
            return 1, "", "simulated libass failure: cannot open font"
        return real_render(st_, sources, canvas, run_dir, out_path, sub_filter)

    monkeypatch.setattr(finish_mod, "_render_1x", flaky_render)
    r = client.post(f"/api/projects/{pid}/finish", json={"confirm": True})
    assert r.status_code == 200, r.text
    data2 = r.json()["data"]
    assert calls["n"] == 1  # 先尝试烧录，失败后回退
    assert data2["subtitles"]["burned"] is False
    w2 = data2["subtitles"]["warning"] or ""
    assert "硬字幕烧录失败" in w2 and "simulated libass failure" in w2
    assert any("硬字幕烧录失败" in w for w in data2["report"]["warnings"])
    assert data2["subtitles"]["cues"] == 1 and data2["subtitles"]["verbatim"] is True
    assert [f["tier"] for f in data2["files"]] == ["1x", "1.25x"]
    for f in data2["files"]:
        assert Path(f["path"]).is_file()
        _assert_av_format(Path(f["path"]), width=320, height=180)
    v2 = client.post(f"/api/projects/{pid}/finish/validate",
                     json={"delivery_id": data2["delivery_id"]}).json()["data"]
    assert v2["ok"] is False
    assert _checks_by_name(v2)["subtitles_burned"]["ok"] is False


def test_finish_cards_template_and_raw_semantics(client, manju_env, sample_media, tmp_path):
    """FT-CARDS-HARDSUB really overlays this episode's cards; FT-RAW strips subtitles/music/cards."""
    st, _token = manju_env
    pid = _new_project(client, segs=2, title="卡片成片测试")
    segs = _attach_clips(st, pid, [sample_media["av"], sample_media["av"]])
    _set_prompt(st, segs[0]["id"], "【整体】<d>[中文] 卡片成片第一段</d>", version=1, select=True)
    _set_prompt(st, segs[1]["id"], "【整体】<d>[中文] 卡片成片第二段</d>", version=1, select=True)

    card_doc = {
        "schema_version": 1,
        "ep": 1,
        "canvas": [320, 180],
        "pad": 8,
        "cards": [{
            "id": "card_test",
            "kind": "text",
            "title": "",
            "text": "卡片",
            "start": 0.5,
            "end": 2.5,
            "anchor": {"x": 40, "y": 40},
            "size": [180, 70],
            "style": {
                "font": "Microsoft YaHei",
                "font_size": 28,
                "color": "#FFFFFF",
                "background": "#FF00FF",
                "border_radius": 8,
                "padding": 8,
                "align": "left",
            },
            "fade": {"in": 0.0, "out": 0.0},
            "visible": True,
        }],
    }
    saved = client.put(f"/api/projects/{pid}/cards", json={"ep": 1, "doc": card_doc})
    assert saved.status_code == 200, saved.text

    r = client.post(f"/api/projects/{pid}/finish", json={
        "template": "FT-CARDS-HARDSUB", "subtitles": False,
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    cards = data["cards"]
    assert cards["requested"] is True and cards["applied"] is True
    assert cards["version"] == 1 and cards["count"] == 1
    assert len(cards["cards"]) == 1
    assert Path(data["report"]["cards"]["cards"][0]["png_rel"]).name.startswith("card_")
    assert data["report"]["pipeline"].count("cards") == 1
    assert data["report"]["pipeline"].count("no_cards") == 0
    assert [f["tier"] for f in data["files"]] == ["1x", "1.25x"]

    # The finish read API (used by the FinishPage) must expose the same card
    # summary; otherwise the UI cannot tell that cards were actually burned.
    fetched = client.get(f"/api/projects/{pid}/finish?ep=1")
    assert fetched.status_code == 200, fetched.text
    latest = fetched.json()["data"]["latest"]
    assert latest["template"] == "FT-CARDS-HARDSUB"
    assert latest["cards"]["applied"] is True
    assert latest["cards"]["count"] == 1

    # Real frame check: the card background is opaque magenta at (200,80) while
    # the card is active.  A successful ffmpeg overlay is not a fake claim.
    one_x = next(f for f in data["files"] if f["tier"] == "1x")
    frame = tmp_path / "card_frame.png"
    _run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
          "-ss", "1.0", "-i", one_x["path"], "-frames:v", "1", str(frame)])
    from PIL import Image
    rgb = Image.open(frame).convert("RGB").getpixel((200, 80))
    assert rgb[0] > 200 and rgb[2] > 200 and rgb[1] < 80, f"卡片未叠加，像素={rgb}"

    # FT-RAW must not burn subtitles, overlay cards, or apply music even if the
    # caller checked subtitles and passed a music path.
    raw = client.post(f"/api/projects/{pid}/finish", json={
        "template": "FT-RAW",
        "subtitles": True,
        "music": str(sample_media["music"]),
        "confirm": True,
    })
    assert raw.status_code == 200, raw.text
    raw_data = raw.json()["data"]
    assert raw_data["template"] == "FT-RAW" and raw_data["status"] == "succeeded"
    assert [f["tier"] for f in raw_data["files"]] == ["1x", "1.25x"]
    assert raw_data["subtitles"]["requested"] is False
    assert raw_data["subtitles"]["burned"] is False
    assert raw_data["music_missing"] is True
    assert raw_data["report"]["music"]["applied"] is False
    assert raw_data["cards"]["requested"] is False and raw_data["cards"]["applied"] is False
    assert any("FT-RAW" in w and "配乐" in w for w in raw_data["warnings"])
    assert "cards" not in raw_data["report"]["pipeline"]
    # The raw delivery's subtitle cues are still recorded for reference, but no
    # hard-sub filter reached the encoded video.
    assert raw_data["report"]["subtitles"]["burned"] is False


def test_finish_chunked_long_episode_concat(client, manju_env, sample_media, monkeypatch):
    """Long-form stitching: render in chunks of 2, then losslessly concat.

    Forces the chunk path (``FINISH_CHUNK_SEGMENTS``=2) on a 6-segment / 12s
    episode, verifying the 1x duration/format, chunk files, cue time shifting,
    and the 1.25x tier produced from the concatenated 1x.
    """
    st, _token = manju_env
    monkeypatch.setattr(finish_mod, "FINISH_CHUNK_SEGMENTS", 2)
    n = 6
    pid = _new_project(client, segs=n, title="分块拼接测试")
    segs = _attach_clips(st, pid, [sample_media["av"]] * n)
    for i, seg in enumerate(segs, 1):
        _set_prompt(st, seg["id"], f"<d>[中文] 第{i}句台词</d>")
        _set_dialogue_meta(st, seg["id"], [f"第{i}句台词"])

    r = client.post(f"/api/projects/{pid}/finish", json={})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    by_tier = {f["tier"]: f for f in data["files"]}
    assert [f["tier"] for f in data["files"]] == ["1x", "1.25x"]

    info_1x = _assert_av_format(Path(by_tier["1x"]["path"]), width=320, height=180)
    assert abs(info_1x["duration"] - 12.0) <= 0.5, info_1x
    info_125 = _assert_av_format(Path(by_tier["1.25x"]["path"]), width=320, height=180)
    assert abs(info_125["duration"] - 12.0 / 1.25) <= 0.5, info_125

    outdir = Path(by_tier["1x"]["path"]).parent
    chunks = sorted(p.name for p in outdir.glob("_chunk_*.mp4"))
    assert chunks == [f"_chunk_{i:03d}.mp4" for i in range(1, 4)], chunks
    assert (outdir / "_concat_1x.txt").is_file()
    # per-chunk subtitles exist and are time-shifted within each chunk
    chunk_srts = sorted(outdir.glob("subtitles_chunk_*.srt"))
    assert len(chunk_srts) == 3

    subs = data["subtitles"]
    assert subs["cues"] == n
    parsed = finish_mod.parse_srt((outdir / "subtitles.srt").read_text(encoding="utf-8"))
    assert parsed["errors"] == [] and parsed["count"] == n
    assert [c["text"] for c in parsed["cues"]] == [f"第{i}句台词" for i in range(1, n + 1)]
    for i, srt_path in enumerate(chunk_srts, 1):
        cps = finish_mod.parse_srt(srt_path.read_text(encoding="utf-8"))
        assert cps["errors"] == []
        # each chunk is 2 segments = 4s, and cues stay inside that local window
        assert all(0 <= c["start"] and c["end"] <= 4.05 for c in cps["cues"]), cps
