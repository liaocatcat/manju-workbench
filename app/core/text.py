"""Dialogue duration budget and frame snapping (v2 §5.5 / §7.3).

Single source of truth for speech rate: v2.21 #55 ``字数/4.0 + 1.6`` with a
hard cap of 4.5 chars/sec.  6.0 is only a 1.25x delivery rhythm target and 4.1
is an external observed reference, not a formula.
"""
from __future__ import annotations

import math

from app.core.profiles import (
    SPEECH_RATE_BASE_SEC,
    SPEECH_RATE_CHARS_PER_SEC,
    SPEECH_RATE_MAX,
)


def estimate_duration(chars: int) -> float:
    """Expected spoken duration in seconds for ``chars`` Chinese characters."""
    return round(max(0, int(chars)) / SPEECH_RATE_CHARS_PER_SEC + SPEECH_RATE_BASE_SEC, 2)


def max_chars_for(duration_sec: float) -> int:
    """Maximum characters that fit ``duration_sec`` under the formula."""
    return max(0, int(math.floor((float(duration_sec) - SPEECH_RATE_BASE_SEC) * SPEECH_RATE_CHARS_PER_SEC)))


def chars_per_sec(chars: int, duration_sec: float) -> float:
    if duration_sec <= 0:
        return 0.0
    return round(int(chars) / float(duration_sec), 2)


def check_dialogue_budget(chars: int, duration_sec: float) -> dict:
    """Return a small validation dict for one segment's dialogue."""
    est = estimate_duration(chars)
    cps = chars_per_sec(chars, duration_sec)
    issues = []
    if chars and cps > SPEECH_RATE_MAX + 1e-6:
        issues.append({"code": "D-OVER", "message": f"语速 {cps} 字/秒 > 硬上限 {SPEECH_RATE_MAX}"})
    if chars and est > float(duration_sec) + 0.05:
        issues.append({"code": "D-LONG", "message": f"按 4.0+1.6 估算需 {est}s > 段长 {duration_sec}s"})
    return {"ok": not issues, "chars": int(chars), "duration_sec": float(duration_sec),
            "estimated_sec": est, "chars_per_sec": cps,
            "max_chars": max_chars_for(duration_sec), "issues": issues}


def request_frames(duration_sec: float, fps: int = 24) -> int:
    """ComfyUI request frames: ceil(duration * fps)."""
    return max(1, int(math.ceil(float(duration_sec) * int(fps))))


def snap_frames(frames: int, grid: int = 17, offset: int = 5) -> int:
    """Snap to the H3 17k+5 grid (model-internal / tela rule)."""
    n = max(5, int(frames))
    rem = n % grid
    if rem <= offset:
        return n + (offset - rem)
    return n + (grid - rem + offset)


def frames_for_duration(duration_sec: float, fps: int = 24) -> dict:
    req = request_frames(duration_sec, fps)
    snapped = snap_frames(req)
    return {"requested_frames": req, "snapped_frames": snapped,
            "duration_sec": round(snapped / float(fps), 3),
            "fps": int(fps), "grid": "17n+5"}
