"""Local maintenance tasks: backups, restore, model-index rebuild, inbox view.

The functions in this module are deliberately synchronous.  They do ZIP,
SQLite and filesystem I/O, so HTTP routes must call them through
``starlette.concurrency.run_in_threadpool`` instead of awaiting them directly.

Backup design
-------------
* SQLite is copied with the online backup API, so committed WAL contents are
  included without stopping the service.
* The ZIP contains ``projects/``, ``registry/``, ``data/settings.json`` and
  ``.env.ps1`` when those sources exist.
* Writes go to a temporary ZIP and are atomically moved into place.
* The newest :data:`BACKUP_KEEP` backups are retained.

Restore design
--------------
* The selected ZIP is fully extracted into a temporary directory with strict
  zip-slip / symlink protection before any live data is touched.
* A safety backup is created before the live swap.  The DB is restored with the
  backup API (never by copying over a possibly WAL-active file) and project /
  registry directories are swapped with rollback metadata.
* Any failure after the swap starts rolls the DB and directories back.
"""
from __future__ import annotations

import contextlib
import importlib
import importlib.util
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from typing import Any

from app.config import Settings
from app.core import dsh_bridge
from app.core.ids import now_iso
from app.db.conn import init_db
from app.errors import ManjuError, NotFoundError, ValidationError
from app.registry.loader import load_registry

TZ = timezone(timedelta(hours=8))
BACKUP_KEEP = 10
BACKUP_RE = re.compile(r"^manju-backup-\d{8}-\d{6}\.zip$")
ACTIVE_JOB_STATUSES = ("queued", "submitting", "running")
# ComfyUI root for model-index scans.  No machine-specific default: set
# MANJU_COMFY_ROOT (or COMFY_ROOT), or rely on auto-detection of a sibling
# ComfyUI directory.
DEFAULT_COMFY_ROOT = ""

# kind -> ComfyUI/models subdirectories.  Mirrors scripts/refresh_models.py.
KIND_DIRS = {
    "diffusion_model": ["diffusion_models", "unet"],
    "lora": ["loras"],
    "clip": ["text_encoders", "clip"],
    "vae": ["vae"],
    "upscaler": ["upscale_models", "upscalers", "vae_approx"],
    "model_patch": ["model_patches"],
    "latent_upscaler": ["latent_upscale_models", "latent_upscalers"],
    "corrector": ["h3_correctors", "correctors", "loras", "model_patches"],
    "refmod": ["refmods", "loras"],
}
_MODEL_SUFFIXES = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf")

_LOCK = threading.RLock()
_REFRESH_MODULE: Any = None
_REFRESH_MODULE_TRIED = False


# --------------------------------------------------------------------- helpers
def backups_dir(settings: Settings) -> Path:
    return settings.data_dir / "backups"


def _iso_from_timestamp(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=TZ).isoformat(timespec="seconds")


def _safe_unlink(path: Path) -> None:
    with contextlib.suppress(OSError):
        path.unlink()


def _remove_path(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        with contextlib.suppress(FileNotFoundError):
            path.unlink()


def _present_backups(settings: Settings) -> list[Path]:
    directory = backups_dir(settings)
    if not directory.is_dir():
        return []
    found: list[Path] = []
    directory = backups_dir(settings)
    if not directory.is_dir():
        return []
    try:
        candidates = list(directory.iterdir())
    except OSError:
        return []
    for path in candidates:
        if not path.is_file() or not BACKUP_RE.fullmatch(path.name):
            continue
        try:
            path.stat()
        except OSError:
            continue
        found.append(path)
    return found


def list_backups(settings: Settings) -> dict:
    """List backups newest-first.  ``created_at`` is the file's mtime."""
    entries: list[tuple[float, str, Path]] = []
    for path in _present_backups(settings):
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        entries.append((mtime, path.name, path))
    entries.sort(key=lambda row: (row[0], row[1]), reverse=True)
    items = []
    for mtime, name, path in entries:
        try:
            size = path.stat().st_size
        except OSError:
            continue
        items.append({"name": name, "size_bytes": int(size),
                      "created_at": _iso_from_timestamp(mtime)})
    return {"items": items, "total": len(items), "keep": BACKUP_KEEP}


def backup_file(settings: Settings, name: str) -> Path:
    """Resolve a strict backup name to a file (404 for malformed/missing)."""
    if not isinstance(name, str) or not BACKUP_RE.fullmatch(name):
        raise NotFoundError("备份", str(name))
    base = backups_dir(settings).resolve()
    path = (base / name).resolve()
    try:
        path.relative_to(base)
    except ValueError as exc:  # defensive: the regex already disallows this
        raise NotFoundError("备份", name) from exc
    if not path.is_file():
        raise NotFoundError("备份", name)
    return path


# ------------------------------------------------------------------- SQLite
def _sqlite_backup(source: Path, destination: Path) -> None:
    """Copy one SQLite DB to another using the online backup API."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    src = sqlite3.connect(str(source), timeout=30)
    try:
        with contextlib.suppress(sqlite3.DatabaseError):
            src.execute("PRAGMA busy_timeout=30000")
        dst = sqlite3.connect(str(destination), timeout=30)
        try:
            src.backup(dst)
            dst.commit()
        finally:
            dst.close()
    finally:
        src.close()


def _check_sqlite(path: Path) -> None:
    try:
        conn = sqlite3.connect(str(path), timeout=10)
        try:
            row = conn.execute("PRAGMA quick_check").fetchone()
        finally:
            conn.close()
    except sqlite3.Error as exc:
        raise _invalid_backup("备份中的数据库无法读取", detail=f"{type(exc).__name__}: {exc}") from exc
    if not row or str(row[0]).lower() != "ok":
        raise _invalid_backup("备份中的数据库未通过完整性检查", detail=str(row[0] if row else "empty"))


# ------------------------------------------------------------------- backups
def _next_backup_name(directory: Path) -> tuple[str, datetime]:
    """Pick an unused timestamped name; bump seconds on same-second collisions."""
    moment = datetime.now(TZ)
    for _ in range(86400):
        stamp = moment.strftime("%Y%m%d-%H%M%S")
        name = f"manju-backup-{stamp}.zip"
        if not (directory / name).exists():
            return name, moment
        moment += timedelta(seconds=1)
    raise ManjuError("E_BACKUP_FAILED", "无法生成唯一的备份文件名", http_status=500)


def _add_directory(zf: zipfile.ZipFile, root: Path, arcroot: str) -> None:
    """Add a directory tree without following directory symlinks."""
    root = Path(root)
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        current = Path(dirpath)
        rel = current.relative_to(root)
        arc_dir = arcroot if not rel.parts else f"{arcroot}/{rel.as_posix()}"
        # Preserve empty directories; non-empty parents are created implicitly
        # by their members when the archive is extracted.
        if not dirnames and not filenames:
            zf.writestr(arc_dir.rstrip("/") + "/", b"")
        for filename in filenames:
            src = current / filename
            # A file disappearing mid-backup propagates, so the temp ZIP is
            # discarded instead of producing a corrupt archive.
            zf.write(src, f"{arc_dir}/{filename}")


def _prune_backups(directory: Path, keep: int = BACKUP_KEEP) -> None:
    found: list[tuple[float, str, Path]] = []
    for path in directory.iterdir():
        if not path.is_file() or not BACKUP_RE.fullmatch(path.name):
            continue
        try:
            found.append((path.stat().st_mtime, path.name, path))
        except OSError:
            continue
    found.sort(key=lambda row: (row[0], row[1]), reverse=True)
    for _mtime, _name, path in found[keep:]:
        with contextlib.suppress(OSError):
            path.unlink()


def create_backup(settings: Settings, *, reason: str | None = None) -> dict:
    """Create one ``manju-backup-*.zip`` and return its metadata."""
    with _LOCK:
        directory = backups_dir(settings)
        directory.mkdir(parents=True, exist_ok=True)
        db_path = settings.db_path
        if not db_path.is_file():
            raise ManjuError(
                "E_BACKUP_FAILED",
                f"数据库不存在，无法备份：{db_path}",
                fix="先启动一次工坊以初始化 data/workbench.db",
                http_status=422,
            )
        name, moment = _next_backup_name(directory)
        created_at = moment.isoformat(timespec="seconds")
        final_path = directory / name
        tmp_zip = directory / (name + ".tmp")

        # Sources that should be included when they exist.  The DB is handled
        # separately because it must go through the online backup API.
        sources: list[tuple[str, Path]] = [
            ("projects", settings.projects_dir),
            ("registry", settings.registry_dir),
            ("data/settings.json", settings.data_dir / "settings.json"),
            (".env.ps1", settings.home / ".env.ps1"),
        ]

        try:
            with tempfile.TemporaryDirectory(prefix=".manju-backup-", dir=str(directory)) as td:
                stage = Path(td)
                staged_db = stage / "data" / "workbench.db"
                _sqlite_backup(db_path, staged_db)

                included = ["data/workbench.db"]
                for arcname, src in sources:
                    if src.exists():
                        included.append(arcname)

                meta = {
                    "created_at": created_at,
                    "db_backup": "sqlite3 online backup API",
                    "files": included,
                    "root": str(settings.home),
                    "app_version": getattr(settings, "app_version", None),
                }
                if reason:
                    meta["reason"] = reason

                with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED,
                                     compresslevel=6, allowZip64=True) as zf:
                    zf.write(staged_db, "data/workbench.db")
                    for arcname, src in sources:
                        if not src.exists():
                            continue
                        if src.is_dir():
                            _add_directory(zf, src, arcname)
                        else:
                            zf.write(src, arcname)
                    zf.writestr("backup-meta.json",
                                json.dumps(meta, ensure_ascii=False, indent=2).encode("utf-8"))
                    entries = zf.namelist()

                os.replace(tmp_zip, final_path)
            _prune_backups(directory)
            return {
                "name": name,
                "size_bytes": int(final_path.stat().st_size),
                "created_at": created_at,
                "path": str(final_path.resolve()),
                "entries": entries,
            }
        except ManjuError:
            raise
        except Exception as exc:  # noqa: BLE001 - always return a structured error
            raise ManjuError(
                "E_BACKUP_FAILED",
                f"备份失败：{type(exc).__name__}: {exc}",
                fix="检查磁盘空间与 data/backups 写权限后重试",
                details={"name": name},
                http_status=500,
            ) from exc
        finally:
            _safe_unlink(tmp_zip)


# ------------------------------------------------------------------- restore
def _invalid_backup(message: str, **details: Any) -> ManjuError:
    return ManjuError(
        "E_BACKUP_INVALID",
        message,
        fix="请选择工坊生成的 manju-backup-*.zip；必要时重新备份后再恢复",
        details=details or None,
        http_status=422,
    )


def _resolve_restore_target(settings: Settings, name: Any) -> tuple[str, Path]:
    if name is None:
        listed = list_backups(settings)
        if not listed["items"]:
            raise NotFoundError("备份", "（尚无备份）")
        name = listed["items"][0]["name"]
    elif not isinstance(name, str) or not BACKUP_RE.fullmatch(name):
        raise ValidationError(
            f"备份文件名不合法：{name!r}",
            errors=[{"code": "E_VALIDATION", "message": "name 只能是 manju-backup-YYYYMMDD-HHMMSS.zip"}],
            fix="从 GET /api/admin/backups 返回的 items[].name 中选择",
        )
    base = backups_dir(settings).resolve()
    path = (base / name).resolve()
    try:
        path.relative_to(base)
    except ValueError as exc:
        raise ValidationError(
            f"备份文件名不合法：{name!r}",
            errors=[{"code": "E_VALIDATION", "message": "备份路径越界"}],
        ) from exc
    if not path.is_file():
        raise NotFoundError("备份", name)
    return name, path


def _safe_member_name(name: str) -> PurePosixPath:
    """Validate one ZIP member name and return its safe relative path."""
    if not name or "\x00" in name or "\\" in name or ":" in name:
        raise _invalid_backup("备份包含不安全路径", entry=name, reason="zip_slip")
    if name.startswith("/"):
        raise _invalid_backup("备份包含绝对路径", entry=name, reason="zip_slip")
    trimmed = name.rstrip("/")
    parts = trimmed.split("/") if trimmed else []
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise _invalid_backup("备份包含不安全路径", entry=name, reason="zip_slip")
    return PurePosixPath(*parts)


def _safe_extract_all(zf: zipfile.ZipFile, destination: Path) -> None:
    """Extract all regular files/dirs while rejecting traversal and symlinks."""
    root = destination.resolve()
    plans: list[tuple[zipfile.ZipInfo, Path]] = []
    for info in zf.infolist():
        rel = _safe_member_name(info.filename)
        # Unix symlink entries (S_IFLNK) can trick extraction into writing
        # outside the sandbox via a later member.
        if ((info.external_attr >> 16) & 0o170000) == 0o120000:
            raise _invalid_backup("备份包含符号链接", entry=info.filename, reason="symlink")
        target = (root.joinpath(*rel.parts)).resolve(strict=False)
        try:
            target.relative_to(root)
        except ValueError as exc:
            raise _invalid_backup("备份路径越界", entry=info.filename, reason="zip_slip") from exc
        plans.append((info, target))

    for info, target in plans:
        if info.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info, "r") as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)


def _active_job_counts(settings: Settings) -> dict[str, int]:
    counts = {status: 0 for status in ACTIVE_JOB_STATUSES}
    if not settings.db_path.is_file():
        return counts
    try:
        conn = sqlite3.connect(str(settings.db_path), timeout=5)
    except sqlite3.Error:
        return counts
    try:
        rows = conn.execute(
            "SELECT status, COUNT(*) AS n FROM jobs WHERE status IN (?,?,?) GROUP BY status",
            ACTIVE_JOB_STATUSES,
        ).fetchall()
        for status, amount in rows:
            if str(status) in counts:
                counts[str(status)] = int(amount)
    except sqlite3.Error:
        pass
    finally:
        conn.close()
    return counts


def _running_conversation_ids(settings: Settings) -> list[str]:
    """Read-only scan of stored conversations (never creates a default one)."""
    reader = getattr(dsh_bridge, "_read_setting", None)
    if not callable(reader):
        return []
    raw = reader(settings, dsh_bridge.SETTINGS_KEY_CONVERSATIONS, None)
    conversations = raw if isinstance(raw, list) else []
    if not conversations:
        legacy = reader(settings, dsh_bridge.SETTINGS_KEY_CONVERSATION, None)
        conversations = [legacy] if isinstance(legacy, dict) else []
    running: list[str] = []
    for conv in conversations:
        if not isinstance(conv, dict) or not conv.get("running"):
            continue
        running.append(str(conv.get("id") or ""))
    return running


def _busy_state(settings: Settings) -> dict:
    job_counts = _active_job_counts(settings)
    job_total = sum(job_counts.values())
    running_convs = _running_conversation_ids(settings)
    inbox = [
        item for item in dsh_bridge.load_inbox(settings)
        if item.get("status") != "done" and item.get("type") in ("chat", "poll")
    ]
    reasons: list[str] = []
    if job_total:
        reasons.append("jobs")
    if running_convs:
        reasons.append("assistant")
    if inbox:
        reasons.append("inbox")
    return {
        "reasons": reasons,
        "jobs": {**job_counts, "total": job_total},
        "assistant_running": len(running_convs),
        "assistant_conversation_ids": running_convs,
        "inbox_pending": len(inbox),
        "inbox_requests": [
            {"id": item.get("id"), "type": item.get("type"), "status": item.get("status"),
             "conversation_id": item.get("conversation_id")}
            for item in inbox
        ],
    }


def _busy_error(state: dict) -> ManjuError:
    parts: list[str] = []
    jobs = state["jobs"]
    if jobs["total"]:
        parts.append(f"{jobs['total']} 个任务（queued={jobs['queued']}，submitting={jobs['submitting']}，"
                     f"running={jobs['running']}）")
    if state["assistant_running"]:
        parts.append(f"{state['assistant_running']} 个运行中的助手会话")
    if state["inbox_pending"]:
        parts.append(f"{state['inbox_pending']} 个未完成的助手请求（chat/poll）")
    return ManjuError(
        "E_BUSY",
        "恢复已取消：当前有 " + "、".join(parts) + "；请等待完成或取消后再恢复",
        fix="等待任务/助手回合结束，或取消相关任务后重试；恢复期间不要提交新任务",
        details=state,
        http_status=409,
    )


def _swap_directory(staged: Path, target: Path, work_root: Path, label: str) -> dict:
    """Move the current target aside and the staged directory into place."""
    old = work_root / f".old-{label}"
    had_old = target.exists() or target.is_symlink()
    if had_old:
        if old.exists():
            _remove_path(old)
        old.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(target), str(old))
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(staged), str(target))
    except Exception:
        if had_old and old.exists() and not target.exists():
            with contextlib.suppress(OSError):
                shutil.move(str(old), str(target))
        raise
    return {"target": target, "old": old, "had_old": had_old}


def _rollback(settings: Settings, pre_db: Path, applied: list[dict], db_touched: bool) -> list[str]:
    errors: list[str] = []
    if db_touched and pre_db.is_file():
        try:
            _sqlite_backup(pre_db, settings.db_path)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"db: {type(exc).__name__}: {exc}")
    for info in reversed(applied):
        try:
            target: Path = info["target"]
            if target.exists() or target.is_symlink():
                _remove_path(target)
            if info["had_old"] and info["old"].exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(info["old"]), str(target))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{info.get('target')}: {type(exc).__name__}: {exc}")
    try:
        load_registry(settings, force=True)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"registry reload: {type(exc).__name__}: {exc}")
    return errors


def _count_files(root: Path) -> int:
    if not root.is_dir():
        return 0
    try:
        return sum(1 for p in root.rglob("*") if p.is_file())
    except OSError:
        return 0


def _restore_counts(settings: Settings) -> dict:
    counts: dict[str, Any] = {
        "projects": 0,
        "episodes": 0,
        "segments": 0,
        "jobs": 0,
        "project_files": _count_files(settings.projects_dir),
        "registry_files": _count_files(settings.registry_dir),
    }
    if settings.db_path.is_file():
        try:
            conn = sqlite3.connect(str(settings.db_path), timeout=10)
            try:
                for table in ("projects", "episodes", "segments", "jobs"):
                    try:
                        row = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
                        counts[table] = int(row[0]) if row else 0
                    except sqlite3.Error:
                        pass
            finally:
                conn.close()
        except sqlite3.Error:
            pass
    return counts


def restore_backup(settings: Settings, *, name: Any = None, confirm: bool = False) -> dict:
    """Restore one backup.  Requires ``confirm=True`` and an idle workbench."""
    with _LOCK:
        target_name, target_path = _resolve_restore_target(settings, name)

        if confirm is not True:
            raise ManjuError(
                "E_CONFIRM_REQUIRED",
                f"恢复备份 {target_name} 会覆盖当前数据库、projects 和 registry；"
                "确认后会先在 data/backups 生成一份安全备份",
                fix="检查影响后传入 confirm:true 再提交",
                details={
                    "reason": "restore_overwrite",
                    "confirm_reasons": ["restore_overwrite"],
                    "name": target_name,
                    "impact": [
                        "覆盖当前 SQLite 数据库（data/workbench.db，含 WAL 内容）",
                        "覆盖当前 projects 目录",
                        "覆盖当前 registry 目录",
                        "恢复前自动生成安全备份（manju-backup-*.zip）",
                    ],
                    "safety_backup": True,
                    "safety_backup_dir": str(backups_dir(settings)),
                    "confirm": "传 confirm:true 后执行",
                },
                http_status=409,
            )

        busy = _busy_state(settings)
        if busy["reasons"]:
            raise _busy_error(busy)

        settings.home.mkdir(parents=True, exist_ok=True)
        restore_root = Path(tempfile.mkdtemp(prefix=".manju-restore-", dir=str(settings.home)))
        try:
            try:
                with zipfile.ZipFile(target_path, "r") as zf:
                    _safe_extract_all(zf, restore_root)
            except ManjuError:
                raise
            except zipfile.BadZipFile as exc:
                raise _invalid_backup("备份 ZIP 无法读取", detail=str(exc)) from exc
            except OSError as exc:
                raise ManjuError(
                    "E_RESTORE_FAILED",
                    f"读取备份失败：{type(exc).__name__}: {exc}",
                    http_status=500,
                ) from exc

            src_db = restore_root / "data" / "workbench.db"
            if not src_db.is_file():
                raise _invalid_backup("备份缺少 data/workbench.db")
            _check_sqlite(src_db)

            dirs_to_restore: list[tuple[str, Path, Path]] = []
            for label, target in (("projects", settings.projects_dir), ("registry", settings.registry_dir)):
                staged = restore_root / label
                if staged.exists():
                    if not staged.is_dir():
                        raise _invalid_backup(f"备份中的 {label} 不是目录")
                    dirs_to_restore.append((label, staged, target))

            if not settings.db_path.is_file():
                raise ManjuError(
                    "E_RESTORE_FAILED",
                    f"当前数据库不存在，无法生成安全备份：{settings.db_path}",
                    http_status=422,
                )

            # In-process rollback snapshot of the current DB (not the ZIP; used
            # only if the swap below fails).
            pre_db = restore_root / "pre-restore.db"
            try:
                _sqlite_backup(settings.db_path, pre_db)
            except Exception as exc:  # noqa: BLE001
                raise ManjuError(
                    "E_RESTORE_FAILED",
                    f"无法生成恢复前数据库快照：{type(exc).__name__}: {exc}",
                    fix="等待当前数据库写入结束后重试；当前数据尚未改动",
                    details={"error": f"{type(exc).__name__}: {exc}"},
                    http_status=500,
                ) from exc

            # ---- safety backup is created before any live data is changed
            safety = create_backup(settings, reason="pre-restore")

            # A job/assistant turn could have started while we extracted and
            # backed up; refuse at the last safe moment.
            busy = _busy_state(settings)
            if busy["reasons"]:
                raise _busy_error(busy)

            applied: list[dict] = []
            db_touched = False
            try:
                db_touched = True
                _sqlite_backup(src_db, settings.db_path)
                for label, staged, target in dirs_to_restore:
                    applied.append(_swap_directory(staged, target, restore_root, label))
                init_db(settings)
                load_registry(settings, force=True)
            except Exception as exc:  # noqa: BLE001
                rollback_errors = _rollback(settings, pre_db, applied, db_touched)
                details = {
                    "safety_backup": safety.get("name"),
                    "rollback_errors": rollback_errors,
                    "error": f"{type(exc).__name__}: {exc}",
                }
                if isinstance(exc, ManjuError):
                    raise ManjuError(
                        exc.code,
                        f"{exc.message}；恢复失败，已回滚到恢复前状态",
                        fix=exc.fix,
                        details={**(exc.details if isinstance(exc.details, dict) else {}), **details},
                        http_status=exc.http_status,
                    ) from exc
                raise ManjuError(
                    "E_RESTORE_FAILED",
                    f"恢复失败，已回滚到恢复前状态：{type(exc).__name__}: {exc}",
                    fix="查看 safety_backup 或用 scripts/restore.ps1 手动恢复；若 rollback_errors 非空请联系维护者",
                    details=details,
                    http_status=500,
                ) from exc

            counts = _restore_counts(settings)
            return {
                "restored": target_name,
                "safety_backup": safety["name"],
                "counts": counts,
            }
        finally:
            shutil.rmtree(restore_root, ignore_errors=True)


# ------------------------------------------------------------------- index
def _refresh_module() -> Any:
    """Load scripts/refresh_models.py once (shared scan semantics)."""
    global _REFRESH_MODULE, _REFRESH_MODULE_TRIED
    if _REFRESH_MODULE_TRIED:
        return _REFRESH_MODULE
    _REFRESH_MODULE_TRIED = True
    try:
        _REFRESH_MODULE = importlib.import_module("scripts.refresh_models")
        return _REFRESH_MODULE
    except Exception:  # noqa: BLE001 - fallback below keeps the API usable
        pass
    script = Path(__file__).resolve().parents[2] / "scripts" / "refresh_models.py"
    if script.is_file():
        try:
            spec = importlib.util.spec_from_file_location("_manju_refresh_models", script)
            if spec and spec.loader:
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
                _REFRESH_MODULE = module
        except Exception:  # noqa: BLE001
            _REFRESH_MODULE = None
    return _REFRESH_MODULE


def _scan(comfy_root: Path) -> dict[str, set[str]]:
    module = _refresh_module()
    if module is not None and hasattr(module, "_scan"):
        return module._scan(Path(comfy_root))
    models = Path(comfy_root) / "models"
    found: dict[str, set[str]] = {}
    for kind, dirs in KIND_DIRS.items():
        names: set[str] = set()
        for dirname in dirs:
            base = models / dirname
            if not base.is_dir():
                continue
            for path in base.rglob("*"):
                if path.is_file() and path.suffix.lower() in _MODEL_SUFFIXES:
                    names.add(path.relative_to(base).as_posix())
                    names.add(path.name)
        found[kind] = names
    return found


def _present(item: dict, found: dict[str, set[str]]) -> bool:
    module = _refresh_module()
    if module is not None and hasattr(module, "_present"):
        return module._present(item, found)
    file_name = str(item.get("file") or "")
    kind = str(item.get("kind") or "")
    if not file_name:
        return False
    candidates = {file_name, Path(file_name).name}
    if candidates & found.get(kind, set()):
        return True
    return any(candidates & names for names in found.values())


def _default_comfy_root() -> str:
    """Resolve the ComfyUI root from env or auto-detection (never a private path).

    Precedence: ``MANJU_COMFY_ROOT`` / ``COMFY_ROOT`` → sibling ``ComfyUI``
    directories next to the repository → empty string (caller reports a fix hint).
    """
    env = (os.environ.get("MANJU_COMFY_ROOT") or os.environ.get("COMFY_ROOT") or "").strip()
    if env:
        return env
    module = _refresh_module()
    if module is not None:
        resolver = getattr(module, "default_comfy_root", None)
        if callable(resolver):
            value = str(resolver() or "").strip()
            if value:
                return value
        value = str(getattr(module, "DEFAULT_COMFY_ROOT", "") or "").strip()
        if value:
            return value
    base = Path(__file__).resolve().parents[2]
    for candidate in (base / "ComfyUI", base.parent / "ComfyUI",
                      base.parent / "ComfyUI_windows_portable" / "ComfyUI"):
        try:
            if (candidate / "models").is_dir():
                return str(candidate)
        except OSError:
            continue
    return ""


def rebuild_model_index(settings: Settings, *, comfy_root: str | Path | None = None) -> dict:
    """Scan the ComfyUI models directory and persist availability flags."""
    with _LOCK:
        root_value = str(comfy_root or "").strip() or _default_comfy_root()
        if not root_value:
            raise ManjuError(
                "E_MODELS_DIR_MISSING",
                "未配置 ComfyUI 根目录（models/ 所在目录）",
                fix="设置环境变量 MANJU_COMFY_ROOT（或 COMFY_ROOT）指向包含 models/ 的 ComfyUI 根目录后重试",
                details={"comfy_root": ""},
                http_status=422,
            )
        root = Path(root_value)
        models_dir = root / "models"
        if not models_dir.is_dir():
            raise ManjuError(
                "E_MODELS_DIR_MISSING",
                f"ComfyUI models 目录不存在：{models_dir}",
                fix="设置环境变量 MANJU_COMFY_ROOT（或 COMFY_ROOT）指向包含 models/ 的 ComfyUI 根目录后重试",
                details={"comfy_root": str(root)},
                http_status=422,
            )

        manual_path = settings.registry_dir / "models_manual.json"
        if not manual_path.is_file():
            raise NotFoundError("模型清单", str(manual_path))
        try:
            raw = json.loads(manual_path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise ManjuError(
                "E_REGISTRY_INVALID",
                f"models_manual.json 解析失败：{type(exc).__name__}: {exc}",
                fix="修复 registry/models_manual.json 的 JSON 后重试",
                http_status=422,
            ) from exc
        if isinstance(raw, dict):
            items = raw.get("items")
            if not isinstance(items, list):
                items = raw.get("models")
        else:
            items = None
        if not isinstance(items, list):
            raise ManjuError("E_REGISTRY_INVALID", "models_manual.json 缺少 items/models 数组",
                             http_status=422)

        try:
            found = _scan(root)
        except Exception as exc:  # noqa: BLE001
            raise ManjuError(
                "E_MODEL_SCAN_FAILED",
                f"扫描模型目录失败：{type(exc).__name__}: {exc}",
                details={"comfy_root": str(root)},
                http_status=500,
            ) from exc

        missing: list[str] = []
        extra: list[str] = []
        changed = 0
        dirty = False
        for item in items:
            if not isinstance(item, dict):
                continue
            file_name = str(item.get("file") or "")
            if not file_name:
                continue
            kind = str(item.get("kind") or "")
            present = bool(_present(item, found))
            availability_changed = item.get("available") is not present
            if availability_changed:
                item["available"] = present
                changed += 1
            if availability_changed or not item.get("last_checked"):
                item["last_checked"] = now_iso()
                dirty = True
            if not present:
                missing.append(f"{kind}:{file_name}")

        known_basenames = {
            Path(str(item.get("file"))).name for item in items
            if isinstance(item, dict) and item.get("file")
        }
        for kind, names in found.items():
            for name in sorted(names):
                if "/" in name:  # report top-level/basename entries only once
                    continue
                if name not in known_basenames and kind in ("diffusion_model", "lora"):
                    extra.append(f"{kind}:{name}")

        written = False
        if dirty:
            tmp = manual_path.with_name(manual_path.name + ".tmp")
            try:
                tmp.write_text(json.dumps(raw, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
                os.replace(tmp, manual_path)
                written = True
            except OSError as exc:
                _safe_unlink(tmp)
                raise ManjuError(
                    "E_INDEX_WRITE_FAILED",
                    f"写入 models_manual.json 失败：{type(exc).__name__}: {exc}",
                    fix="检查 registry 目录写权限和磁盘空间",
                    http_status=500,
                ) from exc

        try:
            registry = load_registry(settings, force=True)
        except Exception as exc:  # noqa: BLE001
            raise ManjuError(
                "E_REGISTRY_INVALID",
                f"重建索引后 registry 重载失败：{type(exc).__name__}: {exc}",
                http_status=422,
            ) from exc

        return {
            "written": written,
            "changed": changed,
            "items": len(items),
            "missing_count": len(missing),
            "extra_count": len(extra),
            "registry_fingerprint": registry.fingerprint,
            "comfy_root": str(root),
        }


# --------------------------------------------------------------- inbox tasks
def list_inbox_tasks(settings: Settings) -> dict:
    """Read-only task inbox view; never claims requests or mutates state."""
    try:
        inbox = dsh_bridge.load_inbox(settings)
    except Exception as exc:  # noqa: BLE001 - structured read failure
        raise ManjuError(
            "E_INBOX_READ",
            f"读取任务收件箱失败：{type(exc).__name__}: {exc}",
            fix="检查 data/workbench.db 与 data/settings 是否可读，或重启工坊后重试",
            details={"error": f"{type(exc).__name__}: {exc}"},
            http_status=500,
        ) from exc

    items: list[dict] = []
    live_count = 0
    done_count = 0
    for raw in inbox:
        if not isinstance(raw, dict):
            continue
        status = str(raw.get("status") or "pending")
        if status == "done":
            done_count += 1
        else:
            live_count += 1
        message = raw.get("message")
        preview = message if isinstance(message, str) else ("" if message is None else str(message))
        items.append({
            "id": raw.get("id"),
            "type": raw.get("type"),
            "status": status,
            "conversation_id": raw.get("conversation_id"),
            "session_id": raw.get("session_id"),
            "message_preview": preview[:160],
            "created_at": raw.get("created_at"),
            "claimed_at": raw.get("claimed_at"),
            "finished_at": raw.get("finished_at"),
        })
    return {"items": items, "live_count": live_count, "done_count": done_count}


__all__ = [
    "BACKUP_KEEP",
    "BACKUP_RE",
    "backup_file",
    "backups_dir",
    "create_backup",
    "list_backups",
    "list_inbox_tasks",
    "rebuild_model_index",
    "restore_backup",
]
