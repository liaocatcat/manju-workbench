"""Structured errors for the workbench API.

Every error carries a stable ``code``, a human-readable message and an optional
``fix`` hint.  The API layer renders them as::

    {"ok": false, "error": {"code": "...", "message": "...", "fix": "...", "details": {...}}}
"""
from __future__ import annotations

from typing import Any


class ManjuError(Exception):
    """Base error with machine-readable code and optional fix hint."""

    http_status = 400

    def __init__(self, code: str, message: str, *, fix: str | None = None,
                 details: Any = None, http_status: int | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.fix = fix
        self.details = details
        if http_status is not None:
            self.http_status = http_status

    def to_dict(self) -> dict:
        out: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.fix:
            out["fix"] = self.fix
        if self.details is not None:
            out["details"] = self.details
        return out


class ValidationError(ManjuError):
    http_status = 422

    def __init__(self, message: str, *, errors: list | None = None, warns: list | None = None,
                 fix: str | None = None):
        super().__init__("E_VALIDATION", message, fix=fix,
                         details={"errors": errors or [], "warns": warns or []})
        self.errors = errors or []
        self.warns = warns or []


class NotFoundError(ManjuError):
    http_status = 404

    def __init__(self, what: str, ident: str):
        super().__init__("E_NOT_FOUND", f"{what} 不存在：{ident}")


class ConflictError(ManjuError):
    http_status = 409

    def __init__(self, message: str, *, fix: str | None = None, details: Any = None):
        super().__init__("E_CONFLICT", message, fix=fix, details=details)


class ModelMissingError(ManjuError):
    http_status = 422

    def __init__(self, names: list[str], *, fix: str | None = None):
        super().__init__("E_MODEL_MISSING", "缺少模型/节点：%s" % ", ".join(names),
                         fix=fix or "运行 mw_models_refresh / doctor 查看缺件；换用可用 recipe 或补齐权重",
                         details={"missing": names})


class ComfyOfflineError(ManjuError):
    http_status = 503

    def __init__(self, url: str, detail: str = ""):
        super().__init__("E_COMFY_OFFLINE", f"ComfyUI 不可达：{url} {detail}".strip(),
                         fix="确认 ComfyUI 已启动（默认 http://127.0.0.1:8188，可用 COMFY_URL 覆盖）；检查端口/占用")


class ToolchainError(ManjuError):
    http_status = 422

    def __init__(self, message: str, *, fix: str | None = None, details: Any = None):
        super().__init__("E_TOOLCHAIN", message, fix=fix, details=details)
