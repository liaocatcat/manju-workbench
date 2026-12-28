"""Effective plan resolver (v2 §5.6 two-stage algorithm).

Inputs are plain dicts (as loaded from DB/JSON) so this module stays testable
without a database:

    project = {
        "id": "...", "profile": "red", "content_rating": "sfw",
        "defaults": {...}, "policy": {...}, "overrides": [...],
        "refmod_selection": [...], "adult_consent_at": "..."
    }
    episode = {"idx": 1, "style": None, "overrides": [...]}
    segment = {"idx": 4, "style": None, "content_rating": None, "motion": None,
               "mode": None, "duration_sec": 8.0, "overrides": [...]}
    branch = {"id": "...", "name": "main", "config": {...}}

Selector precedence (high -> low):
    explicit > segment > from_segment > episode > project > branch > profile > style > recipe > system
Expansion order (low -> high):
    system -> motion -> recipe -> style -> profile -> project -> branch -> episode -> from_segment -> segment -> explicit

Recipe parameter overrides below the layer where the recipe was selected are
discarded (D15): selecting a new recipe at segment level ignores project-level
`video` params while keeping segment/explicit ones.
"""
from __future__ import annotations

import copy
from typing import Any

from app.core import hashing
from app.core.profiles import MOTION_DEFAULTS, PROFILES, SYSTEM_DEFAULTS
from app.registry.loader import Registry

SELECTOR_FIELDS = (
    "profile", "content_rating", "style", "motion", "aspect", "fps",
    "segment_seconds", "mode", "playback_rate", "image_recipe", "video_recipe",
    "keyframe_recipe", "finish_recipe", "prompt_template", "toolchain",
    "keyframe_policy", "quality_profile",
)

RECIPE_KINDS = ("image", "video", "keyframe", "finish")

# Layers (numeric order matters; fractional values keep override ordering).
L_SYSTEM = 0.0
L_MOTION = 1.0
L_RECIPE = 2.0
L_STYLE = 3.0
L_PROFILE = 4.0
L_PROJECT = 5.0
L_PROJECT_OVR = 5.5
L_BRANCH = 6.0
L_EPISODE = 6.9          # episode base fields (style/motion/...)
L_EPISODE_OVR = 7.0      # episode / episode_range overrides
L_FROM_SEG = 8.0         # from_segment overrides (8.0 + from_seg*0.001 + seq*1e-6)
L_SEGMENT = 8.9          # segment base fields
L_SEGMENT_OVR = 9.0      # segment overrides
L_EXPLICIT = 10.0


def deep_merge(base: dict, patch: dict) -> dict:
    """Merge patch into base: dicts recurse, lists replace, None clears."""
    out = copy.deepcopy(base or {})
    for k, v in (patch or {}).items():
        if v is None:
            out.pop(k, None)
            continue
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _layer(name: str, layer: float, source: str, patch: dict | None) -> dict:
    return {"name": name, "layer": float(layer), "source": source,
            "patch": copy.deepcopy(patch or {})}


def _match_override(o: dict, ep: int | None, seg: int | None, branch_id: str | None) -> bool:
    if not o.get("enabled", True):
        return False
    ob = o.get("branch_id")
    if ob not in (None, "", branch_id):
        return False
    scope = str(o.get("scope") or "")
    if scope == "project":
        return True
    if ep is None:
        return False
    if scope == "episode":
        return int(o.get("ep") or -1) == int(ep)
    if scope == "episode_range":
        lo, hi = o.get("ep_from"), o.get("ep_to")
        if lo is None or hi is None:
            return False
        return int(lo) <= int(ep) <= int(hi)
    if scope == "from_segment":
        if seg is None:
            return False
        if int(o.get("ep") or -1) != int(ep):
            return False
        return int(o.get("from_seg") or 0) <= int(seg)
    if scope == "segment":
        if seg is None:
            return False
        return int(o.get("ep") or -1) == int(ep) and int(o.get("seg") or -1) == int(seg)
    return False


def _override_layer(o: dict) -> tuple[float, float, str]:
    scope = str(o.get("scope") or "")
    seq = float(o.get("seq") or 0)
    ep, seg = o.get("ep"), o.get("seg")
    if scope == "project":
        return L_PROJECT_OVR, seq, f"override:project(seq{int(seq)})"
    if scope == "episode":
        return L_EPISODE_OVR, seq, f"override:episode(ep{ep},seq{int(seq)})"
    if scope == "episode_range":
        return L_EPISODE_OVR, seq, f"override:episode_range(ep{o.get('ep_from')}-{o.get('ep_to')},seq{int(seq)})"
    if scope == "from_segment":
        fseg = int(o.get("from_seg") or 0)
        return L_FROM_SEG + fseg * 0.001 + seq * 1e-6, seq, f"override:from_segment(ep{ep},seg{fseg}+,seq{int(seq)})"
    if scope == "segment":
        return L_SEGMENT_OVR + seq * 1e-6, seq, f"override:segment(ep{ep},seg{seg},seq{int(seq)})"
    return L_PROJECT_OVR, seq, f"override:{scope}(seq{int(seq)})"


def _collect_overrides(project: dict, episode: dict | None, segment: dict | None,
                       overrides: list[dict] | None) -> list[dict]:
    if overrides is not None:
        return list(overrides)
    out: list[dict] = []
    out.extend(project.get("overrides") or [])
    if episode:
        out.extend(episode.get("overrides") or [])
    if segment:
        out.extend(segment.get("overrides") or [])
    return out


def _first(layers: list[dict], field: str) -> tuple[Any, float, str]:
    for layer in sorted(layers, key=lambda x: x["layer"], reverse=True):
        patch = layer["patch"]
        if field in patch and patch[field] is not None:
            return patch[field], layer["layer"], layer["source"]
    return None, -1.0, ""


def _style_patch(reg: Registry, style_id: str | None) -> tuple[dict, dict | None]:
    style = reg.style(style_id)
    if not style:
        return ({"style": style_id} if style_id else {}), None
    patch: dict[str, Any] = {
        "style": style["id"],
        "prompt_family": style.get("prompt_family"),
        "prompt_language": style.get("prompt_language"),
    }
    img = style.get("image_preferred") or []
    vid = style.get("video_preferred") or []
    if img:
        patch["image_recipe"] = img[0]
    if vid:
        patch["video_recipe"] = vid[0]
    if style.get("sizes"):
        patch["style_sizes"] = style["sizes"]
    if style.get("seed"):
        patch["style_seed"] = style["seed"]
    return patch, style


def _recipe_patch(reg: Registry, recipe_ids: dict[str, str | None]) -> tuple[dict, dict[str, dict]]:
    """Collect recipe-carried selector defaults.

    Priority is video > keyframe > image > finish: the plan's toolchain and
    prompt_template describe the H3 video/prompt stage, so an image recipe's
    PT-QWEN-T2I or a finish recipe's ffmpeg must not shadow the video recipe.
    """
    patch: dict[str, Any] = {}
    recipes: dict[str, dict] = {}
    for kind in ("video", "keyframe", "image", "finish"):
        rid = recipe_ids.get(kind)
        if not rid:
            continue
        recipe = reg.recipe(rid)
        if not recipe:
            continue
        recipes[kind] = recipe
        for key in ("toolchain", "quality_profile", "keyframe_policy", "prompt_template"):
            if recipe.get(key) is not None and key not in patch:
                patch[key] = recipe[key]
    return patch, recipes


def _pick_recipe_ids(layers: list[dict], reg: Registry) -> dict[str, tuple[str | None, float, str]]:
    out: dict[str, tuple[str | None, float, str]] = {}
    for kind in RECIPE_KINDS:
        field = f"{kind}_recipe"
        val, layer, source = _first(layers, field)
        if val is None:
            # style preferred fallback is already injected via style patch; system fallback
            val = SYSTEM_DEFAULTS.get(field)
            source = "system" if val else ""
            layer = L_SYSTEM
        out[kind] = (val, layer, source)
    return out


def resolve_plan(
    reg: Registry,
    *,
    project: dict,
    episode: dict | None = None,
    segment: dict | None = None,
    overrides: list[dict] | None = None,
    branch: dict | None = None,
    explicit: dict | None = None,
) -> dict:
    project = project or {}
    episode = episode or {}
    segment = segment or {}
    branch = branch or {}
    ep_idx = episode.get("idx")
    seg_idx = segment.get("idx")
    branch_id = branch.get("id") or project.get("active_branch_id")

    # -------- raw layer patches (without style/profile/recipe)
    project_patch: dict[str, Any] = copy.deepcopy(project.get("defaults") or {})
    for f in ("profile", "content_rating", "style", "motion", "aspect", "fps",
              "segment_seconds", "mode", "playback_rate", "image_recipe", "video_recipe",
              "keyframe_recipe", "finish_recipe", "prompt_template", "toolchain",
              "keyframe_policy", "quality_profile"):
        if project.get(f) is not None:
            project_patch[f] = project[f]
    if project.get("refmod_selection") is not None:
        project_patch["refmods"] = project["refmod_selection"]
    elif project.get("refmods") is not None:
        project_patch["refmods"] = project["refmods"]

    branch_patch: dict[str, Any] = copy.deepcopy(branch.get("config") or branch.get("defaults") or {})

    episode_patch: dict[str, Any] = {}
    for f in ("profile", "content_rating", "style", "motion", "aspect", "fps",
              "segment_seconds", "mode", "playback_rate", "image_recipe", "video_recipe",
              "keyframe_recipe", "finish_recipe", "prompt_template", "toolchain",
              "keyframe_policy", "quality_profile"):
        if episode.get(f) is not None:
            episode_patch[f] = episode[f]

    segment_patch: dict[str, Any] = {}
    for f in ("profile", "content_rating", "style", "motion", "aspect", "fps",
              "segment_seconds", "mode", "playback_rate", "image_recipe", "video_recipe",
              "keyframe_recipe", "finish_recipe", "prompt_template", "toolchain",
              "keyframe_policy", "quality_profile"):
        if segment.get(f) is not None:
            segment_patch[f] = segment[f]
    if segment.get("duration_sec") is not None:
        segment_patch["segment_seconds"] = segment["duration_sec"]

    explicit_patch = copy.deepcopy(explicit or {})

    # -------- overrides -> layers
    all_overrides = _collect_overrides(project, episode, segment, overrides)
    override_layers: list[dict] = []
    for o in all_overrides:
        if not _match_override(o, ep_idx, seg_idx, branch_id):
            continue
        layer_val, _seq, source = _override_layer(o)
        patch = o.get("patch") if isinstance(o.get("patch"), dict) else {}
        override_layers.append(_layer("override", layer_val, source, patch))
    override_layers.sort(key=lambda x: (x["layer"], x["source"]))

    # -------- stage 1: profile / style / motion / recipes selection
    def _assemble_layers(motion_patch_: dict, recipe_patch_: dict | None,
                         style_patch_: dict, profile_patch_: dict,
                         recipe_layer_: float = L_RECIPE) -> list[dict]:
        layers = [
            _layer("system", L_SYSTEM, "system", SYSTEM_DEFAULTS),
            _layer("motion", L_MOTION, f"motion:{motion_id}", motion_patch_),
        ]
        if recipe_patch_ is not None:
            # Recipe-carried selectors (toolchain / prompt_template / ...) must
            # travel with the layer where the recipe was selected, otherwise
            # profile/project defaults would silently override a tela recipe
            # back to comfy (or an action recipe back to the base template).
            layers.append(_layer("recipe", recipe_layer_, "recipe:" + ",".join(
                f"{k}={v}" for k, v in recipe_ids.items() if v), recipe_patch_))
        layers += [
            _layer("style", L_STYLE, f"style:{style_id}", style_patch_),
            _layer("profile", L_PROFILE, f"profile:{profile_id}", profile_patch_),
            _layer("project", L_PROJECT, "project.defaults", project_patch),
            *[l for l in override_layers if l["layer"] < L_BRANCH],
            _layer("branch", L_BRANCH, "branch.config", branch_patch),
            _layer("episode", L_EPISODE, "episode", episode_patch),
            *[l for l in override_layers if L_EPISODE_OVR <= l["layer"] < L_FROM_SEG],
            *[l for l in override_layers if L_FROM_SEG <= l["layer"] < L_SEGMENT],
            _layer("segment", L_SEGMENT, "segment", segment_patch),
            *[l for l in override_layers if l["layer"] >= L_SEGMENT_OVR],
            _layer("explicit", L_EXPLICIT, "explicit", explicit_patch),
        ]
        return sorted(layers, key=lambda x: x["layer"])

    # Base layers (no style/profile/motion/recipe yet) for selector bootstrap.
    base_layers = sorted([
        _layer("system", L_SYSTEM, "system", SYSTEM_DEFAULTS),
        _layer("project", L_PROJECT, "project.defaults", project_patch),
        *[l for l in override_layers if l["layer"] < L_BRANCH],
        _layer("branch", L_BRANCH, "branch.config", branch_patch),
        _layer("episode", L_EPISODE, "episode", episode_patch),
        *[l for l in override_layers if L_EPISODE_OVR <= l["layer"] < L_FROM_SEG],
        *[l for l in override_layers if L_FROM_SEG <= l["layer"] < L_SEGMENT],
        _layer("segment", L_SEGMENT, "segment", segment_patch),
        *[l for l in override_layers if l["layer"] >= L_SEGMENT_OVR],
        _layer("explicit", L_EXPLICIT, "explicit", explicit_patch),
    ], key=lambda x: x["layer"])

    profile_val, _, _ = _first(base_layers, "profile")
    profile_id = str(profile_val or "red")
    profile_def = PROFILES.get(profile_id) or PROFILES["red"]
    profile_patch = dict(profile_def["defaults"])
    profile_patch["profile"] = profile_id

    style_val, _, _ = _first(
        base_layers + [_layer("profile", L_PROFILE, f"profile:{profile_id}", profile_patch)],
        "style",
    )
    style_id = str(style_val or "d25_c")
    style_patch, style_obj = _style_patch(reg, style_id)

    motion_val, _, _ = _first(
        base_layers + [
            _layer("style", L_STYLE, f"style:{style_id}", style_patch),
            _layer("profile", L_PROFILE, f"profile:{profile_id}", profile_patch),
        ],
        "motion",
    )
    motion_id = str(motion_val or "dialogue")
    motion_patch = dict(MOTION_DEFAULTS.get(motion_id, MOTION_DEFAULTS["dialogue"]))
    motion_patch["motion"] = motion_id

    # Recipe ids: use layers that include motion/style/profile defaults.
    sel_layers = _assemble_layers(motion_patch, None, style_patch, profile_patch)
    recipe_pick = _pick_recipe_ids(sel_layers, reg)
    recipe_ids = {k: v[0] for k, v in recipe_pick.items()}
    recipe_patch, recipe_objs = _recipe_patch(reg, recipe_ids)
    recipe_meta_layer = max((v[1] for v in recipe_pick.values()), default=L_RECIPE)

    # -------- stage 2: final layers (low -> high)
    final_layers = _assemble_layers(motion_patch, recipe_patch, style_patch, profile_patch,
                                    recipe_layer_=recipe_meta_layer)

    # Resolve selectors from final layers (highest wins)
    resolved: dict[str, Any] = {}
    sources: dict[str, Any] = {}
    for field in SELECTOR_FIELDS:
        val, layer, source = _first(final_layers, field)
        if field == "profile" and val is None:
            val, source = profile_id, f"profile:{profile_id}"
        if field == "style" and val is None:
            val, source = style_id, f"style:{style_id}"
        if field == "motion" and val is None:
            val, source = motion_id, f"motion:{motion_id}"
        if field == "content_rating" and val is None:
            val, source = profile_def["defaults"].get("content_rating", "sfw"), f"profile:{profile_id}"
        resolved[field] = val
        sources[field] = {"value": val, "source": source or "system", "layer": layer}

    # Recompute recipe ids from final layers (style preferred etc. included)
    recipe_pick2 = _pick_recipe_ids(final_layers, reg)
    recipe_ids = {k: v[0] for k, v in recipe_pick2.items()}
    recipe_layers = {k: v[1] for k, v in recipe_pick2.items()}
    recipe_sources = {k: v[2] for k, v in recipe_pick2.items()}
    recipe_objs = {}
    for kind, rid in recipe_ids.items():
        if rid:
            r = reg.recipe(rid)
            if r:
                recipe_objs[kind] = r

    # -------- merge non-selector fields (low -> high)
    merged: dict[str, Any] = {}
    for l in final_layers:
        patch = {k: v for k, v in l["patch"].items() if k not in SELECTOR_FIELDS}
        merged = deep_merge(merged, patch)

    plan: dict[str, Any] = {}
    plan["project"] = project.get("id")
    plan["branch"] = branch.get("name") or branch.get("id") or "main"
    plan["scope"] = {"ep": ep_idx, "seg": seg_idx}
    for field in SELECTOR_FIELDS:
        plan[field] = resolved[field]
    # selector aliases expected by stages / UI
    plan["image_recipe"] = recipe_ids.get("image")
    plan["video_recipe"] = recipe_ids.get("video")
    plan["keyframe_recipe"] = recipe_ids.get("keyframe")
    plan["finish_recipe"] = recipe_ids.get("finish")

    # Highest-layer non-selector value (e.g. action_loras_preset from a template).
    def _non_selector(field: str) -> Any:
        for l in sorted(final_layers, key=lambda x: x["layer"], reverse=True):
            v = l["patch"].get(field)
            if v is not None:
                return v
        return None

    action_preset = _non_selector("action_loras_preset")

    # -------- nested blocks: recipe defaults + overrides at/above recipe selection layer
    for kind in RECIPE_KINDS:
        recipe = recipe_objs.get(kind) or {}
        base_block = copy.deepcopy(recipe.get(kind) or {})
        rid = recipe_ids.get(kind)
        if rid:
            base_block["recipe_id"] = rid
        if recipe.get("constraints"):
            base_block.setdefault("constraints", copy.deepcopy(recipe["constraints"]))
        if recipe.get("provenance"):
            base_block.setdefault("provenance", copy.deepcopy(recipe["provenance"]))
        sel_layer = recipe_layers.get(kind, L_SYSTEM)
        for l in final_layers:
            if l["layer"] < sel_layer:
                continue
            patch = l["patch"].get(kind)
            if isinstance(patch, dict):
                base_block = deep_merge(base_block, patch)
        # fallbacks from style sizes / project
        if kind == "image" and not base_block.get("size"):
            sizes = style_patch.get("style_sizes") or {}
            if sizes.get("portrait"):
                base_block.setdefault("size", list(sizes["portrait"]))
        if kind == "video" and not base_block.get("size"):
            sizes = style_patch.get("style_sizes") or {}
            if sizes.get("horizontal"):
                base_block.setdefault("size", list(sizes["horizontal"]))
        if kind == "video":
            # Aspect-aware video size: 9:16 templates must generate vertical
            # clips (recipe.vertical / size_by_aspect) instead of the 16:9 default.
            aspect = str(resolved.get("aspect") or "9:16")
            sba = base_block.get("size_by_aspect")
            if isinstance(sba, dict) and isinstance(sba.get(aspect), (list, tuple)) and len(sba[aspect]) == 2:
                base_block["size"] = [int(sba[aspect][0]), int(sba[aspect][1])]
            elif aspect == "9:16" and isinstance(base_block.get("vertical"), (list, tuple)) and len(base_block["vertical"]) == 2:
                base_block["size"] = [int(base_block["vertical"][0]), int(base_block["vertical"][1])]

            def _append_loras(items: Any) -> None:
                existing = {str(l.get("name") if isinstance(l, dict) else l)
                            for l in (base_block.get("loras") or [])}
                out = list(base_block.get("loras") or [])
                for l in items or []:
                    nm = str(l.get("name") if isinstance(l, dict) else l)
                    if nm and nm not in existing:
                        out.append(copy.deepcopy(l))
                        existing.add(nm)
                base_block["loras"] = out

            # Style-conditional loras (registry `style_loras` keyed by style id)
            sl = base_block.get("style_loras")
            style_id = str(resolved.get("style") or "")
            if isinstance(sl, dict) and sl.get(style_id):
                _append_loras(sl[style_id])
                base_block["style_loras_applied"] = style_id
            # Action LoRA presets (speed_only / speed_motion / speed_combat / combat_motion)
            al = base_block.get("action_loras")
            if action_preset and isinstance(al, dict) and action_preset in al:
                entry = al[action_preset]
                items = entry.get("loras") if isinstance(entry, dict) else entry
                _append_loras(items)
                base_block["action_loras_preset"] = action_preset
        plan[kind] = base_block

    # remaining merged fields (refmods, policy, etc.)
    for k, v in merged.items():
        if k in RECIPE_KINDS:
            continue
        if k in ("refmod_selection",):
            plan["refmods"] = v
            continue
        plan.setdefault(k, v)
    plan.setdefault("refmods", [])

    # derived fields
    if not plan.get("prompt_template"):
        mode = plan.get("mode")
        plan["prompt_template"] = {
            "i2va": "PT-H3-I2VA-BASE",
            "fl2va": "PT-H3-FL2VA-BASE",
            "ref2va": "PT-H3-REF2VA-BASE",
            "t2va": "PT-H3-REF2VA-BASE",
        }.get(str(mode or "ref2va"), "PT-H3-REF2VA-BASE")
    if not plan.get("prompt_dialect"):
        motion = str(plan.get("motion") or "dialogue")
        action_family = str(
            (MOTION_DEFAULTS.get(motion) or {}).get("action_family")
            or (plan.get("motion") and motion_patch.get("action_family"))
            or ""
        )
        if action_family in ("mixed", "mixed_dialect", "bilingual"):
            plan["prompt_dialect"] = "mixed"
        elif motion in ("action", "high_dynamic"):
            plan["prompt_dialect"] = "en"
        else:
            plan["prompt_dialect"] = "zh"
    plan["policy"] = copy.deepcopy(project.get("policy") or {})
    plan["adult_consent_at"] = project.get("adult_consent_at")
    plan["adult_consent_version"] = project.get("adult_consent_version")

    # sources
    for kind in RECIPE_KINDS:
        sources[f"{kind}_recipe"] = {
            "value": recipe_ids.get(kind), "source": recipe_sources.get(kind) or "system",
            "layer": recipe_layers.get(kind, L_SYSTEM),
        }
        sources[kind] = {
            "recipe_id": recipe_ids.get(kind),
            "recipe_source": recipe_sources.get(kind) or "system",
            "overrides": [
                l["source"] for l in final_layers
                if l["layer"] >= recipe_layers.get(kind, L_SYSTEM)
                and isinstance(l["patch"].get(kind), dict)
            ],
        }
    plan["sources"] = sources
    plan["warnings"] = []
    plan["validation"] = {"errors": [], "warns": []}

    plan["plan_hash"] = hashing.plan_hash(plan)
    plan["stage_plan_hashes"] = {
        stage: hashing.stage_plan_hash(plan, stage)
        for stage in ("prompts", "assets", "keyframes", "video", "finish")
    }
    return plan


def apply_validation(plan: dict, validation: dict) -> dict:
    plan["validation"] = validation
    plan["warnings"] = list(validation.get("warns") or [])
    plan["plan_hash"] = hashing.plan_hash(plan)
    plan["stage_plan_hashes"] = {
        stage: hashing.stage_plan_hash(plan, stage)
        for stage in ("prompts", "assets", "keyframes", "video", "finish")
    }
    return plan
