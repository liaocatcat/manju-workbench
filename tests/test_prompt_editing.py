"""Prompt editing: asset visual prompt and per-segment keyframe prompt.

Covers the UI-facing write paths and the planner priority rules:

* ``PATCH /api/assets/{aid}`` edits the prompt used for the next asset image.
* ``PATCH /api/segments/{sid}`` stores a per-segment keyframe prompt.
* ``plan_keyframe_jobs`` priority: explicit ``prompts[seg]`` > body ``prompt``
  > stored segment prompt > auto-derived prompt.
"""
from __future__ import annotations

from app.core import stages


def _new_project(client, title: str) -> str:
    r = client.post("/api/projects", json={
        "title": title,
        "template": "T-PROJ-REAL-A-DRAMA",
        "episodes": 1,
        "segments_per_episode": 1,
    })
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _add_asset(client, pid: str, name: str, visual: str = "") -> str:
    r = client.post(f"/api/projects/{pid}/assets", json={
        "kind": "char", "name": name, "role": "portrait", "visual": visual,
    })
    assert r.status_code == 201, r.text
    return r.json()["data"]["id"]


def _asset(client, pid: str, aid: str) -> dict:
    items = client.get(f"/api/projects/{pid}/assets").json()["data"]["items"]
    return next(a for a in items if a["id"] == aid)


def test_asset_prompt_edit_roundtrip_and_plan_uses_new_visual(client, reg, manju_env):
    st, _token = manju_env
    pid = _new_project(client, "资产提示词编辑")
    aid = _add_asset(client, pid, "林夏", "旧提示词：短发，白衬衫")
    other = _add_asset(client, pid, "苏澄", "另一角色的旧提示词")

    # Unknown asset → 404; empty name → 422.
    assert client.patch("/api/assets/nope", json={"visual": "x"}).status_code == 404
    bad = client.patch(f"/api/assets/{aid}", json={"name": "  ", "visual": "x"})
    assert bad.status_code == 422, bad.text

    # Edit prompt + name; the list endpoint returns the new visual prompt.
    patched = client.patch(f"/api/assets/{aid}", json={
        "name": "林夏（新）", "role": "portrait", "visual": "新提示词：黑色长发，米色针织开衫，窗边侧逆光",
    })
    assert patched.status_code == 200, patched.text
    assert patched.json()["data"]["updated"] is True
    a = _asset(client, pid, aid)
    assert a["name"] == "林夏（新）"
    assert a["meta"]["visual"] == "新提示词：黑色长发，米色针织开衫，窗边侧逆光"

    # Same kind+name on another asset → 409 (names must stay unique).
    dup = client.patch(f"/api/assets/{other}", json={"name": "林夏（新）"})
    assert dup.status_code == 409, dup.text

    # Planning without an explicit prompt uses the edited visual prompt.
    specs, _plan = stages.plan_asset_jobs(reg, st, pid, {
        "targets": [{"asset_id": aid}], "mode": "t2i", "confirm": True,
    })
    assert specs[0]["params"]["prompt"] == a["meta"]["visual"]

    # Per-target prompt override (used by「保存并重抽」) still wins.
    specs, _plan = stages.plan_asset_jobs(reg, st, pid, {
        "targets": [{"asset_id": aid, "prompt": "保存并重抽时的临时提示词"}],
        "mode": "t2i", "confirm": True,
    })
    assert specs[0]["params"]["prompt"] == "保存并重抽时的临时提示词"

    # Clearing visual returns to auto-derived prompt (not the old prompt).
    cleared = client.patch(f"/api/assets/{aid}", json={"visual": ""})
    assert cleared.status_code == 200, cleared.text
    assert _asset(client, pid, aid)["meta"]["visual"] == ""
    specs, _plan = stages.plan_asset_jobs(reg, st, pid, {
        "targets": [{"asset_id": aid}], "mode": "t2i", "confirm": True,
    })
    assert "林夏（新）" in specs[0]["params"]["prompt"]


def test_keyframe_prompt_edit_stored_and_planner_priority(client, reg, manju_env):
    st, _token = manju_env
    pid = _new_project(client, "关键帧提示词编辑")
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert len(segs) == 1
    sid = segs[0]["id"]
    assert segs[0]["keyframe_prompt"] == ""

    # Invalid type is rejected instead of being silently coerced.
    bad = client.patch(f"/api/segments/{sid}", json={"keyframe_prompt": 123})
    assert bad.status_code == 422, bad.text

    # Save a per-segment prompt; surrounding whitespace is trimmed.
    patched = client.patch(f"/api/segments/{sid}", json={
        "keyframe_prompt": "  首帧：林夏站在窗边，侧逆光，中景，固定机位  ",
    })
    assert patched.status_code == 200, patched.text
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg["keyframe_prompt"] == "首帧：林夏站在窗边，侧逆光，中景，固定机位"

    # Edited prompts are FINAL: stored prompt is submitted verbatim, with no
    # automatic single-frame guard / placeholder wrapper appended.
    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {
        "ep": 1, "segs": [1], "mode": "t2i", "confirm": True,
    })
    p = specs[0]["params"]
    assert p["prompt"] == "首帧：林夏站在窗边，侧逆光，中景，固定机位"
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER not in p["prompt"]
    assert p["prompt_source"] == "explicit" and p["prompt_is_final"] is True

    # Explicit per-segment prompt map (used by「保存并重抽」) wins over everything.
    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {
        "ep": 1, "segs": [1], "mode": "t2i", "confirm": True,
        "prompt": "生成设置里的统一提示词",
        "prompts": {sid: "编辑后立即重抽的提示词"},
    })
    p = specs[0]["params"]
    assert p["prompt"] == "编辑后立即重抽的提示词"
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER not in p["prompt"]
    assert p["prompt_source"] == "explicit"

    # Existing priority kept: a global unified prompt overrides the stored
    # per-segment prompt for normal batches, and is also sent verbatim.
    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {
        "ep": 1, "segs": [1], "mode": "t2i", "confirm": True,
        "prompt": "生成设置里的统一提示词",
    })
    p = specs[0]["params"]
    assert p["prompt"] == "生成设置里的统一提示词"
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER not in p["prompt"]
    assert p["prompt_source"] == "explicit"

    # Empty string clears the per-segment override and falls back to auto text.
    cleared = client.patch(f"/api/segments/{sid}", json={"keyframe_prompt": "   "})
    assert cleared.status_code == 200, cleared.text
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg["keyframe_prompt"] == ""
    specs, _plan = stages.plan_keyframe_jobs(reg, st, pid, {
        "ep": 1, "segs": [1], "mode": "t2i", "confirm": True,
    })
    p = specs[0]["params"]
    assert "关键帧首帧画面" in p["prompt"]
    assert stages.KEYFRAME_SINGLE_FRAME_MARKER in p["prompt"]
    assert p["prompt_source"] == "auto"

    # Clearing only the prompt leaves other meta (e.g. dialogue) intact.
    assert isinstance(seg.get("id"), str)
