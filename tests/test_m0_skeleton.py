"""M0 skeleton tests: health, auth, status envelope."""
from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import create_app


def test_health_is_public(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["ok"] is True
    assert r.json()["status"] == "ok"


def test_status_needs_no_token(manju_env):
    """Local single-user mode: no auth/token required on any API."""
    st, _token = manju_env
    app = create_app(st)
    with TestClient(app) as c:
        r = c.get("/api/status")
        assert r.status_code == 200, r.text
        assert r.json()["ok"] is True
        assert r.json()["data"]["app_version"]


def test_status_reports_dependencies(client, manju_env):
    st, _token = manju_env
    # point comfy at an unused local port so the probe is fast and deterministic
    st.comfy_url = "http://127.0.0.1:9"
    r = client.get("/api/status")
    assert r.status_code == 200
    data = r.json()["data"]
    assert data["app_version"]
    assert data["rules_version"] == "2.22"
    assert data["comfy"]["online"] is False
    assert "disk" in data
    assert data["web_dist_exists"] is False


def test_version(client):
    r = client.get("/api/version")
    assert r.status_code == 200
    assert r.json()["data"]["rules_version"] == "2.22"
