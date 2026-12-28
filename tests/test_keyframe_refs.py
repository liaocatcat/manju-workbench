"""Per-segment keyframe reference picker + explicit refs in planning.

The picker is the backend contract for the AssetsPage 「参考图」 modal: users can
check several project assets, order them (first = image_1/base) and fall back to
the automatic shot-matching defaults.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from app.core import stages
from app.errors import ManjuError


def _setup_project(client, st):
    r = client.post("/api/projects", json={
        "title": "关键帧多参考图", "template": "T-PROJ-REAL-A-DRAMA",
        "episodes": 1, "segments_per_episode": 1,
    })
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    sid = seg["id"]
    r = client.patch(f"/api/segments/{sid}", json={
        "title": "流火逐月",
        "notes": "夜，废营上空高速追击。玄甲俯冲斩击，连斩三刀。",
    })
    assert r.status_code == 200, r.text

    root = Path(st.projects_dir) / pid
    root.mkdir(parents=True, exist_ok=True)
    created: dict[str, str] = {}
    for kind, name in (("env", "将作监废营"), ("char", "玄甲"), ("char", "沈青雪"), ("char", "玄鸦使者")):
        a = client.post(f"/api/projects/{pid}/assets", json={
            "kind": kind, "name": name,
            "role": "landscape" if kind == "env" else "portrait",
        })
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
                (vid, aid, 1, "test", "qwen_edit", "c1", "portrait", "", "", "{}", "", str(img),
                 f"sha-{name}", "selected", 1, now),
            )
            conn.execute("UPDATE assets SET selected_version_id=? WHERE id=?", (vid, aid))
        conn.commit()
    finally:
        conn.close()
    return pid, sid, created


def _names(refs):
    return [Path(x).stem for x in refs]


def test_picker_defaults_and_explicit_order_flow_through_planner(client, reg, manju_env):
    st, _token = manju_env
    pid, sid, ids = _setup_project(client, st)

    # 1) Default: picker and planner agree on the auto shot-matched selection.
    r = client.get(f"/api/segments/{sid}/keyframe-refs")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["stored_refs"] == []
    assert data["effective_refs"] == data["auto_refs"] == [ids["将作监废营"], ids["玄甲"]]
    assert data["base_role"] == "scene_board"
    assert data["refs_max"] >= 2
    assert data["engine"] == "qwen_edit" and data["refs_mode"] == "i2i"
    assert data["placeholder_style"] == "qwen"
    assert [p["token"] for p in data["placeholders"]] == ["<image1>", "<image2>"]
    assert data["prompt_source"] == "auto"
    assert data["prompt"].startswith("<image1> 作为画面参考。") and stages.KEYFRAME_SINGLE_FRAME_MARKER in data["prompt"]
    by_id = {it["id"]: it for it in data["items"]}
    assert by_id[ids["将作监废营"]]["checked"] is True
    assert by_id[ids["将作监废营"]]["order"] == 1
    assert by_id[ids["将作监废营"]]["is_base"] is True
    assert by_id[ids["玄甲"]]["order"] == 2
    # An unrelated character is shown but not auto-selected; it is selectable.
    assert by_id[ids["玄鸦使者"]]["available"] is True
    assert by_id[ids["玄鸦使者"]]["checked"] is False

    # The current unified prompt is reflected in the picker's auto defaults
    # and shown verbatim as the editor's final prompt, matching planner priority.
    unified = "夜，废营上空高速追击。玄鸦使者俯冲斩击，连斩三刀。"
    with_prompt = client.get(
        f"/api/segments/{sid}/keyframe-refs",
        params={"prompt": unified},
    ).json()["data"]
    assert ids["玄鸦使者"] in with_prompt["auto_refs"]
    assert with_prompt["effective_refs"] == with_prompt["auto_refs"]
    assert with_prompt["prompt"] == unified
    assert with_prompt["prompt_source"] == "unified"

    # 2) Explicit order: first ref decides base role, even when it's a character.
    r = client.patch(f"/api/segments/{sid}", json={
        "keyframe_refs": [ids["沈青雪"], ids["玄甲"], ids["将作监废营"]],
    })
    assert r.status_code == 200, r.text
    assert "keyframe_refs" in r.json()["data"]["updated"]
    seg_row = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg_row["keyframe_refs"] == [ids["沈青雪"], ids["玄甲"], ids["将作监废营"]]

    r = client.get(f"/api/segments/{sid}/keyframe-refs")
    data = r.json()["data"]
    assert data["stored_refs"] == [ids["沈青雪"], ids["玄甲"], ids["将作监废营"]]
    assert data["effective_refs"] == [ids["沈青雪"], ids["玄甲"], ids["将作监废营"]]
    assert data["base_role"] == "character_sheet"
    assert data["auto_base_role"] == "scene_board"
    assert [p["token"] for p in data["placeholders"]] == ["<image1>", "<image2>", "<image3>"]
    assert [p["asset_id"] for p in data["placeholders"]] == [ids["沈青雪"], ids["玄甲"], ids["将作监废营"]]

    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    p = specs[0]["params"]
    assert _names(p["refs"]) == ["沈青雪", "玄甲", "将作监废营"]
    assert p["base_role"] == "character_sheet"
    assert p["mode"] == "i2i"

    # 3) An explicit env-first list restores scene_board as the base role.
    client.patch(f"/api/segments/{sid}", json={
        "keyframe_refs": [ids["将作监废营"], ids["玄鸦使者"]],
    })
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    p = specs[0]["params"]
    assert _names(p["refs"]) == ["将作监废营", "玄鸦使者"]
    assert p["base_role"] == "scene_board"

    # 4) Empty list clears the per-segment override and returns to auto selection.
    r = client.patch(f"/api/segments/{sid}", json={"keyframe_refs": []})
    assert r.status_code == 200, r.text
    assert "keyframe_refs" in r.json()["data"]["updated"]
    seg_row = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg_row["keyframe_refs"] == []
    data = client.get(f"/api/segments/{sid}/keyframe-refs").json()["data"]
    assert data["stored_refs"] == []
    assert data["effective_refs"] == data["auto_refs"]
    assert data["base_role"] == "scene_board"
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    assert _names(specs[0]["params"]["refs"]) == ["将作监废营", "玄甲"]


def test_final_prompt_is_submitted_verbatim_with_ref_placeholders(client, reg, manju_env):
    st, _token = manju_env
    pid, sid, ids = _setup_project(client, st)
    client.patch(f"/api/segments/{sid}", json={
        "keyframe_refs": [ids["沈青雪"], ids["玄甲"]],
    })

    # Stored/edited prompt: exact text wins, no guard and no generated prefix.
    final = "把 <image1> 里的角色放进 <image2> 的场景，保持脸型、服装与构图不变。"
    r = client.patch(f"/api/segments/{sid}", json={"keyframe_prompt": final})
    assert r.status_code == 200, r.text

    data = client.get(f"/api/segments/{sid}/keyframe-refs", params={"mode": "i2i"}).json()["data"]
    assert data["prompt"] == final
    assert data["prompt_source"] == "stored"
    assert [p["token"] for p in data["placeholders"]] == ["<image1>", "<image2>"]

    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    p = specs[0]["params"]
    assert p["prompt"] == final
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER not in p["prompt"]
    assert p["prompt_source"] == "explicit" and p["prompt_is_final"] is True

    # Qwen prose without any placeholder is also accepted verbatim.
    prose = "最终提示词：沈青雪站在废营前，冷光，中景，固定机位。"
    client.patch(f"/api/segments/{sid}", json={"keyframe_prompt": prose})
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    p = specs[0]["params"]
    assert p["prompt"] == prose
    assert "<image1>" not in p["prompt"] and stages.KEYFRAME_SINGLE_FRAME_MARKER not in p["prompt"]

    # Clearing the override returns to the auto final prompt (guard + placeholder).
    client.patch(f"/api/segments/{sid}", json={"keyframe_prompt": ""})
    data = client.get(f"/api/segments/{sid}/keyframe-refs", params={"mode": "i2i"}).json()["data"]
    assert data["prompt_source"] == "auto"
    assert data["prompt"].startswith("<image1> 作为画面参考。")
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in data["prompt"]

    # In t2i mode no reference image / placeholder is submitted.
    data = client.get(f"/api/segments/{sid}/keyframe-refs", params={"mode": "t2i"}).json()["data"]
    assert data["refs_mode"] == "t2i"
    assert data["placeholders"] == []
    assert data["prompt_source"] == "auto"
    assert "<image1>" not in data["prompt"]
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in data["prompt"]
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "t2i", "confirm": True},
    )
    p = specs[0]["params"]
    assert "<image1>" not in p["prompt"]
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in p["prompt"]
    assert p["prompt_source"] == "auto"


def test_video_refs_picker_auto_explicit_and_prompt_alignment(client, reg, manju_env):
    """Video reference picker: auto env+4chars, explicit order, prompt <Picture N> alignment."""
    st, _token = manju_env
    pid, sid, ids = _setup_project(client, st)
    # Add a prop asset with a selected image; auto refs intentionally exclude it.
    r = client.post(f"/api/projects/{pid}/assets", json={
        "kind": "prop", "name": "天机核", "role": "keyframe",
    })
    assert r.status_code == 201, r.text
    prop_id = r.json()["data"]["id"]
    root = Path(st.projects_dir) / pid
    img = root / "01_assets" / "seed" / "天机核.png"
    img.parent.mkdir(parents=True, exist_ok=True)
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"1" * 64)
    conn = sqlite3.connect(st.db_path)
    try:
        conn.execute(
            "INSERT INTO asset_versions(id,asset_id,version,recipe_id,engine,combo_hash,role,ward,lang,"
            "params_json,prompt_text,image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("av_prop", prop_id, 1, "test", "qwen_edit", "c1", "keyframe", "", "", "{}", "",
             str(img), "sha-prop", "selected", 1, "2026-12-25T00:00:00+08:00"),
        )
        conn.execute("UPDATE assets SET selected_version_id='av_prop' WHERE id=?", (prop_id,))
        conn.commit()
    finally:
        conn.close()

    # Auto refs: every selected asset (env → chars → props), matching prompts
    # that reference all selected assets (e.g. Picture 6/7).
    data = client.get(f"/api/segments/{sid}/video-refs").json()["data"]
    assert data["mode"] == "ref2va"
    auto = data["auto_refs"]
    assert auto[0] == ids["将作监废营"]
    assert set(auto[1:]) == {ids["玄甲"], ids["沈青雪"], ids["玄鸦使者"], prop_id}
    assert len(auto) == 5
    assert data["effective_refs"] == auto and data["explicit"] is False
    assert [p["placeholder"] for p in data["placeholders"]] == [f"<Picture {i + 1}>" for i in range(len(auto))]
    assert all(it["selectable"] for it in data["items"])
    # A video prompt version is required before planning.  Auto compile also
    # numbers every effective asset (prop = Picture 5 here).
    r = client.post(f"/api/projects/{pid}/prompts/compile", json={"ep": 1, "segs": [1]})
    assert r.status_code in (200, 201), r.text
    auto_prompt = client.get(f"/api/segments/{sid}/prompts").json()["data"]["items"][0]["prompt_text"]
    assert "<Picture 5> 中的天机核" in auto_prompt

    # Explicit order: char -> env -> prop.  Plan uploads exactly this order.
    order = [ids["玄甲"], ids["将作监废营"], prop_id]
    r = client.put(f"/api/segments/{sid}/video-refs", json={"refs": order})
    assert r.status_code == 200, r.text
    saved = r.json()["data"]
    assert saved["explicit"] is True and saved["effective_refs"] == order
    assert saved["stored_refs"] == order
    specs, _plan = stages.plan_video_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "ref2va"})
    assert _names(specs[0]["params"]["refs"]) == ["玄甲", "将作监废营", "天机核"]
    assert specs[0]["params"]["video_refs_explicit"] is True
    assert specs[0]["params"]["video_refs_tokens"] == order

    # Recompile prompt: <Picture N> numbering follows the explicit order.
    r = client.post(f"/api/projects/{pid}/prompts/compile", json={"ep": 1, "segs": [1], "force": True})
    assert r.status_code in (200, 201), r.text
    prompt = client.get(f"/api/segments/{sid}/prompts").json()["data"]["items"][0]["prompt_text"]
    assert "<Picture 1> 中的玄甲" in prompt
    assert "<Picture 2> 中的将作监废营" in prompt
    assert "<Picture 3> 中的天机核" in prompt
    assert "<Picture 4>" not in prompt

    # Invalid token rejected; auto reset clears the override.
    r = client.put(f"/api/segments/{sid}/video-refs", json={"refs": ["a_missing"]})
    assert r.status_code == 422, r.text
    r = client.put(f"/api/segments/{sid}/video-refs", json={"auto": True})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["explicit"] is False
    assert r.json()["data"]["effective_refs"] == auto
    specs, _plan = stages.plan_video_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "ref2va"})
    spec_names = _names(specs[0]["params"]["refs"])
    assert spec_names[0] == "将作监废营"
    assert set(spec_names[1:]) == {"玄甲", "沈青雪", "玄鸦使者", "天机核"}


def test_h3_style_placeholders_and_auto_prompt():
    seg = {"title": "特写", "notes": "林夏侧脸特写，窗外冷光。"}
    refs = [{"id": "a1", "kind": "char", "name": "林夏", "path": "lin.png"}]
    assert stages._keyframe_placeholder_style("h3img_edit", None) == "h3"
    assert stages._keyframe_placeholder_token("h3", 2) == "<Picture 2>"
    prompt = stages._keyframe_auto_final_prompt(
        seg, 1, engine="h3img_edit", image_mode="i2i", refs_assets=refs,
        workflow=None, workflow_images=[],
    )
    assert prompt.startswith("<Picture 1> 作为被编辑底图。")
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in prompt
    # H3 requires <Picture 1>; validate_picture_refs catches out-of-range tags.
    from app.adapters.comfy.graphs.base import GraphValidationError, validate_picture_refs
    with pytest.raises(GraphValidationError):
        validate_picture_refs("<Picture 3> 的角色", 1)
    assert 1 in validate_picture_refs("<Picture 1> 的角色", 1)["tags"]
    # Final (explicit) H3 prompt is rejected when the edit target is not named.
    with pytest.raises(ManjuError) as exc:
        stages._validate_keyframe_final_prompt(
            "把人物换成红衣，保持构图。", engine="h3img_edit", refs_count=1, workflow=None, ep=1, seg=2,
        )
    assert exc.value.code == "E_VALIDATION" and "<Picture 1>" in exc.value.message
    stages._validate_keyframe_final_prompt(
        "<Picture 1> 里的人物换成红衣，保持构图。", engine="h3img_edit", refs_count=1, workflow=None,
    )


def test_picker_reports_invalid_saved_refs_and_planner_blocks(client, reg, manju_env):
    st, _token = manju_env
    pid, sid, _ids = _setup_project(client, st)
    r = client.patch(f"/api/segments/{sid}", json={"keyframe_refs": ["as_missing"]})
    assert r.status_code == 200, r.text

    data = client.get(f"/api/segments/{sid}/keyframe-refs").json()["data"]
    assert data["stored_refs"] == ["as_missing"]
    assert data["effective_refs"] == data["auto_refs"]
    assert data["warnings"] and "as_missing" in data["warnings"][0]

    with pytest.raises(ManjuError) as exc:
        stages.plan_keyframe_jobs(reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True})
    assert exc.value.code == "E_VALIDATION"
    assert "as_missing" in exc.value.message


def test_workflow_refs_are_capped_to_image_slots_and_respect_order(client, reg, manju_env):
    st, _token = manju_env
    pid, sid, ids = _setup_project(client, st)
    graph = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "dream.safetensors"}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "a red fox in snow", "clip": ["1", 1]}},
        "3": {"class_type": "LoadImage", "inputs": {"image": "ref_a.png"}},
        "4": {"class_type": "LoadImage", "inputs": {"image": ""}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "height": 768, "batch_size": 1}},
        "6": {"class_type": "KSampler", "inputs": {
            "seed": 42, "steps": 20, "cfg": 7.5, "sampler_name": "euler", "scheduler": "simple",
            "denoise": 1, "model": ["1", 0], "positive": ["2", 0], "negative": ["2", 0], "latent_image": ["5", 0],
        }},
        "7": {"class_type": "VAEDecode", "inputs": {"samples": ["6", 0], "vae": ["1", 2]}},
        "8": {"class_type": "SaveImage", "inputs": {"images": ["7", 0], "filename_prefix": "wf/kf"}},
    }
    r = client.post("/api/workflows/import", json={"json": graph, "name": "双图工作流", "kind_hint": "image"})
    assert r.status_code == 201, r.text
    wf_id = r.json()["data"]["workflow"]["id"]

    # The workflow has exactly two image_* slots → only two refs are planned,
    # even though the project has four selected asset images.
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "auto", "workflow_id": wf_id, "confirm": True},
    )
    p = specs[0]["params"]
    assert p["engine"] == "workflow"
    assert p["mode"] == "i2i"
    assert _names(p["refs"]) == ["将作监废营", "沈青雪"]
    assert set(p["workflow_images"]) == {"image_1", "image_2"}
    assert Path(p["workflow_images"]["image_1"]).stem == "将作监废营"
    assert Path(p["workflow_images"]["image_2"]).stem == "沈青雪"
    assert p["base_role"] == "scene_board"

    # Explicit order wins: first two refs map to image_1/image_2; the third is
    # dropped because the workflow cannot consume it, and base follows image_1.
    client.patch(f"/api/segments/{sid}", json={
        "keyframe_refs": [ids["玄甲"], ids["玄鸦使者"], ids["将作监废营"]],
    })
    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "workflow_id": wf_id, "confirm": True},
    )
    p = specs[0]["params"]
    assert _names(p["refs"]) == ["玄甲", "玄鸦使者"]
    assert Path(p["workflow_images"]["image_1"]).stem == "玄甲"
    assert Path(p["workflow_images"]["image_2"]).stem == "玄鸦使者"
    assert p["base_role"] == "character_sheet"
    assert p["prompt"].startswith("<Picture 1> 作为画面参考。")
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in p["prompt"]

    # The picker mirrors the same slot cap, and t2i shows no auto refs.
    data = client.get(f"/api/segments/{sid}/keyframe-refs", params={"mode": "i2i", "workflow_id": wf_id}).json()["data"]
    assert data["workflow_image_slots"] == 2
    assert data["effective_refs"] == [ids["玄甲"], ids["玄鸦使者"]]
    assert data["auto_refs"] == [ids["将作监废营"], ids["沈青雪"]]
    assert data["engine"] == "workflow" and data["refs_mode"] == "i2i"
    assert data["placeholder_style"] == "h3"
    assert [p["token"] for p in data["placeholders"]] == ["<Picture 1>", "<Picture 2>"]
    assert data["prompt_source"] == "auto"
    assert data["prompt"].startswith("<Picture 1> 作为画面参考。")
    t2i = client.get(f"/api/segments/{sid}/keyframe-refs", params={"mode": "t2i", "workflow_id": wf_id}).json()["data"]
    assert t2i["auto_refs"] == []
    assert t2i["auto_base_role"] == "t2i_fallback"
    assert t2i["refs_mode"] == "t2i" and t2i["placeholders"] == []
    assert "<Picture 1>" not in t2i["prompt"]
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in t2i["prompt"]


def test_picker_dedupes_and_caps_explicit_refs(client, reg, manju_env):
    st, _token = manju_env
    pid, sid, ids = _setup_project(client, st)
    # Duplicate ids collapse; order is preserved.
    r = client.patch(f"/api/segments/{sid}", json={
        "keyframe_refs": [ids["玄甲"], ids["玄甲"], ids["将作监废营"]],
    })
    assert r.status_code == 200, r.text
    seg_row = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg_row["keyframe_refs"] == [ids["玄甲"], ids["将作监废营"]]

    specs, _plan = stages.plan_keyframe_jobs(
        reg, st, pid, {"ep": 1, "segs": [1], "mode": "i2i", "confirm": True},
    )
    assert _names(specs[0]["params"]["refs"]) == ["玄甲", "将作监废营"]
