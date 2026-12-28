"""Configuration and paths for Manju Workbench.

All paths are overridable via environment variables so tests can run in a
temporary directory and the app can be moved without code changes.
"""
from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
HOME_DIR = PACKAGE_DIR.parent  # repository root (manju-workbench/)

RULES_VERSION = "2.22"
REGISTRY_VERSION = "1"
APP_VERSION = "0.1.0"

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8780
DEFAULT_COMFY_URL = "http://127.0.0.1:8188"
DEFAULT_TELA_URL = "http://127.0.0.1:8765"
# Tela is an optional external toolchain; point TELA_EXE at your local binary
# (or leave it empty to disable the tela checks).  No machine-specific default.
DEFAULT_TELA_EXE = ""
DEFAULT_FFMPEG = "ffmpeg"
DEFAULT_FFPROBE = "ffprobe"


def _env(name: str, default: str) -> str:
    value = os.environ.get(name)
    return default if value is None or value == "" else value


@dataclass
class Settings:
    home: Path = field(default_factory=lambda: Path(_env("MANJU_HOME", str(HOME_DIR))))
    host: str = field(default_factory=lambda: _env("MANJU_HOST", DEFAULT_HOST))
    port: int = field(default_factory=lambda: int(_env("MANJU_PORT", str(DEFAULT_PORT))))
    comfy_url: str = field(default_factory=lambda: _env("COMFY_URL", DEFAULT_COMFY_URL).rstrip("/"))
    tela_url: str = field(default_factory=lambda: _env("TELA_SERVE_URL", DEFAULT_TELA_URL).rstrip("/"))
    tela_exe: str = field(default_factory=lambda: _env("TELA_EXE", DEFAULT_TELA_EXE))
    ffmpeg: str = field(default_factory=lambda: _env("FFMPEG", DEFAULT_FFMPEG))
    ffprobe: str = field(default_factory=lambda: _env("FFPROBE", DEFAULT_FFPROBE))
    dsh_url: str = field(default_factory=lambda: _env("DSH_URL", ""))
    python: str = field(default_factory=lambda: _env("MANJU_PYTHON", "python"))
    rules_version: str = RULES_VERSION
    registry_version: str = REGISTRY_VERSION
    app_version: str = APP_VERSION

    @property
    def projects_dir(self) -> Path:
        return Path(_env("MANJU_PROJECTS_DIR", str(self.home / "projects")))

    @property
    def data_dir(self) -> Path:
        return Path(_env("MANJU_DATA_DIR", str(self.home / "data")))

    @property
    def logs_dir(self) -> Path:
        return Path(_env("MANJU_LOGS_DIR", str(self.home / "logs")))

    @property
    def exports_dir(self) -> Path:
        return Path(_env("MANJU_EXPORTS_DIR", str(self.home / "exports")))

    @property
    def registry_dir(self) -> Path:
        return Path(_env("MANJU_REGISTRY_DIR", str(self.home / "registry")))

    @property
    def web_dist(self) -> Path:
        return Path(_env("MANJU_WEB_DIST", str(self.home / "web" / "dist")))

    @property
    def token_file(self) -> Path:
        return Path(_env("MANJU_TOKEN_FILE", str(self.data_dir / "token.txt")))

    @property
    def db_path(self) -> Path:
        return Path(_env("MANJU_DB_PATH", str(self.data_dir / "workbench.db")))

    @property
    def worker_enabled(self) -> bool:
        """Start the in-process job worker with the app (set MANJU_WORKER=0 to disable)."""
        return _env("MANJU_WORKER", "1").strip().lower() not in ("0", "false", "off", "no")

    @property
    def worker_poll_interval(self) -> float:
        try:
            return float(_env("MANJU_WORKER_POLL", "0.25"))
        except ValueError:
            return 0.25

    @property
    def comfy_idle_free_enabled(self) -> bool:
        """Auto-call ComfyUI ``POST /free`` when the queue is idle (default on)."""
        return _env("COMFY_IDLE_FREE", "1").strip().lower() not in ("0", "false", "off", "no")

    @property
    def comfy_idle_free_grace_seconds(self) -> float:
        """Seconds of continuous ComfyUI idle before the first auto /free."""
        try:
            return max(0.05, float(_env("COMFY_IDLE_FREE_GRACE", "60")))
        except ValueError:
            return 60.0

    @property
    def comfy_idle_free_interval_seconds(self) -> float:
        """Repeat interval for auto /free while ComfyUI stays idle."""
        try:
            return max(0.05, float(_env("COMFY_IDLE_FREE_INTERVAL", "300")))
        except ValueError:
            return 300.0

    def ensure_dirs(self) -> None:
        for p in (self.home, self.projects_dir, self.data_dir, self.logs_dir, self.exports_dir, self.registry_dir):
            p.mkdir(parents=True, exist_ok=True)

    def read_token(self) -> str:
        """Read the local API token, generating it on first use."""
        self.ensure_dirs()
        path = self.token_file
        if path.is_file():
            token = path.read_text(encoding="utf-8").strip()
            if token:
                return token
        token = secrets.token_urlsafe(32)
        path.write_text(token + "\n", encoding="utf-8")
        return token


_settings: Settings | None = None


def get_settings(refresh: bool = False) -> Settings:
    global _settings
    if _settings is None or refresh:
        _settings = Settings()
    return _settings


def reset_settings() -> None:
    """Testing helper: drop the cached settings object."""
    global _settings
    _settings = None
