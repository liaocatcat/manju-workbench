from __future__ import annotations

from app.core import resolver


def _project(**kw):
    p = {"id": "p1", "profile": "red", "content_rating": "sfw", "defaults": {},
         "policy": {}, "overrides": [], "refmod_selection": [], "adult_consent_at": None}
    p.update(kw)
    return p


def test_style_drives_recipes_when_project_has_none(reg):
    plan = resolver.resolve_plan(reg, project=_project(defaults={"style": "real_a"}),
                                 episode={"idx": 1}, segment={"idx": 4, "duration_sec": 8})
    assert plan["style"] == "real_a"
    assert plan["image_recipe"] == "R-IMG-H3-REAL"
    assert plan["video_recipe"] == "R-VID-ANY-COB"
    assert plan["sources"]["video_recipe"]["source"].startswith("style:")
    assert plan["image"]["recipe_id"] == "R-IMG-H3-REAL"
    assert plan["video"]["recipe_id"] == "R-VID-ANY-COB"


def test_project_recipe_overrides_style_preferred(reg):
    plan = resolver.resolve_plan(
        reg,
        project=_project(defaults={"style": "d25_c", "video_recipe": "R-VID-NORMAL-TURBO8"}),
        episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8})
    assert plan["image_recipe"] == "R-IMG-25D-V1"
    assert plan["video_recipe"] == "R-VID-NORMAL-TURBO8"
    assert plan["sources"]["video_recipe"]["source"] == "project.defaults"


def test_from_segment_override_scope(reg):
    ovr = {"scope": "from_segment", "ep": 1, "from_seg": 5, "seq": 1,
           "patch": {"style": "d25_e", "video_recipe": "R-VID-ACTION-COB"}}
    p = _project(defaults={"style": "d25_c"}, overrides=[ovr])
    before = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 4, "duration_sec": 8})
    after = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 5, "duration_sec": 8})
    other_ep = resolver.resolve_plan(reg, project=p, episode={"idx": 2}, segment={"idx": 1, "duration_sec": 8})
    assert before["style"] == "d25_c" and before["content_rating"] == "sfw"
    assert before["video_recipe"] == "R-VID-ANY-COB"
    assert after["style"] == "d25_e" and after["content_rating"] == "sfw"
    assert after["video_recipe"] == "R-VID-ACTION-COB"
    assert after["image_recipe"] == "R-IMG-25DE"
    assert other_ep["style"] == "d25_c" and other_ep["content_rating"] == "sfw"


def test_segment_override_beats_from_segment(reg):
    ovr_fs = {"scope": "from_segment", "ep": 1, "from_seg": 2, "seq": 1,
              "patch": {"video_recipe": "R-VID-ACTION-COB"}}
    ovr_seg = {"scope": "segment", "ep": 1, "seg": 3, "seq": 1,
               "patch": {"video_recipe": "R-VID-ANY-COB", "content_rating": "sfw"}}
    p = _project(overrides=[ovr_fs, ovr_seg])
    seg3 = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 3, "duration_sec": 8})
    seg2 = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 2, "duration_sec": 8})
    assert seg2["video_recipe"] == "R-VID-ACTION-COB"
    assert seg3["video_recipe"] == "R-VID-ANY-COB"
    assert seg3["content_rating"] == "sfw"
    assert seg3["sources"]["video_recipe"]["source"].startswith("override:segment")


def test_explicit_beats_segment_override(reg):
    ovr = {"scope": "segment", "ep": 1, "seg": 1, "seq": 1,
           "patch": {"video_recipe": "R-VID-ANY-COB"}}
    p = _project(overrides=[ovr])
    plan = resolver.resolve_plan(reg, project=p, episode={"idx": 1},
                                 segment={"idx": 1, "duration_sec": 8},
                                 explicit={"video_recipe": "R-VID-ACTION-COB"})
    assert plan["video_recipe"] == "R-VID-ACTION-COB"
    assert plan["sources"]["video_recipe"]["source"] == "explicit"


def test_recipe_switch_discards_lower_recipe_params(reg):
    p = _project(defaults={"style": "d25_c", "video": {"steps": 30, "cfg": 7.0}})
    plan = resolver.resolve_plan(
        reg, project=p, episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8},
        explicit={"video_recipe": "R-VID-NORMAL-TURBO8"})
    assert plan["video_recipe"] == "R-VID-NORMAL-TURBO8"
    assert plan["video"]["steps"] == 8  # from recipe, not project's 30
    assert plan["video"]["cfg"] == 1.0
    assert plan["image"]["steps"] == 18  # image recipe untouched


def test_recipe_params_at_same_or_higher_layer_apply(reg):
    ovr = {"scope": "segment", "ep": 1, "seg": 1, "seq": 1,
           "patch": {"video_recipe": "R-VID-NORMAL-TURBO8", "video": {"cfg": 2.5}}}
    plan = resolver.resolve_plan(reg, project=_project(overrides=[ovr]),
                                 episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8})
    assert plan["video"]["steps"] == 8
    assert plan["video"]["cfg"] == 2.5


def test_plan_hash_stable_and_sensitive(reg):
    p = _project(defaults={"style": "d25_c"})
    a = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8})
    b = resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8})
    assert a["plan_hash"] == b["plan_hash"]
    p2 = _project(defaults={"style": "d25_c", "video": {"steps": 22}})
    c = resolver.resolve_plan(reg, project=p2, episode={"idx": 1}, segment={"idx": 1, "duration_sec": 8})
    assert a["plan_hash"] != c["plan_hash"]
    assert a["stage_plan_hashes"]["video"] != c["stage_plan_hashes"]["video"]
    assert a["stage_plan_hashes"]["assets"] == c["stage_plan_hashes"]["assets"]


def test_red_profile_defaults(reg):
    plan = resolver.resolve_plan(reg, project=_project(profile="red", content_rating=None),
                                 episode={"idx": 1}, segment={"idx": 1, "duration_sec": 10})
    assert plan["profile"] == "red"
    assert plan["content_rating"] == "sfw"
    assert plan["style"] == "d25_c"
    assert plan["segment_seconds"] == 10
    assert plan["mode"] == "ref2va"
    assert plan["image_recipe"] == "R-IMG-25D-V1"
    assert plan["video_recipe"] == "R-VID-ANY-COB"


def test_segment_duration_maps_to_segment_seconds(reg):
    plan = resolver.resolve_plan(reg, project=_project(defaults={"style": "d25_c"}),
                                 episode={"idx": 1}, segment={"idx": 1, "duration_sec": 12})
    assert plan["segment_seconds"] == 12
    assert plan["sources"]["segment_seconds"]["source"] == "segment"
