"""Persistent JSON documents for creative workspaces.

Three document families live in ``creative_docs``:

* ``canvas``    scope ``project`` — 无限画布
* ``edit``      scope ``ep:<n>`` — 视频剪辑台
* ``subtitles`` scope ``ep:<n>`` — 字幕台

The helpers here are deliberately small: modules own their schema and
validation, this layer only provides durable JSON storage with optimistic
versioning (``version`` increments on every write; stale ``base_version`` →
409).
"""
from __future__ import annotations

import copy
import json
from typing import Any, Callable

from app.config import Settings
from app.core.ids import now_iso
from app.db.conn import connect, transaction
from app.errors import ConflictError, NotFoundError, ValidationError

KINDS = ("canvas", "edit", "subtitles", "cards")


def scope_for_ep(ep: int | None = 1) -> str:
    try:
        n = int(ep or 1)
    except (TypeError, ValueError):
        n = 1
    return f"ep:{max(1, n)}"


def _require_project(conn, pid: str) -> None:
    row = conn.execute("SELECT 1 FROM projects WHERE id=?", (pid,)).fetchone()
    if not row:
        raise NotFoundError("项目", pid)


def _parse_row(row) -> tuple[dict | None, int]:
    if not row:
        return None, 0
    try:
        doc = json.loads(row["doc_json"])
    except Exception:  # noqa: BLE001
        doc = None
    if not isinstance(doc, dict):
        doc = None
    return doc, int(row["version"] or 0)


def read_doc(settings: Settings, pid: str, kind: str, scope: str,
             default: dict | None = None) -> dict:
    """Return ``{doc, version, exists}``; a missing doc returns a copy of default."""
    if kind not in KINDS:
        raise ValidationError("未知文档类型：%s" % kind,
                              errors=[{"code": "E_VALIDATION", "message": "kind 只能是 canvas/edit/subtitles"}])
    conn = connect(settings.db_path)
    try:
        _require_project(conn, pid)
        row = conn.execute(
            "SELECT doc_json, version FROM creative_docs WHERE project_id=? AND kind=? AND scope=?",
            (pid, kind, scope),
        ).fetchone()
        doc, version = _parse_row(row)
        exists = doc is not None
        if doc is None:
            doc = copy.deepcopy(default) if isinstance(default, dict) else {}
        return {"doc": doc, "version": version, "exists": exists}
    finally:
        conn.close()


def write_doc(settings: Settings, pid: str, kind: str, scope: str, doc: dict,
              *, base_version: int | None = None) -> dict:
    """Write a full document; returns ``{doc, version}``."""
    if kind not in KINDS:
        raise ValidationError("未知文档类型：%s" % kind,
                              errors=[{"code": "E_VALIDATION", "message": "kind 只能是 canvas/edit/subtitles"}])
    if not isinstance(doc, dict):
        raise ValidationError("文档必须是 JSON 对象",
                              errors=[{"code": "E_VALIDATION", "message": "doc 必须是对象"}])
    conn = connect(settings.db_path)
    try:
        with transaction(conn):
            _require_project(conn, pid)
            row = conn.execute(
                "SELECT doc_json, version FROM creative_docs WHERE project_id=? AND kind=? AND scope=?",
                (pid, kind, scope),
            ).fetchone()
            _old, current = _parse_row(row)
            if base_version is not None and int(base_version) != current:
                raise ConflictError(
                    "文档已被更新，请重新加载后再保存",
                    fix="重新 GET 最新文档后重试",
                    details={"current_version": current, "kind": kind, "scope": scope},
                )
            version = current + 1
            conn.execute(
                "INSERT INTO creative_docs(project_id,kind,scope,doc_json,version,updated_at) "
                "VALUES (?,?,?,?,?,?) "
                "ON CONFLICT(project_id,kind,scope) DO UPDATE SET "
                "doc_json=excluded.doc_json, version=excluded.version, updated_at=excluded.updated_at",
                (pid, kind, scope, json.dumps(doc, ensure_ascii=False), version, now_iso()),
            )
            return {"doc": doc, "version": version}
    finally:
        conn.close()


def update_doc(settings: Settings, pid: str, kind: str, scope: str, default: dict,
               mutator: Callable[[dict], Any], *, base_version: int | None = None) -> dict:
    """Atomically read-modify-write a document.

    ``mutator`` receives the current doc (or a copy of ``default``) and returns
    the new doc (or mutates in place and returns None). Runs inside one
    ``BEGIN IMMEDIATE`` transaction so concurrent ops are serialized.
    """
    if kind not in KINDS:
        raise ValidationError("未知文档类型：%s" % kind,
                              errors=[{"code": "E_VALIDATION", "message": "kind 只能是 canvas/edit/subtitles"}])
    conn = connect(settings.db_path)
    try:
        with transaction(conn):
            _require_project(conn, pid)
            row = conn.execute(
                "SELECT doc_json, version FROM creative_docs WHERE project_id=? AND kind=? AND scope=?",
                (pid, kind, scope),
            ).fetchone()
            doc, current = _parse_row(row)
            if doc is None:
                doc = copy.deepcopy(default) if isinstance(default, dict) else {}
            if base_version is not None and int(base_version) != current:
                raise ConflictError(
                    "文档已被更新，请重新加载后再保存",
                    fix="重新 GET 最新文档后重试",
                    details={"current_version": current, "kind": kind, "scope": scope},
                )
            new_doc = mutator(doc)
            if new_doc is None:
                new_doc = doc
            if not isinstance(new_doc, dict):
                raise ValidationError("文档更新结果必须是 JSON 对象",
                                      errors=[{"code": "E_VALIDATION", "message": "doc 必须是对象"}])
            version = current + 1
            conn.execute(
                "INSERT INTO creative_docs(project_id,kind,scope,doc_json,version,updated_at) "
                "VALUES (?,?,?,?,?,?) "
                "ON CONFLICT(project_id,kind,scope) DO UPDATE SET "
                "doc_json=excluded.doc_json, version=excluded.version, updated_at=excluded.updated_at",
                (pid, kind, scope, json.dumps(new_doc, ensure_ascii=False), version, now_iso()),
            )
            return {"doc": new_doc, "version": version}
    finally:
        conn.close()


__all__ = ["KINDS", "scope_for_ep", "read_doc", "write_doc", "update_doc"]
