from __future__ import annotations

import copy

from app.core import resolver
from app.core.validator import validate_plan

CONSENT = "2026-12-22T00:00:00Z"


def _resolve(reg, *, profile="red", defaults=None, rating="sfw", overrides=None,
             segment=None, consent=False, style=None, video_recipe=None):
    d = dict(defaults or {})
    if style:
        d["style"] = style
    if video_recipe:
        d["video_recipe"] = video_recipe
    p = {"id": "p1", "profile": profile, "content_rating": rating, "defaults": d,
         "policy": {}, "overrides": overrides or [], "refmod_selection": [],
         "adult_consent_at": CONSENT if consent else None}
    seg = {"idx": 1, "duration_sec": 8}
    seg.update(segment or {})
    return resolver.resolve_plan(reg, project=p, episode={"idx": 1}, segment=seg)



def _sfw(reg, **kw):
    kw.setdefault("style", "d25_c")
    kw.setdefault("video_recipe", "R-VID-ANY-COB")
    return _resolve(reg, **kw)


def _codes(items):
    return {i["code"] for i in items}



def test_valid_sfw_plan(reg):
    plan = _sfw(reg)
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]
    assert not v["needs_adult_consent"]


def test_valid_pika_lcm_plan(reg):
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-PIKA")
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]


def test_c01_pika_with_accel_base_or_lora(reg):
    # accelerated base + Pika -> error
    for base in ("minimax_h3_turbo_base.safetensors", "minimax_h3_merge_base.safetensors"):
        plan = _sfw(reg)
        plan["video"]["base"] = base
        plan["video"]["loras"] = [{"name": "pika_h3_flex_ref2va_v1_bf16.safetensors", "strength": 1.0, "group": "accel"}]
        plan["video"]["accelerator_kind"] = "pika"
        v = validate_plan(reg, plan, segment={"duration_sec": 8})
        assert "C01" in _codes(v["errors"])
    # non-accelerated base + Pika -> no C01
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-PIKA")
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C01" not in _codes(v["errors"])
    # ref2va + 8step LoRA (no pika) -> no C01
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-TURBO8")
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C01" not in _codes(v["errors"])


def test_c02_steps_for_accel_lora_and_pika(reg):
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-TURBO8")
    plan["video"]["steps"] = 6
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C02" in _codes(v["errors"])

    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-PIKA")
    plan["video"]["steps"] = 5
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C02" in _codes(v["errors"])

    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-NORMAL-PIKA")
    plan["video"]["steps"] = 7
    plan["video"]["sampler"] = "euler"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]
    assert "C02" in _codes(v["warns"])


def test_c03_min_video_mp_and_draft_exemption(reg):
    plan = _sfw(reg)
    plan["video"]["size"] = [640, 352]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C03" in _codes(v["errors"])
    plan["quality_profile"] = "draft"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C03" not in _codes(v["errors"])


def test_c04_action_loras(reg):
    plan = _sfw(reg)
    plan["video"]["loras"] = [
        {"name": "action_combat_lora.safetensors", "strength": 0.7},
        {"name": "action_motion_repair_lora.safetensors", "strength": 0.6},
        {"name": "action_speed_slider_lora.safetensors", "strength": 8.0},
    ]
    plan["video"]["steps"] = 20
    plan["video"]["sampler"] = "res_multistep"
    plan["video"]["passes"] = [{"stage": "pass1"}, {"stage": "pass2"}]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C04" in _codes(v["errors"])

    plan["video"]["loras"] = [
        {"name": "action_combat_lora.safetensors", "strength": 0.7},
        {"name": "action_motion_repair_lora.safetensors", "strength": 0.8},
    ]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C04" in _codes(v["errors"])

    plan["video"]["loras"] = [{"name": "action_combat_lora.safetensors", "strength": 0.7}]
    plan["video"].pop("passes", None)
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]
    assert "C04" in _codes(v["warns"])


def test_c08_missing_model(reg):
    plan = _sfw(reg)
    plan["video"]["base"] = "missing_model.safetensors"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C08" in _codes(v["errors"])
    plan = _sfw(reg)
    plan["video"]["base"] = "totally_unknown.safetensors"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C08" in _codes(v["errors"])


def test_c09_family_mismatch(reg):
    # H3 image base + video LoRA
    plan = _resolve(reg, style="real_a", video_recipe="R-VID-ANY-COB")
    plan["image"]["loras"] = [{"name": "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", "strength": 1.0}]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C09" in _codes(v["errors"])
    # Qwen image base + H3 video LoRA
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB")
    plan["image"]["loras"] = [{"name": "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", "strength": 1.0}]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C09" in _codes(v["errors"])
    # image model used for video
    plan = _sfw(reg)
    plan["video"]["base"] = "minimax_h3_image_pruned_w4a8.safetensors"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C09" in _codes(v["errors"])


def test_c10_image_sizes_and_multiples(reg):
    plan = _resolve(reg, style="real_a", video_recipe="R-VID-ANY-COB")
    plan["image"]["size"] = [2400, 1600]
    plan["image"]["sizes"] = {"portrait": [2400, 1600]}
    plan["image"]["min_mp"] = {"portrait": 4.0}
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C10" in _codes(v["errors"])
    plan["image"]["size"] = [2496, 1664]
    plan["image"]["sizes"] = {"portrait": [2496, 1664]}
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C10" not in _codes(v["errors"])

    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB")
    plan["image"]["size"] = [1080, 1440]
    plan["image"]["sizes"] = {}
    plan["image"]["min_mp"] = {}
    plan["image"]["constraints"] = {"multiple_of": 16}
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C10" in _codes(v["errors"])


def test_c12_qwen_restricted_cfg(reg):
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB")
    plan["image"]["loras"] = [{"name": "example_restricted_lora.safetensors", "strength": 0.8}]
    plan["image"]["cfg"] = 1.0
    plan["image"]["negative"] = "lowres, bad hands"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C12" in _codes(v["errors"])

    # moss with cfg=1 and negative is exempt from the C12 warning
    plan = _resolve(reg, style="d25_e", video_recipe="R-VID-ANY-COB")
    plan["image"]["cfg"] = 1.0
    plan["image"]["negative"] = "lowres"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C12" not in _codes(v["errors"])
    assert "C12" not in _codes(v["warns"])

    # non-restricted qwen with cfg=1 + negative only warns
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB")
    plan["image"]["cfg"] = 1.0
    plan["image"]["negative"] = "lowres"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C12" not in _codes(v["errors"])
    assert "C12" in _codes(v["warns"])


def test_c13_content_rating(reg):
    # sfw + restricted lora
    plan = _sfw(reg)
    plan["video"]["loras"] = [{"name": "example_restricted_lora.safetensors", "strength": 1.0}]
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C13" in _codes(v["errors"])
    # adult without consent
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB", rating="adult", consent=False)
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C13" in _codes(v["errors"])
    assert v["needs_adult_consent"] is True
    # adult with consent
    plan = _resolve(reg, style="d25_c", video_recipe="R-VID-ANY-COB", rating="adult", consent=True)
    v = validate_plan(reg, plan, project={"adult_consent_at": CONSENT}, segment={"duration_sec": 8})
    assert "C13" not in _codes(v["errors"])
    assert v["needs_adult_consent"] is False


def test_c14_duration_and_frames(reg):
    plan = _sfw(reg)
    v = validate_plan(reg, plan, segment={"duration_sec": 16})
    assert "C14" in _codes(v["errors"])

    plan = _sfw(reg, segment={"duration_sec": 12, "motion": "action"})
    v = validate_plan(reg, plan, segment={"duration_sec": 12, "motion": "action"})
    assert "C14" in _codes(v["errors"])

    plan = _sfw(reg, segment={"duration_sec": 12, "motion": "high_dynamic"})
    v = validate_plan(reg, plan, segment={"duration_sec": 12, "motion": "high_dynamic"})
    assert "C14" not in _codes(v["errors"])

    plan = _sfw(reg)
    plan["video"]["frames"] = 400
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C14" in _codes(v["errors"])

    plan = _sfw(reg)
    plan["video"]["frames"] = 185
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]
    assert "C14" in _codes(v["warns"])


def test_c18_unknown_toolchain(reg):
    plan = _sfw(reg)
    plan["toolchain"] = "runway"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C18" in _codes(v["errors"])


def test_c23_keyframe_policy(reg):
    plan = _sfw(reg)
    plan["keyframe"]["engine"] = "moss_edit"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C23" in _codes(v["errors"])

    plan = _sfw(reg)
    plan["keyframe"]["engine"] = "qwen_edit"
    plan["keyframe_policy"] = "t2i_fallback"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert v["ok"], v["errors"]
    assert "C23" in _codes(v["warns"])


def test_c16_recipe_status_and_missing(reg):
    plan = _sfw(reg)
    plan["video_recipe"] = "R-DOES-NOT-EXIST"
    plan["video"]["recipe_id"] = "R-DOES-NOT-EXIST"
    v = validate_plan(reg, plan, segment={"duration_sec": 8})
    assert "C16" in _codes(v["errors"])


def test_validation_is_pure(reg):
    plan = _sfw(reg)
    snapshot = copy.deepcopy(plan)
    validate_plan(reg, plan, segment={"duration_sec": 8})
    assert plan == snapshot
