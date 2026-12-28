"""Safe deletion helpers for user-removable generated content.

All paths are validated to be inside the project directory before a DB row or
file is touched.  The platform UI is the only writer of these endpoints (the
agent is rejected by the human-production gate), but the path checks still
protect against a malformed stored path or a manual API call.
"""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Iterable

from app.core import store
from app.core.ids import now_iso
from app.errors import ManjuError, ValidationError


def project_root(st, pid: str) -> Path:
    root = (Path(st.projects_dir) / pid).resolve()
    return root


def safe_project_path(st, pid: str, raw: object) -> Path | None:
    text = str(raw or "").strip()
    if not text:
        return None
    root = project_root(st, pid)
    target = Path(text).resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise ManjuError(
            "E_FORBIDDEN",
            "拒绝删除项目目录之外的文件：%s" % text,
            fix="只允许删除该项目目录下的生成产物；请检查产物路径。",
            http_status=403,
        ) from exc
    return target


def remove_path(target: Path | None) -> tuple[bool, bool]:
    """Remove a file or directory.  Return (deleted, missing)."""
    if target is None:
        return False, True
    if target.is_dir():
        shutil.rmtree(target, ignore_errors=False)
        return True, False
    if target.is_file():
        target.unlink()
        return True, False
    return False, True


def remove_artifacts(conn, pid: str, paths: Iterable[Path | str | None]) -> int:
    n = 0
    for p in paths:
        if not p:
            continue
        n += conn.execute(
            "DELETE FROM artifacts WHERE project_id=? AND path=?",
            (pid, str(p)),
        ).rowcount
    return n


def remove_many(paths: Iterable[Path | None]) -> dict:
    deleted = missing = 0
    errors: list[str] = []
    for p in paths:
        if p is None:
            continue
        try:
            ok, miss = remove_path(p)
        except OSError as exc:
            errors.append(f"{p}: {exc}")
            continue
        if ok:
            deleted += 1
        if miss:
            missing += 1
    return {"files_deleted": deleted, "files_missing": missing, "errors": errors}


def require_confirm(confirm: bool, what: str) -> None:
    if not confirm:
        raise ManjuError(
            "E_CONFIRM_REQUIRED",
            f"删除{what}需要确认",
            fix="请在平台确认框确认后重试（confirm=true）。",
            http_status=409,
            details={"what": what},
        )


def bump_project(conn, pid: str) -> None:
    conn.execute(
        "UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?",
        (now_iso(), pid),
    )


def mark_selected_downstream_stale(conn, pid: str, reason: str) -> int:
    """Mark segments that already have a selected keyframe/clip as stale."""
    n = 0
    rows = conn.execute(
        "SELECT id, selected_keyframe_id, selected_clip_id FROM segments WHERE project_id=?",
        (pid,),
    ).fetchall()
    for seg in rows:
        stages: list[str] = []
        if seg["selected_keyframe_id"]:
            stages.append("keyframes")
        if seg["selected_clip_id"]:
            stages += ["video", "finish"]
        if stages:
            store.mark_segment_stale(conn, seg["id"], stages, reason=reason)
            n += 1
    return n
