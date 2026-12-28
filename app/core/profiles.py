"""Built-in profile and motion defaults (v2 §5.5).

Profiles are *defaults + gate presets*, never model allowlists.  Image/video
recipe defaults deliberately live on style packs (so switching style also
switches the recommended recipes) and on project defaults/overrides.
"""
from __future__ import annotations

from typing import Any

PROFILES: dict[str, dict[str, Any]] = {
    "red": {
        "label": "标准 SFW 档（默认）",
        "defaults": {
            "content_rating": "sfw",
            "style": "d25_c",
            "motion": "dialogue",
            "aspect": "9:16",
            "fps": 24,
            "segment_seconds": 8,
            "mode": "ref2va",
            "playback_rate": 1.0,
            "keyframe_recipe": "R-KF-COMPOSE-QWEN",
            "finish_recipe": "FT-STD-HARDSUB",
            "prompt_template": "PT-H3-REF2VA-BASE",
            "toolchain": "comfy",
            "keyframe_policy": "keyframe_compose",
            "quality_profile": "production",
        },
        "gates": {"content": "sfw", "narrative": "manju_v2_22"},
        "model_restriction": "none",
    },
    "huang": {
        "label": "18+ 分级档（公开示例不含 18+ 配方）",
        "defaults": {
            "content_rating": "adult",
            "style": "d25_c",
            "motion": "dialogue",
            "aspect": "9:16",
            "fps": 24,
            "segment_seconds": 10,
            # The public starter registry ships no 18+ recipes or styles;
            # supply your own compliant recipes and assets (C13 gate applies).
            "mode": "ref2va",
            "playback_rate": 1.0,
            "keyframe_recipe": "R-KF-COMPOSE-QWEN",
            "finish_recipe": "FT-STD-HARDSUB",
            "prompt_template": "PT-H3-REF2VA-BASE",
            "toolchain": "comfy",
            "keyframe_policy": "keyframe_compose",
            "quality_profile": "production",
        },
        "gates": {"content": "adult", "narrative": "manju_v2_22", "adult_18plus": True},
        "model_restriction": "none",
    },
    "custom": {
        "label": "自定义",
        "defaults": {
            "content_rating": "sfw",
            "style": "d25_c",
            "motion": "dialogue",
            "aspect": "9:16",
            "fps": 24,
            "segment_seconds": 8,
            "mode": "ref2va",
            "playback_rate": 1.0,
            "keyframe_recipe": "R-KF-COMPOSE-QWEN",
            "finish_recipe": "FT-STD-HARDSUB",
            "prompt_template": "PT-H3-REF2VA-BASE",
            "toolchain": "comfy",
            "keyframe_policy": "keyframe_compose",
            "quality_profile": "production",
        },
        "gates": {"content": "sfw", "narrative": "manju_v2_22"},
        "model_restriction": "none",
    },
}

MOTION_DEFAULTS: dict[str, dict[str, Any]] = {
    "dialogue": {
        "action_family": None,
        "slow_motion": {"max_times": 0, "max_total_sec": 0.0},
    },
    "action": {
        "action_family": "mma",
        "slow_motion": {"max_times": 0, "max_total_sec": 0.0},
    },
    "intimate": {
        "action_family": None,
        "slow_motion": {"max_times": 0, "max_total_sec": 0.0},
    },
    "high_dynamic": {
        "action_family": "high_dynamic",
        "slow_motion": {"max_times": 2, "max_total_sec": 0.6, "only_on_contact": True},
    },
    "hero": {
        "action_family": None,
        "slow_motion": {"max_times": 0, "max_total_sec": 0.0},
    },
    "custom": {
        "action_family": None,
        "slow_motion": {"max_times": 0, "max_total_sec": 0.0},
    },
}

# System fallbacks (lowest layer).  Recipe selectors are intentionally absent:
# style packs / project defaults / overrides decide them.
SYSTEM_DEFAULTS: dict[str, Any] = {
    "profile": "red",
    "content_rating": "sfw",
    "aspect": "9:16",
    "fps": 24,
    "segment_seconds": 8,
    "mode": "ref2va",
    "playback_rate": 1.0,
    "toolchain": "comfy",
    "keyframe_policy": "keyframe_compose",
    "quality_profile": "production",
    "finish_recipe": "FT-STD-HARDSUB",
}

# Confirmation threshold (D6): <=3 segments auto; >=4 confirm.
AUTO_CONFIRM_MAX_SEGS = 3

# Standard content/quality constants shared by validator / stages.
SPEECH_RATE_CHARS_PER_SEC = 4.0
SPEECH_RATE_BASE_SEC = 1.6
SPEECH_RATE_MAX = 4.5
MIN_VIDEO_MP = 0.7
MAX_VIDEO_FRAMES = 362
DEFAULT_VIDEO_MAX_SEC = 15.0
ACTION_DEFAULT_MAX_SEC = 10.0
ACTION_EXTENDED_MAX_SEC = 15.08
