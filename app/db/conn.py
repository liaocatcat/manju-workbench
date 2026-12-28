"""SQLite connection, migration and transaction helpers.

DB is the single source of truth for configuration / overrides / selections /
events / jobs.  Project files are exports + artifact truth.  See v2 design §3.4/§4.3.
"""
from __future__ import annotations

import contextlib
import sqlite3
from pathlib import Path
from typing import Iterator

from app.config import Settings, get_settings

MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"

# ``PRAGMA journal_mode=WAL`` is a persistent database property, but executing
# it on every connection takes a write/exclusive lock.  With the worker opening
# short-lived connections every poll while the event loop also serves inbox /
# jobs / queue requests, doing it per connection caused lock convoys and made
# the whole HTTP API stall for seconds during video generation.  Set it once
# per database path per process; every connection still enables foreign_keys
# and synchronous=NORMAL (cheap per-connection pragmas).
_WAL_READY: set[str] = set()


def connect(db_path: str | Path | None = None, *, write: bool = False) -> sqlite3.Connection:
    st = get_settings()
    path = Path(db_path) if db_path else st.db_path
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    key = str(path.resolve())
    if key not in _WAL_READY:
        conn.execute("PRAGMA journal_mode=WAL")
        _WAL_READY.add(key)
    if write:
        # Write connections use NORMAL (no per-commit fsync).  Under heavy
        # ComfyUI model-load disk I/O, default FULL fsync can block for 10s+
        # while holding the write lock/GIL.  Read connections skip this pragma:
        # executing it on every short-lived read connection was itself a lock
        # hazard on this Windows/SQLite build.
        conn.execute("PRAGMA synchronous=NORMAL")
    return conn


@contextlib.contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """BEGIN IMMEDIATE write transaction (single writer)."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except Exception:
        conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")


def _migration_files() -> list[Path]:
    if not MIGRATIONS_DIR.is_dir():
        return []
    return sorted(p for p in MIGRATIONS_DIR.glob("*.sql") if p.is_file())


def current_version(conn: sqlite3.Connection) -> int:
    row = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
    ).fetchone()
    if not row:
        return 0
    got = conn.execute("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").fetchone()
    return int(got["v"])


def migrate(conn: sqlite3.Connection, *, target: int | None = None) -> int:
    """Apply pending SQL migrations in order.  Returns resulting version."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations("
        "version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
    )
    cur = current_version(conn)
    for path in _migration_files():
        try:
            version = int(path.stem.split("_", 1)[0])
        except ValueError:
            continue
        if target is not None and version > target:
            break
        if version <= cur:
            continue
        sql = path.read_text(encoding="utf-8")
        conn.executescript(sql)
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, datetime('now'))",
            (version,),
        )
        cur = version
    return cur


def init_db(settings: Settings | None = None) -> int:
    """Ensure directories, DB schema and WAL are ready.  Idempotent."""
    st = settings or get_settings()
    st.ensure_dirs()
    conn = connect(st.db_path)
    try:
        version = migrate(conn)
    finally:
        conn.close()
    return version


def close(conn: sqlite3.Connection) -> None:
    with contextlib.suppress(Exception):
        conn.close()
