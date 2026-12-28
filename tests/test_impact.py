from __future__ import annotations

import copy

from app.core.impact import changed_groups, compute_impact, segments_in_scope

SEGS = [{"ep": 1, "seg": i} for i in range(1, 5)] + [{"ep": 2, "seg": i} for i in range(1, 5)]


def _plan(seg, *, video_steps=8, style="d25_c", finish_speed=1.25, rating="sfw"):
    return {
        "ep": seg["ep"], "seg": seg["seg"],
        "plan": {
            "style": style, "content_rating": rating, "profile": "red",
            "motion": "dialogue", "aspect": "9:16", "fps": 24, "segment_seconds": 8,
            "mode": "ref2va", "playback_rate": 1.0, "toolchain": "comfy",
            "image": {"base": "red", "steps": 18},
            "video": {"base": "cob", "steps": video_steps},
            "keyframe": {"engine": "qwen_edit"},
            "finish": {"speedup": finish_speed},
            "refmods": [],
        },
    }


def _pair(seg, **after):
    return [_plan(seg)], [_plan(seg, **after)]


def test_changed_groups_classification():
    a = _plan({"ep": 1, "seg": 1})["plan"]
    assert changed_groups(a, a) == []
    b = copy.deepcopy(a)
    b["video"]["steps"] = 10
    assert changed_groups(a, b) == ["video"]
    b = copy.deepcopy(a)
    b["style"] = "real_a"
    assert "style" in changed_groups(a, b)
    b = copy.deepcopy(a)
    b["finish"]["speedup"] = 1.0
    assert changed_groups(a, b) == ["finish"]
    b = copy.deepcopy(a)
    b["content_rating"] = "adult"
    assert changed_groups(a, b) == ["rating"]


def test_single_segment_video_change_is_local():
    before, after = _pair({"ep": 2, "seg": 2}, video_steps=10)
    res = compute_impact(before, after, scope={"kind": "segment", "ep": 2, "seg": 2}, segments=SEGS)
    assert res["changed_groups"] == ["video"]
    assert [(x["ep"], x["seg"]) for x in res["affected"]] == [(2, 2)]
    assert res["affected"][0]["stages"] == ["video", "finish"]
    assert res["requires_confirm"] is False
    assert len(res["unchanged"]) == 7
    assert res["estimated_jobs"] == {"video": 1, "finish": 1}


def test_from_segment_scope_and_confirm_threshold():
    # 2 segments affected: below auto threshold -> no confirm
    before = [_plan(s) for s in SEGS]
    after = []
    for s in SEGS:
        steps = 10 if (s["ep"] == 1 and s["seg"] >= 3) else 8
        after.append(_plan(s, video_steps=steps))
    res = compute_impact(before, after, scope={"kind": "from_segment", "ep": 1, "seg": 3}, segments=SEGS)
    assert [(x["ep"], x["seg"]) for x in res["affected"]] == [(1, 3), (1, 4)]
    assert res["requires_confirm"] is False

    # 4 segments affected: over AUTO_CONFIRM_MAX_SEGS=3 -> confirm
    after = []
    for s in SEGS:
        steps = 10 if (s["ep"] == 1 and s["seg"] >= 1) else 8
        after.append(_plan(s, video_steps=steps))
    res = compute_impact(before, after, scope={"kind": "from_segment", "ep": 1, "seg": 1}, segments=SEGS)
    assert len(res["affected"]) == 4
    assert res["requires_confirm"] is True
    assert any("超过自动上限" in r for r in res["confirm_reasons"])


def test_style_change_always_requires_confirm():
    before = [_plan(s) for s in SEGS]
    after = [_plan(s, style="real_a") for s in SEGS]
    res = compute_impact(before, after, scope={"kind": "episode", "ep": 1}, segments=SEGS)
    # scope only covers ep1, but changed_groups scans all plans
    assert res["changed_groups"] == ["style"]
    assert res["requires_confirm"] is True
    assert any("换画风" in r for r in res["confirm_reasons"])
    assert all(x["ep"] == 1 for x in res["affected"])


def test_finish_only_change():
    before = [_plan(s) for s in SEGS]
    after = [_plan(s, finish_speed=1.0) for s in SEGS]
    res = compute_impact(before, after, scope={"kind": "project"}, segments=SEGS)
    assert res["changed_groups"] == ["finish"]
    assert res["affected"][0]["stages"] == ["finish"]
    assert res["requires_confirm"] is True  # project scope + any change


def test_apply_to_future_marks_all_unchanged():
    before = [_plan(s) for s in SEGS]
    after = [_plan(s, video_steps=10) for s in SEGS]
    res = compute_impact(before, after, scope={"kind": "project"}, segments=SEGS, apply_to="future")
    assert res["affected"] == []
    assert len(res["unchanged"]) == len(SEGS)
    assert res["requires_confirm"] is True  # still reports the global change
    assert res["estimated_total_jobs"] == 0


def test_scope_filtering():
    assert len(segments_in_scope(SEGS, {"kind": "project"})) == 8
    assert len(segments_in_scope(SEGS, {"kind": "episode", "ep": 2})) == 4
    assert len(segments_in_scope(SEGS, {"kind": "episode_range", "ep_from": 1, "ep_to": 2})) == 8
    assert len(segments_in_scope(SEGS, {"kind": "from_segment", "ep": 1, "seg": 3})) == 2
    assert len(segments_in_scope(SEGS, {"kind": "segment", "ep": 2, "seg": 1})) == 1
