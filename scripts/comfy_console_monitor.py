#!/usr/bin/env python
"""Capture the live ComfyUI console into a persistent log file.

ComfyUI is normally started by its own .bat, so its stdout/stderr live in an
interactive console rather than a file.  This helper attaches to that console,
polls its screen buffer, and appends newly seen lines to

    logs/comfyui-console.log

It is started by the workbench server (see app.main lifespan) and stops when
the workbench server exits.  A single-instance lock prevents duplicates.

This is deliberately read-only: it never writes to the ComfyUI console.
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as w
import json
import locale
import os
import subprocess
import sys
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.config import get_settings  # noqa: E402
from app.core.ids import now_iso  # noqa: E402
from app.core.jobs import FileLock, _pid_alive  # noqa: E402

TZ = timezone(timedelta(hours=8))
LOG_NAME = "comfyui-console.log"
STATE_NAME = "comfyui-console-state.json"
STATUS_NAME = "comfyui-console-status.json"
LOCK_NAME = "comfyui-console-monitor.lock"
MAX_LOG_BYTES = 5 * 1024 * 1024
MAX_ROWS = 600
POLL_SECONDS = 0.5
DISCOVER_SECONDS = 4.0


class COORD(ctypes.Structure):
    _fields_ = [("X", w.SHORT), ("Y", w.SHORT)]


class SMALL_RECT(ctypes.Structure):
    _fields_ = [("Left", w.SHORT), ("Top", w.SHORT), ("Right", w.SHORT), ("Bottom", w.SHORT)]


class CONSOLE_SCREEN_BUFFER_INFO(ctypes.Structure):
    _fields_ = [
        ("dwSize", COORD),
        ("dwCursorPosition", COORD),
        ("wAttributes", w.WORD),
        ("srWindow", SMALL_RECT),
        ("dwMaximumWindowSize", COORD),
    ]


if os.name == "nt":
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _k32.AttachConsole.argtypes = [w.DWORD]
    _k32.AttachConsole.restype = w.BOOL
    _k32.FreeConsole.argtypes = []
    _k32.FreeConsole.restype = w.BOOL
    _k32.CreateFileW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    _k32.CreateFileW.restype = w.HANDLE
    _k32.GetConsoleScreenBufferInfo.argtypes = [w.HANDLE, ctypes.POINTER(CONSOLE_SCREEN_BUFFER_INFO)]
    _k32.GetConsoleScreenBufferInfo.restype = w.BOOL
    _k32.ReadConsoleOutputCharacterW.argtypes = [w.HANDLE, w.LPWSTR, w.DWORD, COORD, ctypes.POINTER(w.DWORD)]
    _k32.ReadConsoleOutputCharacterW.restype = w.BOOL
    _k32.CloseHandle.argtypes = [w.HANDLE]
    _k32.SetConsoleCtrlHandler.argtypes = [w.LPVOID, w.BOOL]
    _k32.SetConsoleCtrlHandler.restype = w.BOOL

    @ctypes.WINFUNCTYPE(w.BOOL, w.DWORD)
    def _ignore_ctrl(event: int) -> int:
        # Ctrl+C / Ctrl+Break in the ComfyUI console must not kill the monitor.
        # Closing the console still ends the monitor; the server starts a new
        # one on its next startup.
        return 1

    _k32.SetConsoleCtrlHandler(_ignore_ctrl, True)
else:  # pragma: no cover - this bridge is Windows-only
    _k32 = None
    _ignore_ctrl = None


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001
        return None


def _comfy_port(settings) -> int:
    parsed = urllib.parse.urlparse(settings.comfy_url)
    return int(parsed.port or (443 if parsed.scheme == "https" else 80))


def discover_comfy_pid(port: int) -> int | None:
    """Find the process listening on the ComfyUI port (netstat is always local)."""
    try:
        out = subprocess.check_output(
            ["netstat", "-ano"],
            text=True,
            encoding=locale.getpreferredencoding(False) or "utf-8",
            errors="ignore",
            timeout=3,
            stdin=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            # The monitor runs as pythonw (no console).  Without this flag
            # every netstat child creates its own visible console window; when
            # ComfyUI is offline this runs every DISCOVER_SECONDS and flashes
            # windows non-stop.
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:  # noqa: BLE001
        return None
    suffix = f":{port}"
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 5 or parts[0].upper() != "TCP":
            continue
        if parts[3].upper() != "LISTENING":
            continue
        local = parts[1]
        if not local.endswith(suffix):
            continue
        try:
            pid = int(parts[4])
        except ValueError:
            continue
        if pid > 0:
            return pid
    return None


class ConsoleReader:
    def __init__(self, pid: int):
        self.pid = pid
        self.handle = None

    def close(self) -> None:
        handle, self.handle = self.handle, None
        if handle not in (None, 0, -1) and _k32:
            try:
                _k32.CloseHandle(handle)
            except Exception:  # noqa: BLE001
                pass
        if _k32:
            try:
                _k32.FreeConsole()
            except Exception:  # noqa: BLE001
                pass

    def attach(self) -> tuple[bool, str | None]:
        if not _k32:
            return False, "not-windows"
        try:
            _k32.FreeConsole()
        except Exception:  # noqa: BLE001
            pass
        if not _k32.AttachConsole(int(self.pid)):
            err = ctypes.get_last_error()
            return False, f"AttachConsole({self.pid}) failed: WinError {err}"
        handle = _k32.CreateFileW("CONOUT$", 0x80000000 | 0x40000000, 3, None, 3, 0, None)
        if handle in (None, 0, -1):
            err = ctypes.get_last_error()
            try:
                _k32.FreeConsole()
            except Exception:  # noqa: BLE001
                pass
            return False, f"CreateFile(CONOUT$) failed: WinError {err}"
        self.handle = handle
        return True, None

    def read_lines(self) -> tuple[list[str] | None, dict]:
        info = CONSOLE_SCREEN_BUFFER_INFO()
        if not self.handle or not _k32.GetConsoleScreenBufferInfo(self.handle, ctypes.byref(info)):
            return None, {"error": f"GetConsoleScreenBufferInfo WinError {ctypes.get_last_error()}"}
        width = max(1, min(int(info.dwSize.X), 1000))
        cursor_y = int(info.dwCursorPosition.Y)
        end = max(1, min(int(info.dwSize.Y), cursor_y + 1))
        start = max(0, end - MAX_ROWS)
        buf = ctypes.create_unicode_buffer(width + 1)
        n = w.DWORD(0)
        lines: list[str] = []
        for row in range(start, end):
            ok = _k32.ReadConsoleOutputCharacterW(
                self.handle, buf, width, COORD(0, row), ctypes.byref(n)
            )
            if not ok:
                return None, {"error": f"ReadConsoleOutputCharacter WinError {ctypes.get_last_error()}"}
            line = buf.value[: n.value].rstrip()
            if line.strip():
                lines.append(line)
        meta = {
            "cols": width,
            "rows": int(info.dwSize.Y),
            "cursor_y": cursor_y,
            "window_top": int(info.srWindow.Top),
        }
        return lines, meta


def _new_lines(previous: list[str], current: list[str]) -> list[str]:
    if not current:
        return []
    if not previous:
        return list(current)
    if previous == current:
        return []
    # New output may just extend the previous buffer, or the console may have
    # scrolled and dropped the oldest rows.  Match the longest suffix of the
    # previous snapshot with the prefix of the current snapshot.
    max_k = min(len(previous), len(current))
    for k in range(max_k, 0, -1):
        if previous[-k:] == current[:k]:
            return list(current[k:])
    return list(current)


def _append_log(log_path: Path, lines: list[str]) -> int:
    if not lines:
        return 0
    log_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        size = log_path.stat().st_size
    except OSError:
        size = 0
    if size > MAX_LOG_BYTES:
        backup = log_path.with_name(log_path.name + ".1")
        try:
            os.replace(log_path, backup)
        except OSError:
            pass
    text = "\n".join(lines) + "\n"
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(text)
    return len(text.encode("utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--parent-pid", type=int, default=None)
    args = parser.parse_args(argv)

    settings = get_settings()
    settings.ensure_dirs()
    lock_path = settings.data_dir / LOCK_NAME
    lock = FileLock(lock_path)
    acquired = False
    # A monitor from a just-stopped server may still be noticing that its
    # parent is gone (it checks every two seconds).  Wait briefly instead of
    # losing the race and leaving the new server without a monitor.
    for _ in range(10):
        if lock.acquire():
            acquired = True
            break
        time.sleep(1.0)
    if not acquired:
        return 0
    log_path = settings.logs_dir / LOG_NAME
    state_path = settings.data_dir / STATE_NAME
    status_path = settings.data_dir / STATUS_NAME
    port = _comfy_port(settings)
    started_at = now_iso()
    started_monotonic = time.monotonic()
    state = _read_json(state_path) or {}
    previous: list[str] = []
    previous_pid = state.get("comfy_pid")
    if isinstance(state.get("tail"), list):
        previous = [str(x) for x in state["tail"]]
    reader: ConsoleReader | None = None
    attached_pid: int | None = None
    last_discover = 0.0
    last_status = 0.0
    last_parent_check = 0.0
    attached = False
    last_error: str | None = None
    total_lines = 0
    log_bytes = 0
    try:
        while True:
            now_mono = time.monotonic()
            if args.parent_pid and now_mono - last_parent_check > 2.0:
                last_parent_check = now_mono
                if not _pid_alive(args.parent_pid):
                    break

            if attached_pid is not None and not _pid_alive(attached_pid):
                if reader:
                    reader.close()
                reader = None
                attached_pid = None
                attached = False
                previous = []

            if attached_pid is None or reader is None:
                if now_mono - last_discover > DISCOVER_SECONDS:
                    last_discover = now_mono
                    pid = discover_comfy_pid(port)
                    if pid:
                        try:
                            cand = ConsoleReader(pid)
                            ok, err = cand.attach()
                            if ok:
                                reader = cand
                                attached_pid = pid
                                attached = True
                                last_error = None
                                if previous_pid != pid:
                                    previous = []
                                previous_pid = pid
                            else:
                                last_error = err
                                cand.close()
                        except Exception as exc:  # noqa: BLE001
                            last_error = f"attach: {type(exc).__name__}: {exc}"
                    else:
                        last_error = f"no ComfyUI listener on port {port}"
            else:
                try:
                    current, info = reader.read_lines()
                except Exception as exc:  # noqa: BLE001
                    current, info = None, {"error": f"read: {type(exc).__name__}: {exc}"}
                if current is None:
                    last_error = str(info.get("error") or "console read failed")
                    reader.close()
                    reader = None
                    attached_pid = None
                    attached = False
                    previous = []
                else:
                    new = _new_lines(previous, current)
                    if new:
                        total_lines += len(new)
                        log_bytes += _append_log(log_path, new)
                        previous = (previous + new)[-MAX_ROWS:]
                        try:
                            _write_json(state_path, {"comfy_pid": attached_pid, "tail": previous})
                        except Exception as exc:  # noqa: BLE001
                            last_error = f"state write: {type(exc).__name__}: {exc}"
                    else:
                        # Keep the current snapshot in sync even when the console
                        # changes without adding a new line.
                        previous = current[-MAX_ROWS:]

            if now_mono - last_status > 1.0:
                last_status = now_mono
                log_size = 0
                try:
                    log_size = log_path.stat().st_size
                except OSError:
                    pass
                try:
                    _write_json(
                        status_path,
                        {
                            "pid": os.getpid(),
                            "parent_pid": args.parent_pid,
                            "started_at": started_at,
                            "updated_at": now_iso(),
                            "uptime_seconds": round(time.monotonic() - started_monotonic, 1),
                            "comfy_url": settings.comfy_url,
                            "comfy_port": port,
                            "comfy_pid": attached_pid,
                            "attached": bool(attached),
                            "last_error": last_error,
                            "log_path": str(log_path),
                            "log_size_bytes": log_size,
                            "lines_written": total_lines,
                            "last_capture": {
                                "at": now_iso(),
                                "lines": len(previous),
                            },
                        },
                    )
                except Exception:  # noqa: BLE001
                    pass
            time.sleep(POLL_SECONDS)
    finally:
        if reader:
            reader.close()
        try:
            _write_json(
                status_path,
                {
                    "pid": os.getpid(),
                    "parent_pid": args.parent_pid,
                    "started_at": started_at,
                    "updated_at": now_iso(),
                    "uptime_seconds": round(time.monotonic() - started_monotonic, 1),
                    "comfy_url": settings.comfy_url,
                    "comfy_port": port,
                    "comfy_pid": None,
                    "attached": False,
                    "last_error": "monitor stopped",
                    "log_path": str(log_path),
                    "log_size_bytes": log_path.stat().st_size if log_path.exists() else 0,
                    "lines_written": total_lines,
                    "stopped": True,
                },
            )
        except Exception:  # noqa: BLE001
            pass
        lock.release()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
