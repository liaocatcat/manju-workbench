from __future__ import annotations

from app.core import hashing


def test_plan_hash_stable_and_ignores_presentation():
    a = {
        "video": {"base": "x", "steps": 8, "loras": [{"name": "pika", "strength": 1.0}]},
        "image": {"size": [1152, 640]},
        "sources": {"video": {"source": "project"}},
        "warnings": ["w"],
        "resolved_at": "2026-12-22T00:00:00Z",
        "plan_hash": "old",
    }
    b = {
        "image": {"size": [1152, 640]},
        "video": {"loras": [{"strength": 1.0, "name": "pika"}], "steps": 8, "base": "x"},
        "sources": {"video": {"source": "style"}},
        "notes": "different",
    }
    assert hashing.plan_hash(a) == hashing.plan_hash(b)


def test_plan_hash_changes_with_execution_values():
    a = {"video": {"base": "x", "steps": 8}}
    b = {"video": {"base": "x", "steps": 10}}
    assert hashing.plan_hash(a) != hashing.plan_hash(b)


def test_plan_hash_normalizes_slashes_and_floats():
    a = {"image": {"path": "a\\b.png", "cfg": 1.0}}
    b = {"image": {"path": "a/b.png", "cfg": 1}}
    assert hashing.plan_hash(a) == hashing.plan_hash(b)


def test_combo_hash_only_execution_keys():
    a = {"base": "x", "steps": 8, "name": "foo", "status": "active", "loras": []}
    b = {"base": "x", "steps": 8, "name": "bar", "status": "candidate"}
    assert hashing.combo_hash(a) == hashing.combo_hash(b)
    c = {"base": "x", "steps": 9}
    assert hashing.combo_hash(a) != hashing.combo_hash(c)


def test_combo_hash_accepts_nested_video():
    nested = {"video": {"base": "x", "steps": 8}}
    flat = {"base": "x", "steps": 8}
    assert hashing.combo_hash(nested) == hashing.combo_hash(flat)


def test_content_key_changes_on_every_dependency():
    base = dict(stage="video", target="seg_001_004", project="p1", ep=1, seg=4,
                combo="c1", prompt_hash="p1", keyframe_sha="k1", seed=42, mode="i2va")
    k = hashing.content_key(**base)
    assert k.startswith("v2:video:seg_001_004:")
    assert hashing.content_key(**{**base, "combo": "c2"}) != k
    assert hashing.content_key(**{**base, "keyframe_sha": "k2"}) != k
    assert hashing.content_key(**{**base, "seed": 43}) != k
    assert hashing.content_key(**{**base, "mode": "ref2va"}) != k


def test_stage_plan_hash_isolated_by_stage():
    plan = {"style": "d25_c", "video": {"steps": 8}, "image": {"steps": 18},
            "finish": {"speedup": 1.25}}
    h = {st: hashing.stage_plan_hash(plan, st) for st in ("prompts", "assets", "keyframes", "video", "finish")}
    assert len(set(h.values())) == 5
    changed = {**plan, "video": {"steps": 10}}
    assert hashing.stage_plan_hash(changed, "video") != h["video"]
    assert hashing.stage_plan_hash(changed, "assets") == h["assets"]
