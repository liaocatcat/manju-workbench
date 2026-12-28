"""ComfyUI VRAM cleanup: idle timer + pre-submit /free calls.

The worker must never unload models while a job is running/pending, but when
ComfyUI is idle it periodically calls ``POST /free``; every task submission
also asks ComfyUI to unload models first (best effort).
"""
from __future__ import annotations

import time

import pytest

from tests.fake_comfy import FakeComfy


@pytest.fixture()
def idle_env(tmp_path, monkeypatch):
    from app.config import Settings, reset_settings
    from app.db.conn import init_db

    fake = FakeComfy()
    fake.start()
    home = tmp_path / "home"
    env = {
        "MANJU_HOME": str(home),
        "MANJU_PROJECTS_DIR": str(home / "projects"),
        "MANJU_DATA_DIR": str(home / "data"),
        "MANJU_LOGS_DIR": str(home / "logs"),
        "MANJU_EXPORTS_DIR": str(home / "exports"),
        "MANJU_REGISTRY_DIR": str(home / "registry"),
        "MANJU_WEB_DIST": str(home / "web" / "dist"),
        "MANJU_DB_PATH": str(home / "data" / "workbench.db"),
        "MANJU_TOKEN_FILE": str(home / "data" / "token.txt"),
        "COMFY_URL": fake.url,
        "TELA_SERVE_URL": "http://127.0.0.1:18190",
        "TELA_EXE": str(home / "no-tela.exe"),
        "MANJU_WORKER": "0",
        "COMFY_IDLE_FREE": "1",
        "COMFY_IDLE_FREE_GRACE": "0.15",
        "COMFY_IDLE_FREE_INTERVAL": "0.25",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    reset_settings()
    st = Settings()
    st.ensure_dirs()
    init_db(st)
    try:
        yield st, fake
    finally:
        reset_settings()
        fake.stop()


def _wait(predicate, timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("condition not met in %.1fs" % timeout)


def test_idle_worker_frees_vram_after_grace_and_repeats(idle_env):
    from app.core.jobs import Worker

    st, fake = idle_env
    w = Worker(st, poll_interval=0.02, worker_id="idle-test")
    w.start()
    try:
        _wait(lambda: fake.state.freed >= 1)
        assert fake.state.free_payloads[0] == {"unload_models": True, "free_memory": True}
        # Repeats while ComfyUI stays idle.
        _wait(lambda: fake.state.freed >= 2)
        info = w.info()["worker"]["idle_free"]
        assert info["enabled"] is True
        assert info["grace_seconds"] == 0.15 and info["interval_seconds"] == 0.25
        assert info["count"] >= 2
        assert info["last_ok"] is True and info["last_at"]
        assert info["last_error"] is None
    finally:
        w.stop()


def test_idle_worker_does_not_free_while_comfy_queue_busy(idle_env):
    from app.core.jobs import Worker

    st, fake = idle_env
    # An external ComfyUI job occupies the queue.
    fake.state.queue_running.append([1, "external-job", {}, [], []])
    w = Worker(st, poll_interval=0.02, worker_id="idle-busy")
    w.start()
    try:
        time.sleep(0.4)  # > grace
        assert fake.state.freed == 0
        fake.state.queue_running.clear()
        _wait(lambda: fake.state.freed >= 1)
        assert fake.state.free_payloads[0] == {"unload_models": True, "free_memory": True}
    finally:
        w.stop()


def test_idle_free_can_be_disabled(idle_env, monkeypatch):
    from app.core.jobs import Worker

    st, fake = idle_env
    monkeypatch.setenv("COMFY_IDLE_FREE", "0")
    w = Worker(st, poll_interval=0.02, worker_id="idle-off")
    w.start()
    try:
        time.sleep(0.35)
        assert fake.state.freed == 0
        assert w.info()["worker"]["idle_free"]["enabled"] is False
    finally:
        w.stop()
