"""Canonical hashing for plans, combos and idempotency (v2 §4.2 / §6.5)."""
from __future__ import annotations

import hashlib
import json
import unicodedata
from typing import Any

# Fields excluded from plan_hash canonicalisation (presentation / provenance).
_PLAN_STRIP_KEYS = {
    "resolved_at", "sources", "warnings", "notes", "provenance", "ui",
    "estimated_seconds", "status", "tags", "name", "description", "created_at",
    "updated_at", "plan_hash", "combo_hash", "recipe_hash", "stage_plan_hash",
    "deps_hash", "registry_fingerprint", "rules_version", "source", "layer",
    "exported_at", "revision",
}

# Execution-relevant fields for combo_hash.
_COMBO_KEYS = (
    "engine", "base", "clip", "clip_type", "vae", "audio_vae", "accelerator",
    "accelerator_kind", "accelerator_mode", "loras", "steps", "cfg", "sampler",
    "scheduler", "sigmas", "shift", "shift_video", "shift_audio", "size",
    "frames", "fps", "mode", "corrector", "refmod", "toolchain", "negative",
    "prompt_lang", "builder_version", "workflow_sha", "quality_profile",
)


def _clean(value: Any) -> Any:
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k in _PLAN_STRIP_KEYS:
                continue
            if v is None:
                continue
            out[str(k)] = _clean(v)
        return out
    if isinstance(value, (list, tuple)):
        return [_clean(v) for v in value]
    if isinstance(value, str):
        return unicodedata.normalize("NFC", value).strip().replace("\\", "/")
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def canonical(value: Any) -> str:
    return json.dumps(_clean(value), sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, default=str)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def short_hash(text: str, n: int = 16) -> str:
    return sha256_text(text)[:n]


def plan_hash(plan: dict) -> str:
    """Hash of resolved values + selected recipe IDs (stable across key order/source)."""
    return short_hash(canonical(plan))


def stage_plan_hash(plan: dict, stage: str) -> str:
    keys = {
        "prompts": ("prompt_template", "action_template", "style", "motion",
                    "content_rating", "profile", "aspect", "segment_seconds", "mode",
                    "prompt_dialect"),
        "assets": ("style", "image", "content_rating", "image_recipe"),
        "keyframes": ("keyframe", "keyframe_recipe", "keyframe_policy", "style",
                      "image", "aspect", "refmod", "refmods", "motion", "content_rating"),
        "video": ("video", "video_recipe", "mode", "motion", "content_rating",
                  "toolchain", "refmods", "frames", "fps", "size", "duration_sec", "seed"),
        "finish": ("finish", "finish_recipe", "playback_rate", "delivery"),
    }[stage]
    slice_ = {k: plan.get(k) for k in keys if k in plan}
    return short_hash(canonical({"stage": stage, "slice": slice_}))


def combo_hash(params: dict) -> str:
    """Hash of every execution-relevant parameter (see _COMBO_KEYS)."""
    def _add(target: dict, source: dict) -> None:
        for k in _COMBO_KEYS:
            v = source.get(k)
            if v is None or v == [] or v == {} or v == "":
                continue
            target.setdefault(k, v)

    picked: dict[str, Any] = {}
    _add(picked, params)
    # nested params (e.g. {"video": {...}}) also accepted
    if isinstance(params.get("video"), dict):
        _add(picked, params["video"])
    return short_hash(canonical(picked))


def recipe_hash(recipe: dict) -> str:
    return short_hash(canonical(recipe))


def content_key(*, stage: str, target: str, project: str, ep: int | None,
                seg: int | None, combo: str = "", prompt_hash: str = "",
                keyframe_sha: str = "", asset_sha: str = "", seed: int | None = None,
                mode: str = "", deps_hash: str = "") -> str:
    payload = {
        "v": 2, "stage": stage, "target": target, "project": project, "ep": ep,
        "seg": seg, "combo": combo, "prompt_hash": prompt_hash,
        "keyframe_sha": keyframe_sha, "asset_sha": asset_sha, "seed": seed,
        "mode": mode, "deps_hash": deps_hash,
    }
    return f"v2:{stage}:{target}:{short_hash(canonical(payload))}"
