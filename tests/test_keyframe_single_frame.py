"""Keyframe single-frame guard: prompt spec + shot-relevant reference selection.

Qwen/H3 image edit was turning multi-event action prompts (or a full-project
asset dump) into a vertical triptych. A keyframe must always be one frame.
"""
from __future__ import annotations

import json

from app.core import stages


ENV = {"id": "env1", "kind": "env", "name": "将作监废营", "path": "env.png", "sha256": "s-env"}
SHEN = {"id": "c1", "kind": "char", "name": "沈青雪", "path": "shen.png", "sha256": "s-1"}
XUAN = {"id": "c2", "kind": "char", "name": "玄甲", "path": "xuan.png", "sha256": "s-2"}
CROW = {"id": "c3", "kind": "char", "name": "玄鸦使者", "path": "crow.png", "sha256": "s-3"}
QIN = {"id": "c4", "kind": "char", "name": "秦九霄", "path": "qin.png", "sha256": "s-4"}
FEI = {"id": "c5", "kind": "char", "name": "飞廉", "path": "fei.png", "sha256": "s-5"}
CORE = {"id": "p1", "kind": "prop", "name": "天机核", "path": "core.png", "sha256": "s-p"}
ASSETS = [SHEN, XUAN, CROW, QIN, FEI, ENV, CORE]


def _names(assets):
    return [a["name"] for a in assets]


def test_single_frame_guard_appended_once_and_preserves_prompt():
    base = "流火逐月。夜，废营上空高速追击，玄甲俯冲斩击，连斩三刀。"
    guarded = stages._append_keyframe_single_frame_guard(base)
    assert base in guarded
    assert guarded.startswith(stages.KEYFRAME_SINGLE_FRAME_PREFIX)
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in guarded
    for term in ("禁止分镜", "多格漫画", "三联画", "上下拼接", "拼图", "时间序列", "单帧输出"):
        assert term in guarded
    # Idempotent: saving/reusing an already guarded prompt must not stack it.
    assert stages._append_keyframe_single_frame_guard(guarded) == guarded


def test_action_shot_only_uses_environment_and_mentioned_character():
    text = "流火逐月。夜，废营上空高速追击，云层被尾焰撕开。玄甲俯冲斩击，等离子长刀划出半月形青色弧焰，连斩三刀。"
    refs, role = stages._select_keyframe_refs(ASSETS, text, chars_max=4, refs_max=9)
    assert role == "scene_board"
    assert _names(refs) == ["将作监废营", "玄甲"]
    assert "玄鸦使者" not in _names(refs)
    assert "秦九霄" not in _names(refs)


def test_voiceover_speaker_is_not_treated_as_an_on_screen_reference():
    meta = {"speaker": "秦九霄", "dialogue": ["第三式·流火逐月！"]}
    segment = {"title": "流火逐月", "notes": "夜，废营上空高速追击。玄甲俯冲斩击，连斩三刀，速度线拉满。", "meta_json": json.dumps(meta, ensure_ascii=False)}
    text = stages._keyframe_match_text(segment, "", meta)
    assert "玄甲" in text
    assert "秦九霄" not in text
    assert "流火逐月" in text


def test_closeup_keeps_only_primary_character_and_base_role():
    text = "七品够了。夜，玄甲座舱内，仪表青蓝光映脸。秦九霄面部特写，瞳孔中倒映飞廉银白身影，咬牙拉杆。"
    refs, role = stages._select_keyframe_refs(ASSETS, text, chars_max=4, refs_max=9)
    assert role == "character_sheet"
    assert _names(refs) == ["秦九霄"]
    # A close-up of 秦九霄 must not drag in the other project characters.
    assert "玄甲" not in _names(refs)
    assert "飞廉" not in _names(refs)


def test_multi_character_shot_caps_characters_and_keeps_prop():
    text = "废营对峙。夜，将作监废营：玄甲独立中央，沈青雪立于秦九霄身侧，飞廉悬停对面，腰悬天机核形玉佩。玄鸦使者不在画面。"
    refs, role = stages._select_keyframe_refs(ASSETS, text, chars_max=4, refs_max=9)
    names = _names(refs)
    assert role == "scene_board"
    assert names[0] == "将作监废营"
    assert "天机核" in names
    # Even when 5 character names appear, the recipe cap (4) is enforced.
    assert len([n for n in names if n in {"沈青雪", "玄甲", "玄鸦使者", "秦九霄", "飞廉"}]) == 4
    assert names.count("玄鸦使者") <= 1


def test_wide_two_shot_uses_scene_board_with_two_characters():
    text = "让他们来。黎明，废营尽头残垣之巅；沈青雪面部特写转两人并肩背影，与秦九霄一同面向长安城。"
    refs, role = stages._select_keyframe_refs(ASSETS, text, chars_max=4, refs_max=9)
    assert role == "scene_board"
    assert _names(refs) == ["将作监废营", "沈青雪", "秦九霄"]


def test_empty_text_falls_back_to_environment_only():
    refs, role = stages._select_keyframe_refs(ASSETS, "", chars_max=4, refs_max=9)
    assert role == "scene_board"
    # Without shot text we must not drag every character into a keyframe.
    assert _names(refs) == ["将作监废营"]


def test_refs_max_limits_selected_assets():
    refs, _role = stages._select_keyframe_refs(ASSETS, "将作监废营 沈青雪 玄甲 玄鸦使者 秦九霄 飞廉 天机核", chars_max=4, refs_max=3)
    assert len(refs) == 3
    assert refs[0]["name"] == "将作监废营"


def test_keyframe_plan_appends_guard_even_for_t2i_fallback(client, reg, manju_env):
    st, _token = manju_env
    r = client.post("/api/projects", json={
        "title": "关键帧单帧约束", "template": "T-PROJ-REAL-A-DRAMA", "episodes": 1, "segments_per_episode": 1,
    })
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "t2i", "confirm": True})
    prompt = specs[0]["params"]["prompt"]
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in prompt
    assert "禁止分镜" in prompt and "三联画" in prompt
    assert specs[0]["params"]["base_role"] == "t2i_fallback"


def test_relevant_refs_are_planned_from_segment_text(client, reg, manju_env):
    """Integration: only assets named in the shot are passed to Qwen/H3 edit."""
    import sqlite3
    from pathlib import Path

    st, _token = manju_env
    r = client.post("/api/projects", json={
        "title": "关键帧参考图选择", "template": "T-PROJ-REAL-A-DRAMA", "episodes": 1, "segments_per_episode": 1,
    })
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    sid = seg["id"]
    client.patch(f"/api/segments/{sid}", json={
        "title": "流火逐月",
        "notes": "夜，废营上空高速追击。玄甲俯冲斩击，连斩三刀。",
    })
    # Create two character assets + an unrelated third character + env; each has
    # one selected version image so _segment_media sees real files.
    root = Path(st.projects_dir) / pid
    root.mkdir(parents=True, exist_ok=True)
    created = {}
    for kind, name in (("env", "将作监废营"), ("char", "玄甲"), ("char", "沈青雪"), ("char", "玄鸦使者")):
        a = client.post(f"/api/projects/{pid}/assets", json={"kind": kind, "name": name, "role": "landscape" if kind == "env" else "portrait"})
        assert a.status_code == 201, a.text
        created[name] = a.json()["data"]["id"]
    img_dir = root / "01_assets" / "seed"
    img_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(st.db_path)
    try:
        for name, aid in created.items():
            img = img_dir / f"{name}.png"
            img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
            vid = f"av_{name}"
            now = "2026-12-25T00:00:00+08:00"
            conn.execute(
                "INSERT INTO asset_versions(id,asset_id,version,recipe_id,engine,combo_hash,role,ward,lang,"
                "params_json,prompt_text,image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (vid, aid, 1, "test", "qwen_edit", "c1", "portrait", "", "", "{}", "", str(img), f"sha-{name}", "selected", 1, now),
            )
            conn.execute("UPDATE assets SET selected_version_id=? WHERE id=?", (vid, aid))
        conn.commit()
    finally:
        conn.close()

    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True})
    p = specs[0]["params"]
    ref_names = [Path(x).stem for x in p["refs"]]
    assert ref_names == ["将作监废营", "玄甲"], ref_names
    assert p["base_role"] == "scene_board"
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in p["prompt"]
    assert "禁止分镜" in p["prompt"]

    # Forced retry must not deterministically replay the bad seed.
    specs2, _plan2 = stages.plan_keyframe_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True, "force": True})
    assert specs2[0]["params"]["seed"] != p["seed"]
