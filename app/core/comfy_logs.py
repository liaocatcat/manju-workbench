"""ComfyUI console capture + structured history errors for the workbench AI.

ComfyUI is launched from its own ``.bat``; its errors appear in an interactive
console that the workbench cannot normally read.  ``scripts/comfy_console_monitor.py``
attaches to that console and appends new lines to
``logs/comfyui-console.log``.  This module exposes that file plus the structured
``/history`` error records so the assistant can diagnose failures without the
user having to copy the console by hand.

The module is read-only apart from starting the helper process; all reads are
best-effort and never raise into the HTTP layer.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from app.config import Settings

TZ = timezone(timedelta(hours=8))
CONSOLE_LOG_NAME = "comfyui-console.log"
CONSOLE_STATUS_NAME = "comfyui-console-status.json"
CONSOLE_STATE_NAME = "comfyui-console-state.json"
CONSOLE_MONITOR_SCRIPT = "comfy_console_monitor.py"
MONITOR_STATUS_MAX_AGE_SECONDS = 8.0
MAX_TAIL_LINES = 500
MAX_TRACEBACK_LINES = 24
MAX_TRACEBACK_CHARS = 7000
MAX_MESSAGE_CHARS = 1500

_ERROR_LINE_RE = re.compile(r"^[A-Za-z_][\w.]*(?:Error|Exception):\s*(.*)$")
_BRACKET_ERROR_RE = re.compile(r"^\[ERROR\]\s*(.*)$")
_PLAIN_ERROR_RE = re.compile(r"^ERROR:\s*(.*)$")
_TRACEBACK_RE = re.compile(r"^Traceback \(most recent call last\):")


def console_log_path(settings: Settings) -> Path:
    return settings.logs_dir / CONSOLE_LOG_NAME


def console_status_path(settings: Settings) -> Path:
    return settings.data_dir / CONSOLE_STATUS_NAME


def console_state_path(settings: Settings) -> Path:
    return settings.data_dir / CONSOLE_STATE_NAME


def _tail_lines(path: Path, limit: int) -> list[str]:
    """Read the last *limit* lines without loading a potentially large file."""
    if limit <= 0:
        return []
    try:
        block = 64 * 1024
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            data = b""
            pos = size
            while pos > 0 and data.count(b"\n") <= limit:
                step = min(block, pos)
                pos -= step
                fh.seek(pos)
                data = fh.read(step) + data
        text = data.decode("utf-8", errors="replace")
        return text.splitlines()[-limit:]
    except OSError:
        return []


def read_console_tail(settings: Settings, tail: int = 80) -> dict:
    path = console_log_path(settings)
    if not path.is_file():
        return {
            "exists": False,
            "path": str(path),
            "size_bytes": 0,
            "lines": [],
        }
    try:
        stat = path.stat()
    except OSError:
        stat = None
    return {
        "exists": True,
        "path": str(path),
        "size_bytes": int(stat.st_size) if stat else 0,
        "updated_at": _mtime_iso(stat.st_mtime) if stat else None,
        "lines": _tail_lines(path, max(0, min(int(tail), MAX_TAIL_LINES))),
    }


def _mtime_iso(value: float) -> str:
    try:
        return datetime.fromtimestamp(value, TZ).isoformat(timespec="seconds")
    except (OSError, ValueError, OverflowError):
        return ""


def _read_json_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001
        return None


def read_monitor_status(settings: Settings) -> dict:
    path = console_status_path(settings)
    data = _read_json_file(path) or {}
    now = datetime.now(TZ)
    age: float | None = None
    running = False
    if data:
        try:
            updated = datetime.fromisoformat(str(data.get("updated_at")))
            if updated.tzinfo is None:
                updated = updated.replace(tzinfo=TZ)
            age = round((now - updated).total_seconds(), 1)
            running = age <= MONITOR_STATUS_MAX_AGE_SECONDS and not data.get("stopped")
        except (TypeError, ValueError):
            running = False
    attached = bool(data.get("attached")) and running
    return {
        "exists": path.is_file(),
        "running": running,
        "attached": attached,
        "running_stale": bool(data) and not running,
        "age_seconds": age,
        "pid": data.get("pid"),
        "parent_pid": data.get("parent_pid"),
        "comfy_pid": data.get("comfy_pid"),
        "comfy_url": data.get("comfy_url") or settings.comfy_url,
        "last_error": data.get("last_error"),
        "log_path": data.get("log_path") or str(console_log_path(settings)),
        "log_size_bytes": data.get("log_size_bytes"),
        "lines_written": data.get("lines_written"),
        "started_at": data.get("started_at"),
        "updated_at": data.get("updated_at"),
        "uptime_seconds": data.get("uptime_seconds"),
        "stopped": bool(data.get("stopped")),
    }


def _coerce_ts(value: Any) -> float | None:
    """ComfyUI timestamps are Unix milliseconds; accept seconds defensively."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number > 10_000_000_000:  # milliseconds
        number /= 1000.0
    return number


def _iso_from_ts(value: float | None) -> str | None:
    if value is None:
        return None
    try:
        return datetime.fromtimestamp(value, TZ).isoformat(timespec="seconds")
    except (OSError, ValueError, OverflowError):
        return None


def _shorten(text: Any, limit: int) -> str:
    value = "" if text is None else str(text)
    value = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    if len(value) <= limit:
        return value
    return value[:limit] + "…"


def _extract_console_errors(lines: list[str], limit: int = 5) -> list[dict]:
    """Find exception blocks in console lines (best-effort, newest last)."""
    blocks: list[dict] = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        if _TRACEBACK_RE.match(line):
            start = i
            j = i + 1
            found = None
            while j < min(n, start + 80):
                candidate = lines[j]
                m = _ERROR_LINE_RE.match(candidate)
                if m or _BRACKET_ERROR_RE.match(candidate) or _PLAIN_ERROR_RE.match(candidate):
                    found = j
                    break
                j += 1
            if found is not None:
                block = lines[start : found + 1]
                blocks.append(
                    {
                        "type": (block[-1].split(":", 1)[0] or "Exception").strip(),
                        "message": _shorten(block[-1].split(":", 1)[-1], MAX_MESSAGE_CHARS),
                        "lines": [_shorten(x, 900) for x in block[-30:]],
                    }
                )
                i = found + 1
            else:
                i = start + 1
            continue
        m = _ERROR_LINE_RE.match(line)
        if m or _BRACKET_ERROR_RE.match(line) or _PLAIN_ERROR_RE.match(line):
            block = lines[max(0, i - 2) : i + 1]
            if _PLAIN_ERROR_RE.match(line):
                typ = "ERROR"
                msg = _PLAIN_ERROR_RE.match(line).group(1)
            elif _BRACKET_ERROR_RE.match(line):
                typ = "ERROR"
                msg = _BRACKET_ERROR_RE.match(line).group(1)
            else:
                typ = line.split(":", 1)[0].strip()
                msg = m.group(1) if m else line
            blocks.append(
                {
                    "type": typ,
                    "message": _shorten(msg, MAX_MESSAGE_CHARS),
                    "lines": [_shorten(x, 900) for x in block],
                }
            )
        i += 1
    return blocks[-limit:] if limit > 0 else []


def _safe_scalar(value: Any) -> Any:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        return value[:300]
    return None


def _node_summary(graph: Any, node_id: Any, node_type: Any) -> tuple[dict, str | None, str | None]:
    node = None
    if isinstance(graph, dict) and node_id is not None:
        node = graph.get(str(node_id))
    if not isinstance(node, dict):
        node = {}
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    summary: dict[str, Any] = {}
    for key, value in inputs.items():
        scalar = _safe_scalar(value)
        if scalar is not None:
            summary[str(key)] = scalar
        if len(summary) >= 12:
            break
    model_hint = None
    for key in (
        "unet_name",
        "ckpt_name",
        "vae_name",
        "clip_name",
        "clip_name1",
        "clip_name2",
        "clip_name3",
        "lora_name",
        "model_name",
        "control_net_name",
        "upscale_model_name",
        "ref_model_name",
    ):
        if key in inputs and inputs[key] is not None:
            model_hint = f"{key}={inputs[key]}"
            break
    class_type = node.get("class_type") or node_type
    return summary, model_hint, str(class_type) if class_type else None


def summarize_history(history: Any, errors_limit: int = 5) -> dict:
    """Turn ComfyUI ``/history`` into compact assistant-friendly diagnostics."""
    if not isinstance(history, dict):
        history = {}
    errors: list[dict] = []
    executions: list[dict] = []
    for prompt_id, entry in history.items():
        if not isinstance(entry, dict):
            continue
        status = entry.get("status") if isinstance(entry.get("status"), dict) else {}
        status_str = str(status.get("status_str") or "").lower()
        messages = status.get("messages") if isinstance(status.get("messages"), list) else []
        start_ts: float | None = None
        success_ts: float | None = None
        error_ts: float | None = None
        error_data: dict | None = None
        for message in messages:
            if not isinstance(message, (list, tuple)) or len(message) < 2:
                continue
            kind, payload = message[0], message[1]
            if not isinstance(payload, dict):
                continue
            ts = _coerce_ts(payload.get("timestamp"))
            if kind == "execution_start":
                start_ts = ts
            elif kind == "execution_success":
                success_ts = ts
            elif kind == "execution_error":
                error_ts = ts
                error_data = payload

        graph = None
        prompt = entry.get("prompt")
        if isinstance(prompt, list) and len(prompt) >= 3 and isinstance(prompt[2], dict):
            graph = prompt[2]
        timestamp = error_ts or success_ts or start_ts
        kind = status_str or ("error" if error_data else "success" if success_ts else "unknown")
        execution = {
            "prompt_id": str(prompt_id),
            "status": kind,
            "at": _iso_from_ts(timestamp),
            "_ts": timestamp or 0.0,
        }
        executions.append(execution)

        if error_data is None:
            continue
        node_inputs, model_hint, class_type = _node_summary(
            graph, error_data.get("node_id"), error_data.get("node_type")
        )
        traceback_lines = error_data.get("traceback")
        normalized_traceback: list[str] = []
        if isinstance(traceback_lines, list):
            normalized_traceback = [
                _shorten(line, 1200) for line in traceback_lines[-MAX_TRACEBACK_LINES:]
            ]
            joined = "\n".join(normalized_traceback)
            if len(joined) > MAX_TRACEBACK_CHARS:
                normalized_traceback = [joined[:MAX_TRACEBACK_CHARS] + "\n…（已截断）"]
        errors.append(
            {
                "source": "comfyui-history",
                "prompt_id": str(prompt_id),
                "at": _iso_from_ts(timestamp),
                "node_id": error_data.get("node_id"),
                "node_type": error_data.get("node_type") or class_type,
                "exception_type": error_data.get("exception_type"),
                "exception_message": _shorten(
                    error_data.get("exception_message"), MAX_MESSAGE_CHARS
                ),
                "model_hint": model_hint,
                "inputs": node_inputs,
                "traceback": normalized_traceback,
                "_ts": timestamp or 0.0,
            }
        )
    errors.sort(key=lambda item: item.get("_ts") or 0.0, reverse=True)
    executions.sort(key=lambda item: item.get("_ts") or 0.0, reverse=True)
    latest_execution = None
    if executions:
        newest = executions[0]
        latest_execution = {
            "prompt_id": newest["prompt_id"],
            "status": newest["status"],
            "at": newest["at"],
        }
    for item in executions:
        item.pop("_ts", None)
    for item in errors:
        item.pop("_ts", None)
    last_error = errors[0] if errors else None
    return {
        "latest_execution": latest_execution,
        "last_error": last_error,
        "recent_errors": errors[: max(0, int(errors_limit))],
        "error_count": len(errors),
    }


async def fetch_history(settings: Settings, max_items: int = 10) -> dict:
    url = f"{settings.comfy_url.rstrip('/')}/history?max_items={max(1, min(int(max_items), 50))}"
    try:
        async with httpx.AsyncClient(timeout=3.0, verify=False, trust_env=False) as client:
            response = await asyncio.wait_for(client.get(url), timeout=4.0)
        if response.status_code != 200:
            return {"online": False, "error": f"HTTP {response.status_code}", "history": {}}
        data = response.json()
        return {
            "online": True,
            "error": None,
            "history": data if isinstance(data, dict) else {},
        }
    except Exception as exc:  # noqa: BLE001
        return {"online": False, "error": f"{type(exc).__name__}: {exc}", "history": {}}


async def get_comfyui_snapshot(
    settings: Settings, *, tail: int = 80, errors: int = 5, history_items: int = 10
) -> dict:
    monitor = read_monitor_status(settings)
    console = read_console_tail(settings, tail)
    console_errors = _extract_console_errors(console.get("lines") or [], limit=max(0, min(int(errors), 20)))
    if history_items <= 0:
        history_result = {"online": False, "error": "history disabled", "history": {}}
    else:
        history_result = await fetch_history(settings, max_items=history_items)
    summary = summarize_history(history_result.get("history") or {}, errors_limit=errors)
    last_error = summary.get("last_error")
    if last_error is None and console_errors:
        newest = console_errors[-1]
        last_error = {
            "source": "comfyui-console",
            "at": None,
            "node_id": None,
            "node_type": None,
            "exception_type": newest.get("type"),
            "exception_message": newest.get("message"),
            "model_hint": None,
            "inputs": {},
            "traceback": [],
        }
    return {
        "generated_at": datetime.now(TZ).isoformat(timespec="seconds"),
        "online": bool(history_result.get("online")),
        "history_error": history_result.get("error"),
        "latest_execution": summary.get("latest_execution"),
        "last_error": last_error,
        "recent_errors": summary.get("recent_errors") or [],
        "error_count": summary.get("error_count") or 0,
        "console_errors": console_errors,
        "console": console,
        "monitor": monitor,
    }


def console_monitor_enabled(settings: Settings) -> bool:
    """True when this installation should run the console capture helper."""
    if not settings.worker_enabled:
        return False
    if os.environ.get("MANJU_COMFY_MONITOR", "1").strip().lower() in ("0", "false", "off", "no"):
        return False
    if os.name != "nt":
        return False
    return (settings.home / "scripts" / CONSOLE_MONITOR_SCRIPT).is_file()


def spawn_console_monitor(settings: Settings) -> subprocess.Popen | None:
    """Start the console capture helper alongside the workbench server.

    The helper exits when this server exits, and the supervisor below restarts
    it if the ComfyUI console window is closed/reopened or the helper crashes.
    """
    if not console_monitor_enabled(settings):
        return None
    script = settings.home / "scripts" / CONSOLE_MONITOR_SCRIPT
    try:
        settings.ensure_dirs()
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        return subprocess.Popen(
            [sys.executable, str(script), "--parent-pid", str(os.getpid())],
            cwd=str(settings.home),
            env=os.environ.copy(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
    except Exception:  # noqa: BLE001
        return None


async def supervise_console_monitor(settings: Settings, interval: float = 10.0) -> None:
    """Keep exactly one console helper alive for the lifetime of the server.

    ComfyUI's console is owned by its own .bat; closing/reopening it terminates
    the attached helper.  Checking the persisted heartbeat lets the server
    re-launch the helper after that, while also avoiding a duplicate spawn if
    another monitor is already running.
    """
    proc: subprocess.Popen | None = None
    while True:
        try:
            if proc is None or proc.poll() is not None:
                status = read_monitor_status(settings)
                if not status.get("running"):
                    proc = spawn_console_monitor(settings)
        except Exception:  # noqa: BLE001
            proc = None
        await asyncio.sleep(max(2.0, float(interval)))
