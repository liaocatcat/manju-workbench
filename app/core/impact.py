"""Switch impact analysis and stale calculation (v2 §6.2, D6/D13)."""
from __future__ import annotations

from typing import Any

from app.core import hashing
from app.core.profiles import AUTO_CONFIRM_MAX_SEGS

# changed group -> affected stages
GROUP_STAGES: dict[str, list[str]] = {
    "video": ["video", "finish"],
    "image": ["assets", "keyframes", "video", "finish"],
    "style": ["prompts", "assets", "keyframes", "video", "finish"],
    "rating": ["prompts", "assets", "keyframes", "video", "finish"],
    "profile": ["prompts", "finish"],
    "motion": ["prompts", "keyframes", "video", "finish"],
    "format": ["prompts", "keyframes", "video", "finish"],
    "refmod": ["keyframes", "video", "finish"],
    "toolchain": ["video", "finish"],
    "finish": ["finish"],
}

GROUP_LABELS: dict[str, str] = {
    "video": "视频底模/加速/LoRA/采样参数",
    "image": "图片底模/LoRA/采样参数",
    "style": "画风",
    "rating": "内容分级",
    "profile": "业务档/方言",
    "motion": "运动/题材档",
    "format": "画幅/帧率/时长/模式",
    "refmod": "RefMod/关键帧策略",
    "toolchain": "工具链",
    "finish": "成片/交付",
}

# rough seconds per stage per segment (estimate only)
STAGE_SECONDS = {"prompts": 10, "assets": 120, "keyframes": 150, "video": 420, "finish": 60}


def _slice(plan: dict, keys: tuple[str, ...]) -> dict:
    return {k: plan.get(k) for k in keys}


def changed_groups(before: dict, after: dict) -> list[str]:
    """Compare two effective plans and return changed groups."""
    groups: list[str] = []

    def diff(a: Any, b: Any) -> bool:
        return hashing.canonical(a) != hashing.canonical(b)

    if diff(before.get("style"), after.get("style")):
        groups.append("style")
    if diff(before.get("content_rating"), after.get("content_rating")):
        groups.append("rating")
    if diff(before.get("profile"), after.get("profile")):
        groups.append("profile")
    if diff(before.get("motion"), after.get("motion")):
        groups.append("motion")
    fmt_keys = ("aspect", "fps", "segment_seconds", "mode", "playback_rate")
    if diff(_slice(before, fmt_keys), _slice(after, fmt_keys)):
        groups.append("format")
    if diff(before.get("image"), after.get("image")) or diff(before.get("image_recipe"), after.get("image_recipe")):
        groups.append("image")
    if diff(before.get("video"), after.get("video")) or diff(before.get("video_recipe"), after.get("video_recipe")):
        groups.append("video")
    if diff(before.get("toolchain"), after.get("toolchain")):
        groups.append("toolchain")
    if diff(before.get("refmods"), after.get("refmods")) or diff(before.get("keyframe_policy"), after.get("keyframe_policy")) \
            or diff(before.get("keyframe"), after.get("keyframe")) or diff(before.get("keyframe_recipe"), after.get("keyframe_recipe")):
        groups.append("refmod")
    if diff(before.get("finish"), after.get("finish")) or diff(before.get("finish_recipe"), after.get("finish_recipe")):
        groups.append("finish")
    # de-dup, stable order
    return [g for g in GROUP_STAGES if g in groups]


def segments_in_scope(segments: list[dict], scope: dict) -> list[dict]:
    """Filter segment list (each {ep, seg}) by scope."""
    kind = str((scope or {}).get("kind") or "project")
    ep = scope.get("ep")
    seg = scope.get("seg")
    out = []
    for s in segments:
        se = int(s.get("ep") or 0)
        ss = int(s.get("seg") or 0)
        if kind == "project":
            out.append(s)
        elif kind == "episode":
            if ep is not None and se == int(ep):
                out.append(s)
        elif kind == "episode_range":
            lo, hi = scope.get("ep_from"), scope.get("ep_to")
            if lo is not None and hi is not None and int(lo) <= se <= int(hi):
                out.append(s)
        elif kind == "from_segment":
            if ep is not None and se == int(ep) and seg is not None and ss >= int(seg):
                out.append(s)
        elif kind == "segment":
            if ep is not None and seg is not None and se == int(ep) and ss == int(seg):
                out.append(s)
        else:
            out.append(s)
    return out


def scope_label(scope: dict) -> str:
    kind = str((scope or {}).get("kind") or "project")
    if kind == "project":
        return "项目"
    if kind == "episode":
        return f"第{scope.get('ep')}集"
    if kind == "episode_range":
        return f"第{scope.get('ep_from')}–{scope.get('ep_to')}集"
    if kind == "from_segment":
        return f"第{scope.get('ep')}集第{scope.get('from_seg')}段起"
    if kind == "segment":
        return f"第{scope.get('ep')}集第{scope.get('seg')}段"
    return kind


def compute_impact(
    before_plans: list[dict],
    after_plans: list[dict],
    *,
    scope: dict,
    segments: list[dict],
    apply_to: str = "existing",
    max_auto: int = AUTO_CONFIRM_MAX_SEGS,
) -> dict:
    """Compare per-segment plans and return impact + confirmation decision.

    before_plans/after_plans: list of {ep, seg, plan}.  segments: list of
    {ep, seg} (all project segments, used for unchanged listing).
    """
    before_map = {(int(p["ep"]), int(p["seg"])): p["plan"] for p in before_plans}
    after_map = {(int(p["ep"]), int(p["seg"])): p["plan"] for p in after_plans}
    in_scope = {(int(s["ep"]), int(s["seg"])) for s in segments_in_scope(segments, scope)}
    keys = sorted(set(before_map) | set(after_map)
                  | {(int(s["ep"]), int(s["seg"])) for s in segments})

    all_groups: set[str] = set()
    affected: list[dict] = []
    unchanged: list[dict] = []
    stage_counts: dict[str, int] = {}
    for key in keys:
        b = before_map.get(key) or {}
        a = after_map.get(key) or {}
        groups = changed_groups(b, a)
        all_groups.update(groups)
        stages: list[str] = []
        for g in groups:
            for st in GROUP_STAGES.get(g, []):
                if st not in stages:
                    stages.append(st)
        entry = {"ep": key[0], "seg": key[1], "stages": stages, "groups": groups,
                 "reasons": [GROUP_LABELS.get(g, g) for g in groups]}
        if key in in_scope and stages and apply_to != "future":
            affected.append(entry)
            for st in stages:
                stage_counts[st] = stage_counts.get(st, 0) + 1
        else:
            unchanged.append({"ep": key[0], "seg": key[1]})

    # confirmation policy (D6): >=4 segments, global/episode/range with visual
    # changes, style/rating/image/refmod regeneration, or delivery overwrite.
    reasons: list[str] = []
    kind = str((scope or {}).get("kind") or "project")
    if len(affected) > max_auto:
        reasons.append(f"影响 {len(affected)} 段，超过自动上限 {max_auto}")
    visual = {"style", "rating", "image", "refmod"}
    if kind in ("project", "episode", "episode_range") and (all_groups & visual):
        reasons.append(f"{scope_label(scope)}级切换含画风/内容/资产变化")
    if "style" in all_groups:
        reasons.append("换画风会影响资产/关键帧/视频（建议保留旧风格分支）")
    if "rating" in all_groups:
        reasons.append("内容分级变化需 18+ 确认/内容闸门")
    if "image" in all_groups:
        reasons.append("出图组合变化会重出资产/关键帧")
    if "refmod" in all_groups:
        reasons.append("RefMod/关键帧策略变化")
    if kind == "project" and all_groups:
        reasons.append("作用域为全项目")
    requires_confirm = bool(reasons)

    est_seconds = sum(stage_counts.get(st, 0) * sec for st, sec in STAGE_SECONDS.items())
    est_jobs = sum(stage_counts.values())
    return {
        "scope": scope,
        "scope_label": scope_label(scope),
        "apply_to": apply_to,
        "changed_groups": [g for g in GROUP_STAGES if g in all_groups],
        "changed_labels": [GROUP_LABELS[g] for g in GROUP_STAGES if g in all_groups],
        "affected": affected,
        "unchanged": unchanged,
        "requires_confirm": requires_confirm,
        "confirm_reasons": reasons,
        "estimated_jobs": stage_counts,
        "estimated_total_jobs": est_jobs,
        "estimated_seconds": int(est_seconds),
        "note": "ETA 为粗略估算，真实耗时以 run 记录为准",
    }
