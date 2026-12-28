from __future__ import annotations

from app.core import text


def test_estimate_duration_formula():
    # v2.21 #55: chars/4.0 + 1.6
    assert text.estimate_duration(0) == 1.6
    assert text.estimate_duration(41) == 11.85
    assert text.estimate_duration(16) == 5.6


def test_max_chars_for():
    assert text.max_chars_for(15.0) == 53
    assert text.max_chars_for(5.0) == 13
    assert text.max_chars_for(1.0) == 0


def test_check_dialogue_budget():
    ok = text.check_dialogue_budget(20, 8.0)
    assert ok["ok"] and ok["estimated_sec"] == 6.6 and ok["chars_per_sec"] == 2.5
    over = text.check_dialogue_budget(40, 8.0)
    assert not over["ok"]
    assert any(i["code"] == "D-OVER" for i in over["issues"])
    assert any(i["code"] == "D-LONG" for i in over["issues"])


def test_frames_for_duration_grid():
    for dur in (5, 6, 8, 10, 12, 15):
        info = text.frames_for_duration(dur, 24)
        assert info["snapped_frames"] % 17 == 5
        assert info["snapped_frames"] >= info["requested_frames"]
        assert info["snapped_frames"] - info["requested_frames"] < 17
    assert text.frames_for_duration(5, 24)["requested_frames"] == 120
    assert text.frames_for_duration(5, 24)["snapped_frames"] == 124
    assert text.frames_for_duration(8, 24)["snapped_frames"] == 192
    assert text.frames_for_duration(10, 24)["snapped_frames"] == 243
    assert text.frames_for_duration(15, 24)["snapped_frames"] == 362


def test_snap_frames_edges():
    assert text.snap_frames(5) == 5
    assert text.snap_frames(120) == 124
    assert text.snap_frames(192) == 192
    assert text.snap_frames(193) == 209
    assert text.snap_frames(1) == 5
