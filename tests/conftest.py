"""Shared pytest fixtures for the workbench tests."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.helpers.mini_registry import write_mini_registry  # noqa: E402


@pytest.fixture()
def manju_env(tmp_path, monkeypatch):
    """Isolated home directory; returns (Settings, token)."""
    from app.config import Settings, reset_settings

    home = tmp_path / "home"
    monkeypatch.setenv("MANJU_HOME", str(home))
    monkeypatch.setenv("MANJU_PROJECTS_DIR", str(home / "projects"))
    monkeypatch.setenv("MANJU_DATA_DIR", str(home / "data"))
    monkeypatch.setenv("MANJU_LOGS_DIR", str(home / "logs"))
    monkeypatch.setenv("MANJU_EXPORTS_DIR", str(home / "exports"))
    monkeypatch.setenv("MANJU_REGISTRY_DIR", str(home / "registry"))
    monkeypatch.setenv("MANJU_WEB_DIST", str(home / "web" / "dist"))
    monkeypatch.setenv("MANJU_DB_PATH", str(home / "data" / "workbench.db"))
    monkeypatch.setenv("MANJU_TOKEN_FILE", str(home / "data" / "token.txt"))
    # Hermetic service probes: never touch the live 8188 / tela from unit tests.
    monkeypatch.setenv("COMFY_URL", "http://127.0.0.1:18189")
    monkeypatch.setenv("TELA_SERVE_URL", "http://127.0.0.1:18190")
    monkeypatch.setenv("TELA_EXE", str(home / "no-tela.exe"))
    monkeypatch.setenv("MANJU_WORKER", "0")  # tests drive the worker explicitly
    reset_settings()
    st = Settings()
    st.ensure_dirs()
    write_mini_registry(st.registry_dir)
    token = st.read_token()
    yield st, token
    reset_settings()


@pytest.fixture()
def reg(manju_env):
    """Loaded mini registry (hermetic)."""
    from app.registry.loader import load_registry

    st, _token = manju_env
    return load_registry(st, force=True)


@pytest.fixture()
def client(manju_env):
    from fastapi.testclient import TestClient

    from app.main import create_app

    st, token = manju_env
    app = create_app(st)
    with TestClient(app) as c:
        c.headers.update({"X-Manju-Token": token})
        yield c


@pytest.fixture()
def client_noauth(manju_env):
    from fastapi.testclient import TestClient

    from app.main import create_app

    st, _token = manju_env
    app = create_app(st)
    with TestClient(app) as c:
        yield c
