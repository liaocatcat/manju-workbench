"""Persistent job queue + single worker + GPU lock (v2 §6.5).

SQLite is the queue.  One worker claims jobs with ``BEGIN IMMEDIATE``, runs
ComfyUI graphs through :mod:`app.core.stages`, and records results/errors.
Cancellation is cooperative: ``cancel_requested_at`` is checked between polls
and the worker only cancels prompts it owns.
"""
from __future__ import annotations

import json
import os
import socket
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from app.adapters.comfy import ComfyCancelled, ComfyClient, ComfyError, ComfyOffline
from app.config import Settings, get_settings
from app.core import stages, store
from app.core.ids import new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import ConflictError, ManjuError, NotFoundError
from app.registry.loader import Registry, load_registry

TZ = timezone(timedelta(hours=8))
TERMINAL = ("succeeded", "failed", "cancelled", "interrupted")
ACTIVE = ("queued", "submitting", "running")
# How long a user-cancelled running job waits for ComfyUI to confirm the
# prompt is no longer running/pending before the job is settled as cancelled.
# Video models can take tens of seconds to reach an interrupt check while
# loading; waiting keeps the GPU lock honest and avoids overlapping jobs.
CANCEL_CONFIRM_SECONDS = 45.0


# --------------------------------------------------------------------- helpers
def _row(r: Any) -> dict | None:
    if r is None:
        return None
    d = dict(r)
    for k in ("params_json", "progress_json", "result_json", "summary_json", "scope_json", "error_json"):
        if k in d:
            d[k[:-5] if k.endswith("_json") else k] = store._json(d.pop(k), {} if not k.endswith("result_json") else {})
    return d


def _job_dict(r: Any) -> dict | None:
    d = _row(r)
    if d is not None:
        d["params"] = d.pop("params", {})
        d["result"] = d.pop("result", {})
        d["progress"] = d.pop("progress", {})
    return d


def _run_dict(r: Any) -> dict | None:
    d = _row(r)
    if d is not None:
        d["scope"] = d.pop("scope", {})
        d["summary"] = d.pop("summary", {})
    return d


def _event(conn, project_id: str | None, etype: str, *, actor: str = "system",
           payload: dict | None = None, run_id: str | None = None, job_id: str | None = None,
           branch_id: str | None = None) -> None:
    store._event(conn, project_id, etype, actor=actor, payload=payload or {},
                 run_id=run_id, job_id=job_id, branch_id=branch_id)


# --------------------------------------------------------------------- enqueue / query
def enqueue_run(reg: Registry, settings: Settings, pid: str, *,
                kind: str, specs: list[dict], scope: dict | None = None,
                plan_hash: str | None = None, actor: str = "owner",
                agent_task: str | None = None, base_revision: int | None = None,
                force: bool = False) -> dict:
    if not specs:
        raise ManjuError("E_VALIDATION", "没有可入队的任务", http_status=422)
    conn = connect(settings.db_path)
    try:
        project = store.get_project(conn, pid)
        if base_revision is not None and int(base_revision) != int(project["revision"]):
            raise ManjuError("E_REVISION_CONFLICT",
                             f"项目 revision 已变化（当前 {project['revision']}，请求 {base_revision}）",
                             fix="重新读取项目后再提交", http_status=409,
                             details={"revision": project["revision"]})
        branch = store._active_branch(conn, project)
        new_specs: list[dict] = []
        reused: list[dict] = []
        for spec in specs:
            key = spec.get("idempotency_key")
            existing = None
            if key and not force:
                existing = conn.execute(
                    "SELECT * FROM jobs WHERE idempotency_key=? AND status IN ('queued','submitting','running','succeeded') LIMIT 1",
                    (key,)).fetchone()
            if existing:
                reused.append(_job_dict(existing))
            else:
                new_specs.append(spec)
        if not new_specs:
            run_id = reused[0].get("run_id") if reused else None
            return {"run_id": run_id, "job_ids": [j["id"] for j in reused],
                    "reused": True, "reused_jobs": reused, "run": get_run(conn, run_id) if run_id else None}
        now = now_iso()
        # Give each new job a monotonically increasing timestamp so FIFO ordering
        # follows the planner's spec order even when several jobs are enqueued in
        # the same second.  This is what guarantees seg001 runs before seg002 for
        # a batch where seg002 continues from seg001's last frame.
        base_dt = datetime.now(TZ)
        run_id = new_id("r")
        with transaction(conn):
            conn.execute(
                "INSERT INTO runs(id,project_id,branch_id,kind,scope_json,plan_hash,status,triggered_by,"
                "triggered_by_agent,agent_task_id,summary_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (run_id, pid, branch.get("id"), kind, store._dump(scope or {}), plan_hash, "queued",
                 actor, "agent" if actor == "agent" else None, agent_task,
                 store._dump({"jobs": len(new_specs), "reused": len(reused)}), now),
            )
            job_ids: list[str] = []
            for i, spec in enumerate(new_specs):
                jid = new_id("j")
                created_at = (base_dt + timedelta(microseconds=i)).isoformat(timespec="microseconds")
                conn.execute(
                    "INSERT INTO jobs(id,run_id,project_id,branch_id,stage,target_type,target_id,engine,recipe_id,"
                    "combo_hash,params_json,idempotency_key,priority,status,max_attempts,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (jid, run_id, pid, branch.get("id"), spec["stage"], spec["target_type"],
                     spec["target_id"], spec.get("engine"), spec.get("recipe_id"), spec.get("combo_hash"),
                     store._dump(spec.get("params") or {}), spec.get("idempotency_key"),
                     int(spec.get("priority") or 50), "queued", 2, created_at),
                )
                job_ids.append(jid)
            _event(conn, pid, "run.created", actor=actor,
                   payload={"kind": kind, "job_ids": job_ids, "scope": scope or {},
                            "reused": len(reused), "agent_task": agent_task},
                   run_id=run_id, branch_id=branch.get("id"))
        return {"run_id": run_id, "job_ids": job_ids, "reused": False,
                "reused_jobs": reused, "run": get_run(conn, run_id)}
    finally:
        conn.close()


def get_job(conn, jid: str) -> dict:
    r = conn.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone()
    if not r:
        raise NotFoundError("任务", jid)
    return _job_dict(r)


def list_jobs(conn, *, project: str | None = None, status: str | None = None,
              stage: str | None = None, run_id: str | None = None, limit: int = 100) -> list[dict]:
    sql = "SELECT * FROM jobs WHERE 1=1"
    args: list[Any] = []
    if project:
        sql += " AND project_id=?"
        args.append(project)
    if status:
        sql += " AND status=?"
        args.append(status)
    if stage:
        sql += " AND stage=?"
        args.append(stage)
    if run_id:
        sql += " AND run_id=?"
        args.append(run_id)
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
    args.append(int(limit))
    return [_job_dict(r) for r in conn.execute(sql, args).fetchall()]


def get_run(conn, rid: str) -> dict:
    r = conn.execute("SELECT * FROM runs WHERE id=?", (rid,)).fetchone()
    if not r:
        raise NotFoundError("运行", rid)
    d = _run_dict(r)
    d["jobs"] = list_jobs(conn, run_id=rid, limit=500)
    return d


def list_runs(conn, *, project: str | None = None, limit: int = 50) -> list[dict]:
    sql = "SELECT * FROM runs"
    args: list[Any] = []
    if project:
        sql += " WHERE project_id=?"
        args.append(project)
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
    args.append(int(limit))
    return [_run_dict(r) for r in conn.execute(sql, args).fetchall()]


def job_counts(conn) -> dict[str, int]:
    rows = conn.execute("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").fetchall()
    return {r["status"]: int(r["n"]) for r in rows}


# --------------------------------------------------------------------- cancel / retry
def cancel_job(reg: Registry, settings: Settings, jid: str, *, actor: str = "owner") -> dict:
    conn = connect(settings.db_path, write=True)
    try:
        job = get_job(conn, jid)
        now = now_iso()
        if job["status"] == "queued":
            with transaction(conn):
                conn.execute("UPDATE jobs SET status='cancelled', cancel_requested_at=?, finished_at=? WHERE id=? AND status='queued'",
                             (now, now, jid))
                _event(conn, job["project_id"], "job.cancelled", actor=actor,
                       payload={"reason": "queued"}, run_id=job.get("run_id"), job_id=jid)
                _refresh_run(conn, job.get("run_id"), actor=actor)
            return get_job(conn, jid)
        if job["status"] in ("submitting", "running"):
            with transaction(conn):
                conn.execute("UPDATE jobs SET cancel_requested_at=? WHERE id=?", (now, jid))
                _event(conn, job["project_id"], "job.cancel_requested", actor=actor,
                       payload={"prompt_id": job.get("comfy_prompt_id")}, run_id=job.get("run_id"), job_id=jid)
            return get_job(conn, jid)
        raise ConflictError(f"任务已结束（{job['status']}），无法取消", fix="查看任务结果或重新提交")
    finally:
        conn.close()


def retry_job(reg: Registry, settings: Settings, jid: str, *, actor: str = "owner") -> dict:
    conn = connect(settings.db_path)
    try:
        old = get_job(conn, jid)
        project = store.get_project(conn, old["project_id"])
        branch = store._active_branch(conn, project)
        now = now_iso()
        run_id = new_id("r")
        new_jid = new_id("j")
        with transaction(conn):
            conn.execute(
                "INSERT INTO runs(id,project_id,branch_id,kind,scope_json,plan_hash,status,triggered_by,"
                "summary_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (run_id, old["project_id"], branch.get("id"), "retry", store._dump({"retry_of": jid}),
                 None, "queued", actor, store._dump({"jobs": 1}), now),
            )
            conn.execute(
                "INSERT INTO jobs(id,run_id,project_id,branch_id,stage,target_type,target_id,engine,recipe_id,"
                "combo_hash,params_json,idempotency_key,priority,status,max_attempts,retry_of,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (new_jid, run_id, old["project_id"], branch.get("id"), old["stage"], old["target_type"],
                 old["target_id"], old.get("engine"), old.get("recipe_id"), old.get("combo_hash"),
                 store._dump(old.get("params") or {}), None, int(old.get("priority") or 50),
                 "queued", 2, jid, now),
            )
            _event(conn, old["project_id"], "run.created", actor=actor,
                   payload={"kind": "retry", "retry_of": jid, "job_ids": [new_jid]},
                   run_id=run_id, branch_id=branch.get("id"))
        return {"run_id": run_id, "job": get_job(conn, new_jid)}
    finally:
        conn.close()


def cancel_run(reg: Registry, settings: Settings, rid: str, *, actor: str = "owner") -> dict:
    conn = connect(settings.db_path)
    try:
        run = get_run(conn, rid)
        jobs = [j for j in run["jobs"] if j["status"] in ACTIVE]
        for j in jobs:
            cancel_job(reg, settings, j["id"], actor=actor)
        return get_run(conn, rid)
    finally:
        conn.close()


def _refresh_run(conn, run_id: str | None, *, actor: str = "owner") -> None:
    if not run_id:
        return
    row = conn.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
    if not row:
        return
    run = dict(row)
    counts: dict[str, int] = {}
    for r in conn.execute("SELECT status, COUNT(*) AS n FROM jobs WHERE run_id=? GROUP BY status", (run_id,)).fetchall():
        counts[r["status"]] = int(r["n"])
    total = sum(counts.values())
    active = sum(counts.get(s, 0) for s in ACTIVE)
    failed = counts.get("failed", 0)
    cancelled = counts.get("cancelled", 0) + counts.get("interrupted", 0)
    succeeded = counts.get("succeeded", 0)
    if active:
        status = "running" if (succeeded or failed or cancelled or counts.get("submitting") or counts.get("running")) else "queued"
    elif failed and (succeeded or cancelled):
        status = "partial"
    elif failed:
        status = "failed"
    elif cancelled and not succeeded:
        status = "cancelled"
    else:
        status = "succeeded"
    now = now_iso()
    summary = store._json(run["summary_json"], {})
    started = run["started_at"] or (now if status != "queued" else None)
    finished = now if status in ("succeeded", "failed", "partial", "cancelled") else None
    notified = bool(summary.get("notified"))
    # May be called from inside a caller-owned transaction: use autocommit
    # statements here (connect() uses isolation_level=None), never nest BEGIN.
    conn.execute("UPDATE runs SET status=?, started_at=?, finished_at=?, summary_json=? WHERE id=?",
                 (status, started, finished, store._dump({**summary, "counts": counts, "notified": notified}), run_id))
    if finished and not notified:
        summary["notified"] = True
        conn.execute("UPDATE runs SET summary_json=? WHERE id=?", (store._dump({**summary, "counts": counts, "notified": True}), run_id))
        _event(conn, run["project_id"], "run.completed" if status in ("succeeded", "partial") else "run.failed",
               actor=actor, payload={"status": status, "counts": counts, "run_id": run_id},
               run_id=run_id, branch_id=run.get("branch_id"))


# --------------------------------------------------------------------- locks
def _pid_alive(pid: int) -> bool:
    """Best-effort liveness check for a lock owner PID (never signals it)."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            return bool(ok) and code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class FileLock:
    """Cross-process lock backed by an OS file lock (auto-released on crash).

    Existence of the file is only metadata; ownership is the OS lock on byte 0,
    so PID reuse or a killed process can never leave a permanent stale lock.
    """

    def __init__(self, path: Path, *, stale_seconds: float = 6 * 3600):
        self.path = Path(path)
        self.stale_seconds = stale_seconds
        self.acquired = False
        self._fh: Any = None

    def acquire(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            fh = open(self.path, "a+", encoding="utf-8")
        except OSError:
            return False
        try:
            fh.seek(0)
            if fh.read(1) == "":
                fh.write(" ")
                fh.flush()
            fh.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            try:
                fh.close()
            except OSError:
                pass
            return False
        self._fh = fh
        self.acquired = True
        try:
            fh.seek(0)
            fh.truncate()
            fh.write(json.dumps({"pid": os.getpid(), "at": now_iso()}))
            fh.flush()
        except OSError:
            pass
        return True

    def release(self) -> None:
        fh, self._fh = self._fh, None
        if fh is None:
            self.acquired = False
            return
        try:
            fh.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            fh.close()
        except OSError:
            pass
        self.acquired = False
        try:
            self.path.unlink()
        except OSError:
            pass


# --------------------------------------------------------------------- worker
class Worker:
    """Single background worker (thread).  Use ``run_once`` in tests."""

    def __init__(self, settings: Settings | None = None, *, poll_interval: float = 0.25,
                 worker_id: str | None = None):
        self.settings = settings or get_settings()
        self.poll_interval = float(poll_interval)
        self.worker_id = worker_id or f"worker-{socket.gethostname()}-{os.getpid()}"
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.current_job_id: str | None = None
        self.started_at: str | None = None
        self.last_error: str | None = None
        self._db = None  # worker-thread persistent connection (NORMAL sync)
        self._worker_lock = FileLock(self.settings.data_dir / "worker.lock")
        self._gpu_lock = FileLock(self.settings.data_dir / "locks" / "gpu.lock")
        # Idle VRAM cleanup: call ComfyUI POST /free when the queue stays idle.
        self._idle_since: float | None = None
        self._last_idle_free_attempt: float | None = None
        self.idle_free_count = 0
        self.last_idle_free_at: str | None = None
        self.last_idle_free_ok: bool | None = None
        self.idle_free_error: str | None = None

    # -- lifecycle
    def start(self) -> bool:
        if self._thread and self._thread.is_alive():
            return True
        self._stop.clear()
        self.started_at = now_iso()
        self._thread = threading.Thread(target=self._loop, name="manju-worker", daemon=True)
        self._thread.start()
        return True

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=timeout)
            self._thread = None

    @property
    def alive(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    def recover_orphaned_jobs(self) -> int:
        """Mark jobs left ``submitting``/``running`` by a dead worker as interrupted.

        The worker holds the global ``worker.lock`` when this runs, so any active
        job rows belong to an earlier process and can never finish.  Marking
        them ``interrupted`` (instead of leaving them "running" forever) lets the
        UI show the truth and offer retry.  Returns the number recovered.
        """
        conn = connect(self.settings.db_path)
        prompt_ids: list[str] = []
        try:
            now = now_iso()
            with transaction(conn):
                rows = conn.execute(
                    "SELECT id, project_id, run_id, stage, comfy_prompt_id FROM jobs WHERE status IN ('submitting','running')"
                ).fetchall()
                if not rows:
                    return 0
                prompt_ids = [str(r["comfy_prompt_id"]) for r in rows if r["comfy_prompt_id"]]
                for row in rows:
                    conn.execute(
                        "UPDATE jobs SET status='interrupted', finished_at=?, error_code='E_INTERRUPTED', "
                        "error_message=?, lease_owner=NULL, lease_expires_at=NULL, cancel_requested_at=NULL WHERE id=?",
                        (now, "工坊重启导致任务中断；可点击重试", row["id"]),
                    )
                    _event(
                        conn, row["project_id"], "job.interrupted", actor="system",
                        payload={"reason": "worker restart", "stage": row["stage"]},
                        run_id=row["run_id"], job_id=row["id"],
                    )
                for run_id in {row["run_id"] for row in rows if row["run_id"]}:
                    _refresh_run(conn, run_id, actor="system")
        finally:
            conn.close()
        # An interrupted job may still have its ComfyUI prompt running (the
        # worker died without stopping it).  Leaving it there makes ComfyUI
        # look "externally occupied" forever and blocks every queued job, so
        # cancel the prompts recorded on those interrupted jobs (best effort;
        # only our own prompt ids, never arbitrary external queue items).
        for prompt_id in prompt_ids:
            try:
                client = ComfyClient(self.settings.comfy_url, timeout=2.0, retries=0)
                try:
                    client.cancel(prompt_id, allow_unknown=True, timeout=2.0)
                finally:
                    client.close()
            except Exception:  # noqa: BLE001
                pass
        return len(rows) if rows else 0

    def _loop(self) -> None:
        if not self._worker_lock.acquire():
            self.last_error = "another worker holds data/worker.lock"
            return
        try:
            # One persistent NORMAL-sync connection for the worker thread's
            # frequent heartbeat/cancel checks.  Opening a new connection (and
            # fsyncing every commit) per poll contended with the event loop.
            self._db = connect(self.settings.db_path, write=True)
            try:
                recovered = self.recover_orphaned_jobs()
                if recovered:
                    self.last_error = None
            except Exception as exc:  # noqa: BLE001
                self.last_error = f"recover_orphaned_jobs: {type(exc).__name__}: {exc}"
            while not self._stop.is_set():
                if self._is_paused():
                    # Paused means no platform work is dispatched, but ComfyUI can
                    # still be idle; keep the VRAM cleanup timer running.
                    self._maybe_idle_free(allow_queued_platform=True)
                    self._stop.wait(self.poll_interval)
                    continue
                # Never compete with an external ComfyUI job (design §6.5/§7.1):
                # wait until the shared queue is idle before claiming work.
                if self._external_busy():
                    self._reset_idle()
                    self._stop.wait(self.poll_interval)
                    continue
                try:
                    did = self.run_once()
                except Exception as exc:  # noqa: BLE001
                    self.last_error = f"{type(exc).__name__}: {exc}"
                    did = False
                if did:
                    self._reset_idle()
                else:
                    # No queued work and ComfyUI is idle: periodically ask ComfyUI
                    # to unload models / release VRAM.
                    self._maybe_idle_free()
                    self._stop.wait(self.poll_interval)
        finally:
            if self._db is not None:
                try:
                    self._db.close()
                except Exception:  # noqa: BLE001
                    pass
                self._db = None
            self._worker_lock.release()

    # -- pause
    def _is_paused(self) -> bool:
        conn = connect(self.settings.db_path)
        try:
            row = conn.execute("SELECT value_json FROM settings WHERE key='queue.paused'").fetchone()
            if not row:
                return False
            try:
                return bool(json.loads(row["value_json"]))
            except Exception:  # noqa: BLE001
                return False
        finally:
            conn.close()

    def _external_busy(self) -> bool:
        """True when the worker must wait: ComfyUI offline or busy with external jobs.

        Waiting (instead of claiming + failing) means queued generation jobs stay
        queued until the user starts ComfyUI / its queue is free; /api/queue
        reports comfy.online so the UI can explain the wait.

        Stale prompts recorded on our own *terminal* jobs (e.g. a cancelled job
        whose ComfyUI prompt kept running after a timeout/crash) are cancelled
        here; otherwise they would look like "external occupancy" forever and
        block every queued job.
        """
        try:
            client = ComfyClient(self.settings.comfy_url, timeout=1.0, retries=0)
            try:
                if not client.health(timeout=1.0):
                    return True
                q = client.queue_state(timeout=1.0)
                busy = bool(q.get("busy") or q.get("running_count") or q.get("pending_count"))
                if not busy:
                    return False
                running = {str(x) for x in (q.get("running") or [])}
                pending = {str(x) for x in (q.get("pending") or [])}
                busy_ids = running | pending
                if not busy_ids:
                    return True
                conn = connect(self.settings.db_path)
                try:
                    rows = conn.execute(
                        "SELECT comfy_prompt_id, status FROM jobs WHERE comfy_prompt_id IS NOT NULL AND comfy_prompt_id<>''"
                    ).fetchall()
                finally:
                    conn.close()
                active_ids = {str(r["comfy_prompt_id"]) for r in rows
                              if r["status"] in ("queued", "submitting", "running")}
                terminal_ids = {str(r["comfy_prompt_id"]) for r in rows
                                if r["status"] in TERMINAL}
                stale = (busy_ids & terminal_ids) - active_ids
                for pid in stale:
                    try:
                        client.cancel(pid, allow_unknown=True, timeout=1.5)
                    except Exception:  # noqa: BLE001
                        pass
                return True
            finally:
                client.close()
        except Exception:  # noqa: BLE001
            return True

    def _reset_idle(self) -> None:
        self._idle_since = None
        self._last_idle_free_attempt = None

    def _has_queued_jobs(self) -> bool:
        conn = connect(self.settings.db_path)
        try:
            return conn.execute("SELECT 1 FROM jobs WHERE status='queued' LIMIT 1").fetchone() is not None
        finally:
            conn.close()

    def _maybe_idle_free(self, *, allow_queued_platform: bool = False) -> None:
        """Periodically unload ComfyUI models / free VRAM while fully idle.

        Idle = no platform job claimed, no queued platform job, and ComfyUI's
        shared queue has no running/pending item.  The first call happens after
        ``COMFY_IDLE_FREE_GRACE`` seconds of continuous idle, then repeats every
        ``COMFY_IDLE_FREE_INTERVAL`` seconds.  Disabled with ``COMFY_IDLE_FREE=0``.
        When the queue is paused, ``allow_queued_platform`` lets idle cleanup run
        even if paused platform jobs are waiting (they are not on the GPU).
        """
        if not self.settings.comfy_idle_free_enabled:
            return
        now = time.monotonic()
        if self._idle_since is None:
            self._idle_since = now
        grace = self.settings.comfy_idle_free_grace_seconds
        interval = self.settings.comfy_idle_free_interval_seconds
        if self._last_idle_free_attempt is not None:
            if now - self._last_idle_free_attempt < interval:
                return
        elif now - self._idle_since < grace:
            return
        # A job may have been enqueued between run_once() and here: never unload
        # while platform work is waiting (unless the queue is paused).
        if not allow_queued_platform and self._has_queued_jobs():
            self._reset_idle()
            return
        client = ComfyClient(self.settings.comfy_url, timeout=10.0, retries=0)
        try:
            state = client.queue_state(timeout=2.0)
            if state.get("busy") or state.get("running_count") or state.get("pending_count"):
                self._reset_idle()
                return
            ok = client.free_memory(unload_models=True, free_memory=True, timeout=10.0)
            self._last_idle_free_attempt = now
            if ok:
                self.idle_free_count += 1
                self.last_idle_free_at = now_iso()
                self.last_idle_free_ok = True
                self.idle_free_error = None
            else:
                self.last_idle_free_ok = False
                self.idle_free_error = "POST /free 未成功（ComfyUI 可能离线或不支持）"
        except Exception as exc:  # noqa: BLE001
            self._last_idle_free_attempt = now
            self.last_idle_free_ok = False
            self.idle_free_error = f"{type(exc).__name__}: {exc}"
        finally:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass

    # -- claim / process
    def claim_next(self) -> dict | None:
        conn = connect(self.settings.db_path)
        try:
            with transaction(conn):
                row = conn.execute(
                    "SELECT * FROM jobs WHERE status='queued' ORDER BY priority DESC, created_at ASC, id ASC LIMIT 1"
                ).fetchone()
                if not row:
                    return None
                lease = (datetime.now(TZ) + timedelta(seconds=90)).isoformat()
                now = now_iso()
                conn.execute(
                    "UPDATE jobs SET status='submitting', attempts=attempts+1, lease_owner=?, lease_expires_at=?, "
                    "heartbeat_at=?, started_at=COALESCE(started_at, ?) WHERE id=? AND status='queued'",
                    (self.worker_id, lease, now, now, row["id"]),
                )
                job = conn.execute("SELECT * FROM jobs WHERE id=?", (row["id"],)).fetchone()
                return _job_dict(job)
        finally:
            conn.close()

    def run_once(self) -> bool:
        job = self.claim_next()
        if not job:
            return False
        self.current_job_id = job["id"]
        try:
            self._process(job)
        finally:
            self.current_job_id = None
        return True

    def _update(self, jid: str, **fields: Any) -> None:
        if not fields:
            return
        cols = ", ".join(f"{k}=?" for k in fields)
        conn = self._db or connect(self.settings.db_path, write=True)
        try:
            with transaction(conn):
                conn.execute(f"UPDATE jobs SET {cols} WHERE id=?", (*fields.values(), jid))
        finally:
            if conn is not self._db:
                conn.close()

    def _cancel_requested(self, jid: str) -> bool:
        conn = self._db or connect(self.settings.db_path)
        try:
            row = conn.execute("SELECT cancel_requested_at FROM jobs WHERE id=?", (jid,)).fetchone()
            return bool(row and row["cancel_requested_at"])
        finally:
            if conn is not self._db:
                conn.close()

    def _stop_comfy_prompt(
        self,
        client: ComfyClient | None,
        prompt_id: str | None,
        *,
        wait_seconds: float = CANCEL_CONFIRM_SECONDS,
    ) -> dict:
        """Cancel one owned ComfyUI prompt and wait until its queue slot is gone.

        ``ComfyClient.cancel`` deletes pending prompts and sends a targeted
        interrupt for running ones.  A video model may not observe the
        interrupt until its current node reaches an interrupt check (model
        loading can take 10+ seconds), so keep re-checking the queue and
        re-issuing the targeted interrupt until the prompt is no longer
        running/pending or the grace period expires.  This is what makes
        "stop" mean *actually stopped* instead of only flipping the DB row.
        """
        if client is None or not prompt_id:
            return {"confirmed": True, "action": "no_prompt"}
        first: dict | None = None
        try:
            first = client.cancel(prompt_id, allow_unknown=True, timeout=2.0)
        except ComfyOffline as exc:
            return {"confirmed": False, "action": "offline", "error": "ComfyUI 离线，无法确认停止", "first": {"error": str(exc)}}
        except Exception as exc:  # noqa: BLE001
            first = {"error": str(exc)}
        deadline = time.monotonic() + max(0.0, float(wait_seconds))
        while True:
            try:
                state = client.queue_state(timeout=1.0)
            except ComfyOffline as exc:
                return {"confirmed": False, "action": "offline", "error": "ComfyUI 离线，无法确认停止", "first": first or {"error": str(exc)}}
            except Exception:  # noqa: BLE001
                state = {}
            running = prompt_id in (state.get("running") or [])
            pending = prompt_id in (state.get("pending") or [])
            if not running and not pending:
                return {"confirmed": True, "action": (first or {}).get("action", "stopped"), "first": first}
            if time.monotonic() >= deadline:
                return {
                    "confirmed": False,
                    "action": "timeout",
                    "error": "ComfyUI 未在限定时间内确认停止",
                    "first": first,
                }
            if running:
                try:
                    client.interrupt(prompt_id, allow_unknown=True, timeout=2.0)
                except Exception:  # noqa: BLE001
                    pass
            time.sleep(0.5)

    def _process(self, job: dict) -> None:
        jid = job["id"]
        pid = job["project_id"]
        started = now_iso()
        client: ComfyClient | None = None
        prompt_id: str | None = None
        try:
            reg = load_registry(self.settings, force=False)
            client = ComfyClient(self.settings.comfy_url, timeout=30.0, retries=1, poll_interval=0.25)
            if not client.health(timeout=2.0):
                # ComfyUI went offline between claim and submit: requeue and wait.
                self._update(jid, status="queued", lease_owner=None, lease_expires_at=None,
                             attempts=max(0, int(job.get("attempts") or 1) - 1),
                             progress_json=store._dump({"blocked_by": "comfy_offline"}))
                return
            q = client.queue_state(timeout=1.5)
            if q.get("busy") or q.get("running_count") or q.get("pending_count"):
                # external job took the GPU between claim and submit: put the job
                # back to queued without burning an attempt, and wait.
                self._update(jid, status="queued", lease_owner=None, lease_expires_at=None,
                             attempts=max(0, int(job.get("attempts") or 1) - 1),
                             progress_json=store._dump({"blocked_by_external": True}))
                return
            if not self._gpu_lock.acquire():
                raise ManjuError("E_BUSY", "GPU 锁被其他任务占用", fix="等待当前任务结束或稍后重试", http_status=429)
            self._update(jid, status="running", heartbeat_at=now_iso(),
                         lease_expires_at=(datetime.now(TZ) + timedelta(seconds=90)).isoformat())

            def _on_prompt(pid_: str) -> None:
                nonlocal prompt_id
                prompt_id = pid_
                client.register_prompt(pid_)
                self._update(jid, comfy_prompt_id=pid_, heartbeat_at=now_iso(),
                             lease_expires_at=(datetime.now(TZ) + timedelta(seconds=90)).isoformat())

            def _on_heartbeat(polls: int) -> None:
                # Polls are ~0.25s; writing the heartbeat every poll adds needless
                # SQLite write pressure while a long video runs.  Lease is 90s,
                # so ~1s cadence is plenty and keeps /api/queue + /api/jobs snappy.
                if polls % 4 != 1:
                    return
                self._update(jid, heartbeat_at=now_iso(), progress_json=store._dump({"polls": polls}),
                             lease_expires_at=(datetime.now(TZ) + timedelta(seconds=90)).isoformat())

            result = stages.execute_job(
                reg, self.settings, job, client,
                should_cancel=lambda: self._cancel_requested(jid),
                on_prompt=_on_prompt, on_heartbeat=_on_heartbeat,
            )
            conn = connect(self.settings.db_path)
            try:
                with transaction(conn):
                    conn.execute(
                        "UPDATE jobs SET status='succeeded', result_json=?, finished_at=?, heartbeat_at=?, error_code=NULL, error_message=NULL WHERE id=?",
                        (store._dump(result), now_iso(), now_iso(), jid),
                    )
                    _event(conn, pid, "job.succeeded", actor="system",
                           payload={"stage": job["stage"], "target_type": job["target_type"],
                                    "target_id": job["target_id"], "result": result},
                           run_id=job.get("run_id"), job_id=jid, branch_id=job.get("branch_id"))
                    _refresh_run(conn, job.get("run_id"))
            finally:
                conn.close()
        except stages.JobCancelled:
            stop_info = self._stop_comfy_prompt(client, prompt_id)
            msg = "用户取消"
            if not stop_info.get("confirmed"):
                msg = "用户取消；ComfyUI 尚未确认停止（队列可能仍占用，请查看任务队列）"
            conn = connect(self.settings.db_path)
            try:
                with transaction(conn):
                    conn.execute(
                        "UPDATE jobs SET status='cancelled', finished_at=?, error_code='E_CANCELLED', "
                        "error_message=?, result_json=? WHERE id=?",
                        (now_iso(), msg, store._dump({"cancel": stop_info}), jid),
                    )
                    _event(conn, pid, "job.cancelled", actor="system",
                           payload={"stage": job["stage"], "cancel": stop_info},
                           run_id=job.get("run_id"), job_id=jid, branch_id=job.get("branch_id"))
                    _refresh_run(conn, job.get("run_id"))
            finally:
                conn.close()
        except ComfyCancelled as exc:
            # ComfyUI reported execution_interrupted.  This is a cancellation,
            # not a generation failure: when the user requested cancel, keep
            # the UI/state semantics as cancelled (never "failed E_CANCELLED").
            stop_info = self._stop_comfy_prompt(client, prompt_id, wait_seconds=5.0)
            requested = self._cancel_requested(jid)
            msg = "用户取消" if requested else "ComfyUI 中断/取消"
            if not stop_info.get("confirmed"):
                msg += "；ComfyUI 尚未确认停止"
            conn = connect(self.settings.db_path)
            try:
                with transaction(conn):
                    conn.execute(
                        "UPDATE jobs SET status='cancelled', finished_at=?, error_code='E_CANCELLED', "
                        "error_message=?, result_json=? WHERE id=?",
                        (now_iso(), msg, store._dump({"cancel": stop_info}), jid),
                    )
                    _event(conn, pid, "job.cancelled", actor="system",
                           payload={"stage": job["stage"], "cancel": stop_info},
                           run_id=job.get("run_id"), job_id=jid, branch_id=job.get("branch_id"))
                    _refresh_run(conn, job.get("run_id"))
            finally:
                conn.close()
        except ComfyError as exc:
            code = getattr(exc, "code", "E_COMFY") or "E_COMFY"
            msg = str(exc)
            stop_info = self._stop_comfy_prompt(client, prompt_id, wait_seconds=5.0)
            conn = connect(self.settings.db_path)
            try:
                with transaction(conn):
                    conn.execute("UPDATE jobs SET status='failed', finished_at=?, error_code=?, error_message=?, result_json=? WHERE id=?",
                                 (now_iso(), code, msg, store._dump({"error": exc.to_dict() if hasattr(exc, "to_dict") else {"message": msg}, "cancel": stop_info}), jid))
                    _event(conn, pid, "job.failed", actor="system",
                           payload={"stage": job["stage"], "code": code, "message": msg},
                           run_id=job.get("run_id"), job_id=jid, branch_id=job.get("branch_id"))
                    _refresh_run(conn, job.get("run_id"))
            finally:
                conn.close()
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "code", "E_INTERNAL")
            msg = str(exc)
            status = "failed"
            stop_info = self._stop_comfy_prompt(client, prompt_id, wait_seconds=3.0) if prompt_id else None
            conn = connect(self.settings.db_path)
            try:
                with transaction(conn):
                    conn.execute("UPDATE jobs SET status=?, finished_at=?, error_code=?, error_message=?, result_json=? WHERE id=?",
                                 (status, now_iso(), code, msg,
                                  store._dump({"error": exc.to_dict() if hasattr(exc, "to_dict") else {"message": msg}, "cancel": stop_info}), jid))
                    _event(conn, pid, "job.failed", actor="system",
                           payload={"stage": job["stage"], "code": code, "message": msg},
                           run_id=job.get("run_id"), job_id=jid, branch_id=job.get("branch_id"))
                    _refresh_run(conn, job.get("run_id"))
            finally:
                conn.close()
        finally:
            self._gpu_lock.release()
            if client:
                try:
                    client.close()
                except Exception:  # noqa: BLE001
                    pass

    # -- queue info
    def info(self) -> dict:
        conn = connect(self.settings.db_path)
        try:
            counts = job_counts(conn)
            own_prompt_ids = [
                str(r["comfy_prompt_id"]) for r in conn.execute(
                    "SELECT comfy_prompt_id FROM jobs WHERE status IN ('submitting','running') "
                    "AND comfy_prompt_id IS NOT NULL AND comfy_prompt_id<>''"
                ).fetchall()
            ]
        finally:
            conn.close()
        comfy: dict[str, Any] = {"url": self.settings.comfy_url, "online": False, "queue": None,
                                 "own_prompt_ids": own_prompt_ids, "own_running": [], "own_pending": [],
                                 "own_busy": bool(self.current_job_id),
                                 "external_busy": False, "external_running_count": 0,
                                 "external_pending_count": 0}
        try:
            client = ComfyClient(self.settings.comfy_url, timeout=3.0, retries=0)
            try:
                if client.health(timeout=3.0):
                    comfy["online"] = True
                    comfy["queue"] = client.queue_state(timeout=3.0)
            finally:
                client.close()
        except Exception as exc:  # noqa: BLE001
            comfy["detail"] = type(exc).__name__
        # Distinguish *our* running prompt from an external ComfyUI occupant.
        # Previously the UI treated any ComfyUI busy queue as "external", so an
        # orphaned prompt from a dead worker looked like external occupancy
        # forever and queued jobs appeared stuck.
        q = comfy.get("queue") or {}
        own_set = set(own_prompt_ids)
        running = [str(x) for x in (q.get("running") or [])]
        pending = [str(x) for x in (q.get("pending") or [])]
        own_running = [p for p in running if p in own_set]
        own_pending = [p for p in pending if p in own_set]
        external_running = [p for p in running if p not in own_set]
        external_pending = [p for p in pending if p not in own_set]
        comfy.update({
            "own_running": own_running, "own_pending": own_pending,
            "own_busy": bool(self.current_job_id or own_running or own_pending),
            "external_busy": bool(external_running or external_pending),
            "external_running_count": len(external_running),
            "external_pending_count": len(external_pending),
        })
        return {"worker": {"id": self.worker_id, "alive": self.alive, "current_job_id": self.current_job_id,
                           "paused": self._is_paused(), "started_at": self.started_at,
                           "last_error": self.last_error,
                           "idle_free": {
                               "enabled": self.settings.comfy_idle_free_enabled,
                               "grace_seconds": self.settings.comfy_idle_free_grace_seconds,
                               "interval_seconds": self.settings.comfy_idle_free_interval_seconds,
                               "count": self.idle_free_count,
                               "last_at": self.last_idle_free_at,
                               "last_ok": self.last_idle_free_ok,
                               "last_error": self.idle_free_error,
                           }},
                "counts": counts, "comfy": comfy}


__all__ = [
    "Worker", "FileLock", "enqueue_run", "get_job", "list_jobs", "get_run", "list_runs",
    "job_counts", "cancel_job", "retry_job", "cancel_run",
]
