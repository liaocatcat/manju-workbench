# -*- coding: utf-8 -*-
"""Silent launcher for the Manju Workbench backend.

Used by the Windows scheduled task (pythonw.exe).  It deliberately has no
console window: pythonw + redirected streams means the server survives the
launching terminal and never pops up Windows Terminal.

Run manually for debugging:
    .venv\\Scripts\\python.exe scripts\\run_server.py
"""
from __future__ import annotations

import os
import re
import runpy
import sys
import traceback
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _health_url() -> str:
    host = (os.environ.get("MANJU_HOST") or "127.0.0.1").strip() or "127.0.0.1"
    try:
        port = int(os.environ.get("MANJU_PORT") or "8780")
    except ValueError:
        port = 8780
    return f"http://{host}:{port}/api/health"


def _healthy() -> bool:
    try:
        with urllib.request.urlopen(_health_url(), timeout=2) as resp:
            body = resp.read()
        return b'"ok": true' in body or b'"ok":true' in body
    except Exception:
        return False


def _load_env_ps1() -> None:
    """Read simple ``$env:NAME = 'value'`` lines from .env.ps1."""
    env_file = ROOT / ".env.ps1"
    if not env_file.is_file():
        return
    text = env_file.read_text(encoding="utf-8", errors="replace")
    for line in text.splitlines():
        match = re.match(r"\s*\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'([^']*)'", line)
        if match:
            os.environ.setdefault(match.group(1), match.group(2))


def _redirect_logs() -> None:
    logs = ROOT / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    # Always write to files: pythonw has no console and its std streams are None.
    sys.stdout = open(logs / "app.out.log", "a", encoding="utf-8", buffering=1)
    sys.stderr = open(logs / "app.err.log", "a", encoding="utf-8", buffering=1)


def _check() -> int:
    """Validate imports/env without starting the HTTP server."""
    os.chdir(ROOT)
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    _load_env_ps1()
    runpy.run_module("app.main", run_name="__manju_check__")
    print(f"[manju] check ok; ffmpeg={os.environ.get('FFMPEG')}", flush=True)
    return 0


def main() -> int:
    os.chdir(ROOT)
    # Running a script from scripts\ puts scripts\ (not the project root) on
    # sys.path; app.main must be importable from the project root.
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    os.environ.setdefault("PYTHONUTF8", "1")
    _redirect_logs()
    _load_env_ps1()
    if _healthy():
        print(f"[manju] already running on {_health_url()}; launcher exits", flush=True)
        return 0
    print("[manju] starting backend (pythonw, silent)", flush=True)
    try:
        runpy.run_module("app.main", run_name="__main__")
    except SystemExit:
        raise
    except BaseException:
        traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    if "--check" in sys.argv:
        raise SystemExit(_check())
    raise SystemExit(main())
