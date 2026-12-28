"""ComfyUI console capture + history diagnostics (read-only)."""
from __future__ import annotations

from datetime import datetime, timedelta

from app.core import comfy_logs


def _history() -> dict:
    newer = 1_798_036_900_000
    older = 1_798_036_800_000
    return {
        "p_old": {
            "prompt": [1, "p_old", {"save": {"class_type": "SaveVideo", "inputs": {}}}],
            "status": {
                "status_str": "error",
                "messages": [
                    ["execution_start", {"timestamp": older}],
                    [
                        "execution_error",
                        {
                            "prompt_id": "p_old",
                            "node_id": "save",
                            "node_type": "SaveVideo",
                            "exception_type": "RuntimeError",
                            "exception_message": "older error",
                            "timestamp": older + 1000,
                            "traceback": ["Traceback (most recent call last):", "RuntimeError: older error"],
                        },
                    ],
                ],
            },
        },
        "p_new": {
            "prompt": [
                2,
                "p_new",
                {"unet": {"class_type": "UNETLoader", "inputs": {"unet_name": "bad.safetensors"}}},
            ],
            "status": {
                "status_str": "error",
                "messages": [
                    ["execution_start", {"timestamp": newer}],
                    [
                        "execution_error",
                        {
                            "prompt_id": "p_new",
                            "node_id": "unet",
                            "node_type": "UNETLoader",
                            "exception_type": "safetensors.SafetensorError",
                            "exception_message": "Error while deserializing header",
                            "timestamp": newer + 1000,
                            "traceback": ["Traceback (most recent call last):", "SafetensorError: bad"],
                        },
                    ],
                ],
            },
        },
    }


def test_console_tail_keeps_last_lines(manju_env):
    st, _token = manju_env
    path = comfy_logs.console_log_path(st)
    path.write_text("l1\nl2\nl3\nl4\n", encoding="utf-8")
    data = comfy_logs.read_console_tail(st, tail=2)
    assert data["exists"] is True
    assert data["lines"] == ["l3", "l4"]


def test_console_errors_extract_traceback(manju_env):
    st, _token = manju_env
    lines = [
        "before",
        "Traceback (most recent call last):",
        '  File "x.py", line 1, in f',
        "    raise RuntimeError('boom')",
        "RuntimeError: boom",
        "after",
    ]
    errors = comfy_logs._extract_console_errors(lines, limit=5)
    assert errors
    assert errors[-1]["type"] == "RuntimeError"
    assert errors[-1]["message"] == "boom"
    assert any("Traceback" in x for x in errors[-1]["lines"])


def test_history_errors_sorted_newest_first(manju_env):
    summary = comfy_logs.summarize_history(_history(), errors_limit=5)
    assert summary["latest_execution"]["prompt_id"] == "p_new"
    assert summary["latest_execution"]["status"] == "error"
    assert summary["last_error"]["prompt_id"] == "p_new"
    assert summary["last_error"]["model_hint"] == "unet_name=bad.safetensors"
    assert [e["prompt_id"] for e in summary["recent_errors"]] == ["p_new", "p_old"]


def test_monitor_status_stale_is_not_running(manju_env):
    st, _token = manju_env
    old = (datetime.now(comfy_logs.TZ) - timedelta(minutes=5)).isoformat(timespec="seconds")
    comfy_logs.console_status_path(st).write_text(
        '{"pid": 1, "updated_at": "%s", "attached": true, "stopped": false}' % old,
        encoding="utf-8",
    )
    status = comfy_logs.read_monitor_status(st)
    assert status["running"] is False
    assert status["attached"] is False
    assert status["running_stale"] is True


def test_api_combines_history_and_console(client, manju_env, monkeypatch):
    st, _token = manju_env
    async def fake_fetch(_settings, max_items=10):
        return {"online": True, "error": None, "history": _history()}
    monkeypatch.setattr(comfy_logs, "fetch_history", fake_fetch)
    path = comfy_logs.console_log_path(st)
    path.write_text("some console line\n", encoding="utf-8")

    r = client.get("/api/comfyui/logs?tail=5&errors=2&history=5")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["online"] is True
    assert data["last_error"]["prompt_id"] == "p_new"
    assert data["last_error"]["model_hint"] == "unet_name=bad.safetensors"
    assert data["latest_execution"]["prompt_id"] == "p_new"
    assert data["console"]["lines"] == ["some console line"]
    assert data["monitor"]["running"] is False


def test_api_falls_back_to_console_error(client, manju_env, monkeypatch):
    st, _token = manju_env
    async def fake_fetch(_settings, max_items=10):
        return {"online": False, "error": "offline", "history": {}}
    monkeypatch.setattr(comfy_logs, "fetch_history", fake_fetch)
    path = comfy_logs.console_log_path(st)
    path.write_text(
        "Traceback (most recent call last):\n"
        '  File "x.py", line 1, in f\n'
        "RuntimeError: console boom\n",
        encoding="utf-8",
    )

    r = client.get("/api/comfyui/logs?tail=50&errors=2&history=5")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["online"] is False
    assert data["last_error"]["source"] == "comfyui-console"
    assert data["last_error"]["exception_type"] == "RuntimeError"
    assert data["last_error"]["exception_message"] == "console boom"
    assert data["console_errors"]
