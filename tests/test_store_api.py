from __future__ import annotations

import json

import pytest

from app.core import store
from app.db.conn import connect


def _create(client, **body):
    r = client.post("/api/projects", json=body)
    return r


def _new_project(client, *, episodes=1, segs=3, template="T-PROJ-25DC-SUSPENSE", **extra):
    body = {"title": "测试项目", "template": template, "episodes": episodes,
            "segments_per_episode": segs, **extra}
    r = _create(client, **body)
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _pid(data):
    return data["project"]["id"]


# --------------------------------------------------------------------- auth / public
def test_health_version_no_auth_and_api_404(client_noauth, manju_env):
    """Local single-user mode: every API is reachable without a token."""
    st, token = manju_env
    r = client_noauth.get("/api/health")
    assert r.status_code == 200
    assert r.json()["ok"] is True and r.json()["status"] == "ok"

    # no token -> allowed
    r = client_noauth.get("/api/version")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["app_version"] and data["rules_version"] == "2.22"
    assert "home" not in data  # never leak filesystem paths

    # a stale/wrong token is simply ignored (no auth mode)
    r = client_noauth.get("/api/version", headers={"X-Manju-Token": "wrong"})
    assert r.status_code == 200
    r = client_noauth.get("/api/version", params={"token": token})
    assert r.status_code == 200
    # protected-looking endpoints are also open
    copy = dict(client_noauth.headers)
    client_noauth.headers.clear()
    try:
        assert client_noauth.get("/api/styles").status_code == 200
        assert client_noauth.get("/api/projects").status_code == 200
        assert client_noauth.get("/api/queue").status_code == 200
        assert client_noauth.get("/api/recipes").status_code == 200
    finally:
        client_noauth.headers.update(copy)

    # unknown API path is JSON 404, never the SPA shell
    r = client_noauth.get("/api/nope")
    assert r.status_code == 404
    assert r.json()["ok"] is False and r.json()["error"]["code"] == "E_NOT_FOUND"
    r = client_noauth.post("/api/projects/x/nope", json={})
    assert r.status_code == 404 and r.json()["ok"] is False

    # placeholder root when web/dist is absent
    r = client_noauth.get("/")
    assert r.status_code == 200
    assert r.json()["service"] == "manju-workbench"


def test_status_and_doctor_hermetic(client):
    r = client.get("/api/status")
    assert r.status_code == 200
    d = r.json()["data"]
    assert d["comfy"]["online"] is False  # conftest points at a closed port
    assert d["tela"]["online"] is False
    assert d["disk"]["free_gb"] > 0
    assert d["web_dist_exists"] is False

    r = client.get("/api/doctor")
    assert r.status_code == 200
    d = r.json()["data"]
    names = {c["name"] for c in d["checks"]}
    assert {"registry", "comfyui", "tela", "ffmpeg", "disk", "db"} <= names
    assert d["checks"][0]["name"] == "registry" and d["checks"][0]["ok"] is True


# --------------------------------------------------------------------- registry
def test_registry_endpoints(client):
    r = client.get("/api/styles")
    assert r.status_code == 200
    styles = r.json()["data"]["items"]
    assert {s["id"] for s in styles} == {"real_a", "real_b", "d25_c", "d25_e", "anime"}
    assert all("fourview_urls" in s for s in styles)

    r = client.get("/api/styles/real_a")
    assert r.status_code == 200 and r.json()["data"]["name"] == "真人A"
    r = client.get("/api/styles/nope")
    assert r.status_code == 404 and r.json()["error"]["code"] == "E_NOT_FOUND"

    r = client.get("/api/recipes", params={"kind": "video"})
    assert r.status_code == 200
    items = r.json()["data"]["items"]
    assert items and all(i["kind"] == "video" for i in items)
    r = client.get("/api/recipes", params={"kind": "image", "rating": "sfw"})
    assert {"R-IMG-H3-REAL", "R-IMG-25D-V1", "R-IMG-ANIME-V1", "R-IMG-25DE"} <= {i["id"] for i in r.json()["data"]["items"]}
    r = client.get("/api/recipes/R-IMG-H3-REAL")
    assert r.status_code == 200 and r.json()["data"]["builtin"] is True
    r = client.get("/api/recipes/nope")
    assert r.status_code == 404

    r = client.get("/api/models", params={"kind": "lora"})
    assert r.status_code == 200 and r.json()["data"]["total"] >= 5
    r = client.get("/api/models", params={"q": "minimax_h3"})
    assert any("minimax_h3" in m["id"] for m in r.json()["data"]["items"])

    r = client.get("/api/templates", params={"kind": "project"})
    assert r.status_code == 200
    assert len(r.json()["data"]["items"]) == 3
    r = client.get("/api/templates/T-PROJ-ACTION-COB")
    assert r.status_code == 200 and r.json()["data"]["builtin"] is True
    r = client.get("/api/templates/nope")
    assert r.status_code == 404

    r = client.post("/api/recipes", json={
        "id": "R-USER-TEST", "kind": "video", "name": "我的组合",
        "video": {"base": "minimax_h3_any_base.safetensors",
                  "steps": 12, "size": [1152, 640]},
    })
    assert r.status_code == 201, r.text
    assert r.json()["data"]["builtin"] is False
    # user recipe is visible in list + resolvable
    r = client.get("/api/recipes/R-USER-TEST")
    assert r.status_code == 200
    # id conflict with builtin
    r = client.post("/api/recipes", json={"id": "R-IMG-H3-REAL", "kind": "image"})
    assert r.status_code == 409


def test_template_save_import_export(client):
    r = client.post("/api/templates", json={
        "id": "T-USER-1", "kind": "project", "name": "我的模板",
        "definition": {"profile": "red", "style": "d25_c", "video_recipe": "R-VID-ANY-COB"},
    })
    assert r.status_code == 201, r.text
    r = client.get("/api/templates/T-USER-1")
    assert r.status_code == 200 and r.json()["data"]["builtin"] is False
    r = client.get("/api/templates/T-USER-1/export")
    assert r.status_code == 200
    exp = r.json()["data"]
    assert exp["definition"]["style"] == "d25_c"
    # import with unknown recipe -> warning, new id because builtin id exists
    r = client.post("/api/templates/import", json={
        "kind": "project", "name": "外部模板",
        "definition": {"image_recipe": "R-NOPE", "video_recipe": "R-VID-ANY-COB", "style": "d25_c"},
    })
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["imported"] is True and any("R-NOPE" in w for w in out["warnings"])
    r = client.post("/api/templates/import", json={"kind": "project", "name": "bad", "definition": {}})
    assert r.status_code == 200  # missing recipes only warns, not errors


# --------------------------------------------------------------------- projects
def test_project_lifecycle(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=3)
    pid = _pid(data)
    assert data["project"]["profile"] == "red"
    assert data["project"]["content_rating"] == "sfw"
    assert data["project"]["defaults"]["style"] == "d25_c"
    assert data["plan"]["video_recipe"] == "R-VID-ANY-COB"
    assert data["plan"]["image_recipe"] == "R-IMG-25D-V1"
    assert data["summary"]["segment_count"] == 3
    assert data["summary"]["episode_count"] == 1

    r = client.get("/api/projects")
    assert r.status_code == 200
    items = r.json()["data"]["items"]
    assert len(items) == 1 and items[0]["segment_count"] == 3 and items[0]["progress"]["total"] == 3

    r = client.get(f"/api/projects/{pid}")
    assert r.status_code == 200
    body = r.json()["data"]
    assert body["segment_count"] == 3 and len(body["episodes"]) == 1
    assert body["project"]["root_path"].endswith(pid)
    # exported project.json v2 exists on disk
    root = st.projects_dir / pid
    exported = json.loads((root / "project.json").read_text(encoding="utf-8"))
    assert exported["schema"] == "manju.project/v2" and exported["id"] == pid
    assert exported["active_branch"]["name"] == "main"

    r = client.get(f"/api/projects/{pid}/segments")
    assert r.status_code == 200
    segs = r.json()["data"]["items"]
    assert len(segs) == 3
    assert segs[0]["ep"] == 1 and segs[0]["idx"] == 1
    assert segs[0]["effective"]["video_recipe"] == "R-VID-ANY-COB"
    assert segs[0]["stage_states"]["prompts"] == "missing"

    r = client.get(f"/api/projects/{pid}/plan")
    assert r.status_code == 200 and r.json()["data"]["plan"]["style"] == "d25_c"
    r = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": 2})
    assert r.status_code == 200 and r.json()["data"]["plan"]["scope"] == {"ep": 1, "seg": 2}

    r = client.get(f"/api/projects/{pid}/plan/summary")
    assert r.status_code == 200
    s = r.json()["data"]
    assert s["counts"]["segments"] == 3 and len(s["summary"]) == 3
    assert all(x["validation"]["ok"] for x in s["summary"])

    # PATCH only metadata; defaults must go through /switch
    r = client.patch(f"/api/projects/{pid}", json={"title": "改名了"})
    assert r.status_code == 200 and r.json()["data"]["project"]["title"] == "改名了"
    r = client.patch(f"/api/projects/{pid}", json={"defaults": {"style": "real_a"}})
    assert r.status_code == 422
    r = client.patch(f"/api/projects/{pid}", json={"content_rating": "adult"})
    assert r.status_code == 422

    # events
    r = client.get(f"/api/projects/{pid}/events")
    assert r.status_code == 200
    types = [e["type"] for e in r.json()["data"]["items"]]
    assert "project.created" in types

    # manifest exists and is a v2 manifest
    r = client.get(f"/api/projects/{pid}/manifest")
    assert r.status_code == 200
    m = r.json()["data"]
    assert m["schema"] == "manju.manifest/v2" and m["project"] == pid
    assert set(m["segments"].keys()) == {"seg001", "seg002", "seg003"}

    # archive
    r = client.post(f"/api/projects/{pid}/archive")
    assert r.status_code == 200 and r.json()["data"]["project"]["status"] == "archived"

    # validation endpoint
    r = client.post(f"/api/projects/{pid}/validate")
    assert r.status_code == 200
    v = r.json()["data"]
    assert v["ok"] is True and v["errors"] == []


def test_create_validation_and_adult_consent(client):
    r = _create(client, title="")
    assert r.status_code == 422 and r.json()["error"]["code"] == "E_VALIDATION"
    r = _create(client, title="x", profile="nope")
    assert r.status_code == 422
    r = _create(client, title="x", template="T-NOPE")
    assert r.status_code == 422

    # adult content requires 18+ confirmation at creation (generic gate)
    r = _create(client, title="18+ 项目", profile="huang", content_rating="adult",
                style="real_a", image_recipe="R-IMG-H3-REAL", video_recipe="R-VID-ANY-COB",
                episodes=1, segments_per_episode=1)
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "E_CONFIRM_REQUIRED"
    assert r.json()["error"]["details"]["reason"] == "adult_consent"

    r = _create(client, title="18+ 项目", profile="huang", content_rating="adult",
                style="real_a", image_recipe="R-IMG-H3-REAL", video_recipe="R-VID-ANY-COB",
                episodes=1, segments_per_episode=1,
                adult_consent={"confirmed": True, "version": "2026-12-22"})
    assert r.status_code == 201, r.text
    data = r.json()["data"]
    pid = _pid(data)
    assert data["project"]["content_rating"] == "adult"
    assert data["project"]["adult_consent_at"] is not None
    assert data["project"]["adult_consent_version"] == "2026-12-22"
    assert data["plan"]["style"] == "real_a"
    assert data["plan"]["validation"]["ok"] is True, data["plan"]["validation"]["errors"]


def test_segment_switch_preview_apply_and_revision(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=4)
    pid = _pid(data)

    scope = {"kind": "segment", "ep": 1, "seg": 2}
    patch = {"video_recipe": "R-VID-NORMAL-PIKA"}
    r = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch,
                                                              "base_revision": 1})
    assert r.status_code == 200, r.text
    pv = r.json()["data"]
    assert pv["revision"] == 1
    assert pv["validation"]["ok"] is True, pv["validation"]["errors"]
    imp = pv["impact"]
    assert imp["changed_groups"] == ["video"]
    assert [(a["ep"], a["seg"]) for a in imp["affected"]] == [(1, 2)]
    assert imp["affected"][0]["stages"] == ["video", "finish"]
    assert imp["requires_confirm"] is False
    assert len(imp["unchanged"]) == 3
    assert pv["effective_plan"]["video_recipe"] == "R-VID-NORMAL-PIKA"
    assert pv["plans"][0]["plan"]["video_recipe"] == "R-VID-NORMAL-PIKA"

    # preview did not mutate anything
    p = client.get(f"/api/projects/{pid}").json()["data"]["project"]
    assert p["revision"] == 1
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[1]["effective"]["video_recipe"] == "R-VID-ANY-COB"

    # stale base_revision rejected
    r = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch,
                                                              "base_revision": 99})
    assert r.status_code == 409 and r.json()["error"]["code"] == "E_REVISION_CONFLICT"

    # apply
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch,
                                                         "base_revision": 1, "apply": "plan"})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["revision"] == 2
    assert out["applied"] == "plan" and out["run_id"] is None and out["job_ids"] == []
    assert out["impact"]["affected"][0]["stages"] == ["video", "finish"]

    # only segment 2 changed; others keep project defaults
    plan2 = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": 2}).json()["data"]["plan"]
    plan1 = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": 1}).json()["data"]["plan"]
    assert plan2["video_recipe"] == "R-VID-NORMAL-PIKA"
    assert plan2["video"]["steps"] == 6 and plan2["video"]["sampler"] == "lcm"
    assert plan1["video_recipe"] == "R-VID-ANY-COB"
    assert plan2["plan_hash"] != plan1["plan_hash"]

    # segment view reflects stale markers + stored plan hash
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert segs[1]["effective"]["video_recipe"] == "R-VID-NORMAL-PIKA"
    assert segs[1]["status"] == "draft"  # draft segments are not marked stale
    assert segs[0]["effective"]["video_recipe"] == "R-VID-ANY-COB"

    # events recorded
    events = client.get(f"/api/projects/{pid}/events").json()["data"]["items"]
    assert any(e["type"] == "plan.switched" for e in events)
    sw = [e for e in events if e["type"] == "plan.switched"][-1]
    assert sw["payload"]["scope"] == scope
    assert sw["payload"]["override_id"] == out["override_id"]
    assert sw["payload"]["impact"]["changed_groups"] == ["video"]

    # stale expected_plan_hash rejected
    r = client.post(f"/api/projects/{pid}/plan/preview", json={
        "scope": {"kind": "segment", "ep": 1, "seg": 1},
        "patch": {"video_recipe": "R-VID-NORMAL-TURBO8"},
        "expected_plan_hash": "deadbeef",
    })
    assert r.status_code == 409 and r.json()["error"]["code"] == "E_CONFLICT"


def test_confirm_threshold_from_segment(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=4)
    pid = _pid(data)
    scope = {"kind": "from_segment", "ep": 1, "seg": 1}
    patch = {"video_recipe": "R-VID-NORMAL-PIKA"}

    pv = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch}).json()["data"]
    assert len(pv["impact"]["affected"]) == 4
    assert pv["impact"]["requires_confirm"] is True
    assert any("超过自动上限" in r for r in pv["impact"]["confirm_reasons"])
    assert pv["validation"]["ok"] is True

    # apply without confirm -> 409 with impact details
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch})
    assert r.status_code == 409
    body = r.json()
    assert body["error"]["code"] == "E_CONFIRM_REQUIRED"
    assert len(body["error"]["details"]["impact"]["affected"]) == 4
    assert body["error"]["details"]["impact"]["requires_confirm"] is True

    # apply with confirm -> 4 affected, override is from_segment
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch, "confirm": True})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["revision"] == 2
    assert len(out["impact"]["affected"]) == 4
    for seg in (1, 2, 3, 4):
        plan = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": seg}).json()["data"]["plan"]
        assert plan["video_recipe"] == "R-VID-NORMAL-PIKA"
        assert plan["sources"]["video_recipe"]["source"].startswith("override:from_segment")

    # future-only apply: no affected segments, override still saved for future segments
    scope2 = {"kind": "episode", "ep": 1}
    patch2 = {"video_recipe": "R-VID-NORMAL-TURBO8"}
    pv = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope2, "patch": patch2,
                                                               "apply_to": "future"}).json()["data"]
    assert pv["impact"]["affected"] == []
    assert pv["impact"]["requires_confirm"] is False
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope2, "patch": patch2,
                                                         "apply_to": "future"})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["revision"] == 3 and out["apply_to"] == "future"
    assert out["impact"]["affected"] == []
    # existing segment plans unchanged (segment-level override still wins over episode override)
    plan1 = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": 1}).json()["data"]["plan"]
    assert plan1["video_recipe"] == "R-VID-NORMAL-PIKA"


def test_style_switch_requires_confirm_and_ack(client, manju_env):
    st, _token = manju_env
    r = _create(client, title="换风格", profile="red", defaults={"style": "d25_c"},
                episodes=1, segments_per_episode=3)
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    assert r.json()["data"]["plan"]["image_recipe"] == "R-IMG-25D-V1"

    scope = {"kind": "project"}
    patch = {"style": "real_a"}
    pv = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch}).json()["data"]
    assert pv["validation"]["ok"] is True
    imp = pv["impact"]
    assert imp["changed_groups"] == ["image", "style"]
    assert imp["requires_confirm"] is True
    assert any("换画风" in r for r in imp["confirm_reasons"])
    assert pv["effective_plan"]["style"] == "real_a"
    assert pv["effective_plan"]["image_recipe"] == "R-IMG-H3-REAL"
    # C16 warning for reference recipe requires ack
    codes = {w["code"] for w in pv["validation"]["warns"]}
    assert "C16" in codes

    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch})
    assert r.status_code == 409 and r.json()["error"]["code"] == "E_CONFIRM_REQUIRED"

    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch, "confirm": True})
    assert r.status_code == 409 and r.json()["error"]["code"] == "E_ACK_REQUIRED"
    assert any(w["code"] == "C16" for w in r.json()["error"]["details"]["warnings"])

    r = client.post(f"/api/projects/{pid}/switch", json={
        "scope": scope, "patch": patch, "confirm": True, "ack_warnings": ["C16"],
    })
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["revision"] == 2
    assert out["plan"]["style"] == "real_a"
    assert out["plan"]["image_recipe"] == "R-IMG-H3-REAL"
    assert all(a["ep"] == 1 for a in out["impact"]["affected"])
    assert len(out["impact"]["affected"]) == 3

    # persisted override applies to every segment
    for seg in (1, 2, 3):
        plan = client.get(f"/api/projects/{pid}/plan", params={"ep": 1, "seg": seg}).json()["data"]["plan"]
        assert plan["style"] == "real_a" and plan["image_recipe"] == "R-IMG-H3-REAL"


def test_c01_and_validation_errors_block_switch(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=2)
    pid = _pid(data)
    scope = {"kind": "segment", "ep": 1, "seg": 1}
    # accelerated base + Pika -> C01 hard error
    patch = {"video_recipe": "R-VID-NORMAL-TURBO8", "video": {"loras": [
        {"name": "pika_h3_flex_ref2va_v1_bf16.safetensors", "strength": 1.0, "group": "accel"},
        {"name": "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", "strength": 1.0, "group": "accel"},
    ]}}
    r = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch})
    assert r.status_code == 200, r.text
    pv = r.json()["data"]
    assert pv["validation"]["ok"] is False
    assert any(e["code"] == "C01" for e in pv["validation"]["errors"])

    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch, "confirm": True})
    assert r.status_code == 422, r.text
    body = r.json()
    assert body["error"]["code"] == "E_VALIDATION"
    assert any(e["code"] == "C01" for e in body["error"]["details"]["errors"])
    # nothing applied
    assert client.get(f"/api/projects/{pid}").json()["data"]["project"]["revision"] == 1

    # missing model recipe / unknown recipe -> C16 / C08
    r = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope,
                                                               "patch": {"video_recipe": "R-NOPE"}})
    pv = r.json()["data"]
    assert any(e["code"] == "C16" for e in pv["validation"]["errors"])


def test_sfw_to_adult_switch_consent_flow(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=2)
    pid = _pid(data)
    scope = {"kind": "segment", "ep": 1, "seg": 1}
    patch = {"content_rating": "adult", "style": "real_a",
             "image_recipe": "R-IMG-H3-REAL", "video_recipe": "R-VID-ANY-COB"}

    pv = client.post(f"/api/projects/{pid}/plan/preview", json={"scope": scope, "patch": patch}).json()["data"]
    assert pv["validation"]["ok"] is False
    assert pv["validation"]["needs_adult_consent"] is True
    assert any(e["code"] == "C13" for e in pv["validation"]["errors"])

    # apply without consent -> 409 E_CONFIRM_REQUIRED (not 422)
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch,
                                                         "confirm": True, "ack_warnings": ["*"]})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFIRM_REQUIRED"
    assert r.json()["error"]["details"]["reason"] == "adult_consent"

    # one-shot with consent + confirm + ack (C05 warning for d25_c + 受限质感 lora)
    r = client.post(f"/api/projects/{pid}/switch", json={
        "scope": scope, "patch": patch, "confirm": True, "ack_warnings": ["*"],
        "adult_consent": {"confirmed": True, "version": "2026-12-22"},
    })
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["plan"]["content_rating"] == "adult"
    assert out["validation"]["ok"] is True

    p = client.get(f"/api/projects/{pid}").json()["data"]["project"]
    assert p["adult_consent_at"] is not None
    # consent is persisted: a second adult switch no longer needs adult_consent
    r = client.post(f"/api/projects/{pid}/switch", json={
        "scope": {"kind": "segment", "ep": 1, "seg": 2},
        "patch": {"content_rating": "adult", "style": "real_a",
                  "image_recipe": "R-IMG-H3-REAL", "video_recipe": "R-VID-ANY-COB"},
        "confirm": True, "ack_warnings": ["*"],
    })
    assert r.status_code == 200, r.text


def test_rerun_creates_run_and_jobs(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=2)
    pid = _pid(data)
    scope = {"kind": "segment", "ep": 1, "seg": 1}
    patch = {"video_recipe": "R-VID-NORMAL-PIKA"}
    r = client.post(f"/api/projects/{pid}/switch", json={"scope": scope, "patch": patch,
                                                         "apply": "rerun", "confirm": True,
                                                         "ack_warnings": ["*"]})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["applied"] == "rerun"
    assert out["run_id"] and len(out["job_ids"]) == 2  # video + finish
    conn = connect(st.db_path)
    try:
        run = conn.execute("SELECT * FROM runs WHERE id=?", (out["run_id"],)).fetchone()
        assert run["status"] == "queued" and run["kind"] == "switch_rerun"
        jobs = conn.execute("SELECT stage, status, recipe_id FROM jobs WHERE run_id=? ORDER BY stage", (out["run_id"],)).fetchall()
        assert {j["stage"] for j in jobs} == {"video", "finish"}
        assert all(j["status"] == "queued" for j in jobs)
    finally:
        conn.close()
    events = client.get(f"/api/projects/{pid}/events").json()["data"]["items"]
    assert any(e["type"] == "run.created" for e in events)


def test_events_sse_and_validation_endpoint(client, manju_env):
    st, _token = manju_env
    data = _new_project(client, segs=2)
    pid = _pid(data)
    # SSE stream emits existing events then closes when client disconnects
    with client.stream("GET", f"/api/events", params={"project": pid}) as resp:
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("text/event-stream")
        first = ""
        for chunk in resp.iter_text():
            first += chunk
            if "project.created" in first or len(first) > 2000:
                break
        assert "retry: 2000" in first
        assert "project.created" in first
        data_line = next(ln for ln in first.splitlines() if ln.startswith("data: "))
        payload = json.loads(data_line[len("data: "):])
        assert payload["project_id"] == pid and payload["type"] == "project.created"

    # validate project flags errors if an invalid override was inserted directly
    conn = connect(st.db_path)
    try:
        with conn:
            store._insert_override(conn, pid, {
                "scope": "segment", "ep": 1, "seg": 1,
                "patch": {"video_recipe": "R-VID-NORMAL-TURBO8", "video": {"loras": [
                    {"name": "pika_h3_flex_ref2va_v1_bf16.safetensors", "strength": 1.0},
                    {"name": "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", "strength": 1.0},
                ]}},
            }, seq=99)
    finally:
        conn.close()
    v = client.post(f"/api/projects/{pid}/validate").json()["data"]
    assert v["ok"] is False
    assert any(e["code"] == "C01" for e in v["errors"])
