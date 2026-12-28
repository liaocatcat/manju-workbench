"""Project store: SQLite operations, effective plan, switch, import.

DB is the single source of truth for configuration/overrides/events; project
files are exports + artifact truth (v2 §3.4).  This module is deliberately
independent from FastAPI so it can be unit-tested directly.
"""
from __future__ import annotations

import copy
import json
import math
import os
import re
import shutil
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any

from app.config import Settings, get_settings
from app.core import continuity, hashing, impact as impact_mod
from app.core.ids import ep_code, new_id, now_iso, seg_code, shot_code
from app.core.profiles import AUTO_CONFIRM_MAX_SEGS, PROFILES
from app.core.resolver import apply_validation, resolve_plan
from app.core.validator import validate_plan
from app.db.conn import connect, transaction
from app.errors import ConflictError, ManjuError, NotFoundError, ValidationError
from app.registry.loader import Registry, load_registry

TZ = timezone(timedelta(hours=8))


# --------------------------------------------------------------------- helpers
def _json(value: Any, default: Any = None) -> Any:
    if value is None or value == "":
        return default if default is not None else {}
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except Exception:  # noqa: BLE001
        return default if default is not None else {}


def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _row(row: Any) -> dict | None:
    return dict(row) if row is not None else None


def _conn():
    return connect()


def _project_dir(settings: Settings, pid: str) -> Path:
    return settings.projects_dir / pid


def _export_project(conn, settings: Settings, pid: str) -> dict:
    """Write project.json atomically (export/compat layer) and return it."""
    p = get_project(conn, pid)
    overrides = list_overrides(conn, pid)
    branch = _active_branch(conn, p)
    data = {
        "schema": "manju.project/v2",
        "id": p["id"],
        "revision": p["revision"],
        "exported_at": now_iso(),
        "title": p["title"],
        "type": p["type"],
        "profile": p["profile"],
        "content_rating": p["content_rating"],
        "adult_consent": ({"at": p["adult_consent_at"], "version": p["adult_consent_version"],
                           "by": p["adult_consent_by"]} if p["adult_consent_at"] else None),
        "defaults": p["defaults"],
        "overrides": [
            {"id": o["id"], "branch_id": o["branch_id"], "scope": o["scope"], "ep": o["ep"],
             "ep_from": o["ep_from"], "ep_to": o["ep_to"], "seg": o["seg"],
             "from_seg": o["from_seg"], "patch": o["patch"], "seq": o["seq"],
             "enabled": o["enabled"], "note": o["note"]}
            for o in overrides
        ],
        "policy": p["policy"],
        "refmod_selection": p["refmod_selection"],
        "legacy": p["legacy"],
        "active_branch": branch,
        "created_at": p["created_at"],
        "updated_at": p["updated_at"],
    }
    root = _project_dir(settings, pid)
    root.mkdir(parents=True, exist_ok=True)
    target = root / "project.json"
    tmp = root / "project.json.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    os.replace(tmp, target)
    return data


def _event(conn, project_id: str | None, etype: str, *, actor: str = "owner",
           payload: dict | None = None, run_id: str | None = None, job_id: str | None = None,
           branch_id: str | None = None, target_type: str | None = None,
           target_id: str | None = None) -> None:
    conn.execute(
        "INSERT INTO events(project_id, ts, type, actor, run_id, job_id, branch_id, target_type, target_id, payload_json) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (project_id, now_iso(), etype, actor, run_id, job_id, branch_id,
         target_type, target_id, _dump(payload or {})),
    )


def _project_row_to_dict(row: Any) -> dict:
    d = dict(row)
    d["defaults"] = _json(d.pop("defaults_json", "{}"), {})
    d["policy"] = _json(d.pop("policy_json", "{}"), {})
    d["legacy"] = _json(d.pop("legacy_json", "{}"), {})
    d["meta"] = _json(d.pop("meta_json", "{}"), {})
    d["refmod_selection"] = d["defaults"].get("refmods") or []
    return d


def _active_branch(conn, project: dict) -> dict:
    bid = project.get("active_branch_id")
    row = conn.execute("SELECT * FROM branches WHERE id=?", (bid,)).fetchone() if bid else None
    if not row:
        row = conn.execute("SELECT * FROM branches WHERE project_id=? ORDER BY created_at LIMIT 1",
                           (project["id"],)).fetchone()
    if not row:
        return {"id": None, "name": "main", "config": {}}
    d = dict(row)
    d["config"] = _json(d.get("config_json", "{}"), {})
    return d


# --------------------------------------------------------------------- projects
def get_project(conn, pid: str) -> dict:
    row = conn.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
    if not row:
        raise NotFoundError("项目", pid)
    return _project_row_to_dict(row)


def list_projects(conn) -> list[dict]:
    rows = conn.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
    out = []
    for r in rows:
        p = _project_row_to_dict(r)
        counts = conn.execute(
            "SELECT COUNT(*) AS n, SUM(CASE WHEN selected_clip_id IS NOT NULL THEN 1 ELSE 0 END) AS done "
            "FROM segments WHERE project_id=?", (p["id"],)).fetchone()
        out.append({
            "id": p["id"], "title": p["title"], "type": p["type"], "profile": p["profile"],
            "content_rating": p["content_rating"], "style": p["defaults"].get("style"),
            "status": p["status"], "episodes": conn.execute(
                "SELECT COUNT(*) AS n FROM episodes WHERE project_id=?", (p["id"],)).fetchone()["n"],
            "segment_count": int(counts["n"] or 0),
            "completed_segments": int(counts["done"] or 0),
            "stale_count": 0, "failed_count": 0,
            "progress": {"done": int(counts["done"] or 0), "total": int(counts["n"] or 0),
                         "percent": (round(100.0 * int(counts["done"] or 0) / int(counts["n"] or 0))
                                     if counts["n"] else 0)},
            "created_at": p["created_at"], "updated_at": p["updated_at"],
            "revision": p["revision"],
        })
    return out


def _norm_style(style: str | None, reg: Registry) -> tuple[str, list[str]]:
    """Map legacy Chinese style names to canonical ids; return (style_id, warnings)."""
    raw = str(style or "").strip()
    warnings: list[str] = []
    if not raw:
        return "d25_c", warnings
    if reg.style(raw):
        return raw, warnings
    mapping = {
        "真人a": "real_a", "真人 a": "real_a", "真人b": "real_b", "真人 b": "real_b",
        "2.5d_a": "d25_a", "2.5d a": "d25_a", "2.5d_b": "d25_b", "2.5d b": "d25_b",
        "2.5d_c": "d25_c", "2.5d c": "d25_c", "2.5d_d": "d25_d", "2.5d d": "d25_d",
        "2.5d_e": "d25_e", "2.5d e": "d25_e",
        "日漫赛璐璐": "anime", "日漫": "anime", "赛璐璐": "anime",
        
    }
    low = raw.lower()
    if low in mapping:
        return mapping[low], warnings
    for k, v in mapping.items():
        if k in raw or k in low:
            return v, warnings
    warnings.append(f"未知旧画风 {raw!r}：回落 d25_c，请人工确认")
    return "d25_c", warnings


def _norm_profile(line: str | None, style: str | None, rating: str | None) -> tuple[str, str]:
    raw = str(line or "").strip().lower()
    if raw in ("adult", "huang", "restricted", "18+", "adult_18"):
        profile = "huang"
    elif raw in ("normal", "red", "sfw"):
        profile = "red"
    else:
        profile = "huang" if str(style or "").lower().startswith(("restricted", "18+")) else "red"
    if rating:
        cr = rating
    elif profile == "huang":
        cr = "adult"
    else:
        cr = "sfw"
    return profile, cr


def create_project(reg: Registry, data: dict, settings: Settings | None = None, *,
                   actor: str = "owner", agent_task: str | None = None) -> dict:
    st = settings or get_settings()
    st.ensure_dirs()
    title = str(data.get("title") or "").strip()
    if not title:
        raise ValidationError("title 不能为空", errors=[{"code": "E_VALIDATION", "message": "title 必填"}])
    profile = str(data.get("profile") or "red").strip()
    if profile not in PROFILES:
        raise ValidationError(f"未知 profile：{profile}", errors=[{"code": "E_VALIDATION", "message": "profile 只能是 red/huang/custom"}])
    rating = str(data.get("content_rating") or PROFILES[profile]["defaults"]["content_rating"]).strip()
    if rating not in ("sfw", "adult", "mixed"):
        raise ValidationError(f"未知 content_rating：{rating}", errors=[{"code": "E_VALIDATION", "message": "content_rating 只能是 sfw/adult/mixed"}])

    # template defaults
    template_id = data.get("template") or data.get("template_id")
    tpl_defaults: dict = {}
    tpl_style = None
    tpl_motion = None
    if template_id:
        tpl = reg.template(str(template_id))
        if not tpl:
            raise ValidationError(f"模板不存在：{template_id}", errors=[{"code": "E_VALIDATION", "message": "template 不存在"}])
        defn = tpl.get("definition") if isinstance(tpl.get("definition"), dict) else tpl
        tpl_defaults = copy.deepcopy(defn.get("defaults") or {})
        for k in ("style", "motion", "aspect", "fps", "segment_seconds", "image_recipe",
                  "video_recipe", "keyframe_recipe", "finish_recipe", "prompt_template",
                  "toolchain", "keyframe_policy", "quality_profile", "mode", "playback_rate"):
            if defn.get(k) is not None:
                tpl_defaults.setdefault(k, defn[k])
        # M4: carry action presets / extra template hints through to defaults
        for k, v in defn.items():
            if k in ("defaults", "profile", "content_rating") or v is None:
                continue
            tpl_defaults.setdefault(k, copy.deepcopy(v))
        if defn.get("profile"):
            profile = defn["profile"]
        if defn.get("content_rating"):
            rating = defn["content_rating"]

    # adult consent
    consent = data.get("adult_consent") or {}
    consent_ok = bool(consent.get("confirmed")) if isinstance(consent, dict) else bool(consent)
    if rating in ("adult", "mixed") and not consent_ok:
        raise ManjuError("E_CONFIRM_REQUIRED", "18+/混合内容需要确认 18+",
                         fix="传入 adult_consent:{confirmed:true}（确认 18+ 后写入记录）",
                         details={"reason": "adult_consent"}, http_status=409)

    defaults: dict = {}
    defaults.update(copy.deepcopy(tpl_defaults))
    defaults.update(copy.deepcopy(data.get("defaults") or {}))
    for k in ("style", "motion", "aspect", "fps", "segment_seconds", "image_recipe",
              "video_recipe", "keyframe_recipe", "finish_recipe", "prompt_template",
              "toolchain", "keyframe_policy", "quality_profile", "mode", "playback_rate",
              "action_loras_preset", "action_template", "action_family", "action_slow_motion",
              "refmods"):
        if data.get(k) is not None:
            defaults[k] = data[k]
    if data.get("refmods") is not None:
        defaults["refmods"] = data["refmods"]
    elif data.get("refmod_selection") is not None:
        defaults["refmods"] = data["refmod_selection"]
    if "style" in defaults:
        sid, style_warns = _norm_style(defaults["style"], reg)
        defaults["style"] = sid
    else:
        style_warns = []
    if profile in ("red", "huang") and not data.get("profile") and not template_id:
        # profile defaults fill missing selector fields at resolve time; no need to copy
        pass

    pid = str(data.get("id") or new_id("p"))
    now = now_iso()
    root = _project_dir(st, pid)
    root.mkdir(parents=True, exist_ok=True)
    for sub in ("01_assets", "02_keyframes", "04_clips", "05_finish", "logs", "runs"):
        (root / sub).mkdir(parents=True, exist_ok=True)

    conn = connect(st.db_path)
    try:
        with transaction(conn):
            # ensure project id unique
            if conn.execute("SELECT 1 FROM projects WHERE id=?", (pid,)).fetchone():
                raise ConflictError(f"项目 id 已存在：{pid}")
            conn.execute(
                "INSERT INTO projects(id,title,type,schema_version,root_path,profile,content_rating,"
                "revision,adult_consent_at,adult_consent_version,adult_consent_by,defaults_json,"
                "policy_json,legacy_json,status,created_at,updated_at,meta_json) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (pid, title, str(data.get("type") or "manju"), 2, str(root), profile, rating,
                 1,
                 now if rating in ("adult", "mixed") else None,
                 str(consent.get("version") or "2026-12-22") if rating in ("adult", "mixed") else None,
                 actor if rating in ("adult", "mixed") else None,
                 _dump(defaults), _dump(data.get("policy") or {"model_restriction": "none", "content_gate": "strict"}),
                 _dump({}), "active", now, now, _dump({"import_warnings": style_warns})),
            )
            branch_id = new_id("b")
            conn.execute("INSERT INTO branches(id,project_id,name,config_json,created_at) VALUES (?,?,?,?,?)",
                         (branch_id, pid, "main", _dump({}), now))
            conn.execute("UPDATE projects SET active_branch_id=? WHERE id=?", (branch_id, pid))

            # episodes
            eps_in = data.get("episodes")
            if eps_in is None:
                eps_in = data.get("episode_count") or 1
            if isinstance(eps_in, int):
                eps = [{"idx": i + 1, "title": f"第{i + 1}集"} for i in range(max(1, eps_in))]
            else:
                eps = []
                for i, e in enumerate(eps_in or []):
                    if isinstance(e, dict):
                        item = dict(e)
                        item.setdefault("idx", i + 1)
                    else:
                        item = {"idx": i + 1, "title": str(e)}
                    eps.append(item)
                if not eps:
                    eps = [{"idx": 1, "title": "第1集"}]
            ep_ids: dict[int, str] = {}
            for e in eps:
                idx = int(e.get("idx") or len(ep_ids) + 1)
                eid = new_id("e")
                ep_ids[idx] = eid
                conn.execute(
                    "INSERT INTO episodes(id,project_id,idx,code,title,summary,overrides_json,status) "
                    "VALUES (?,?,?,?,?,?,?,?)",
                    (eid, pid, idx, ep_code(idx), str(e.get("title") or f"第{idx}集"),
                     str(e.get("summary") or ""), _dump([]), "pending"),
                )

            # segments (optional at creation)
            segs_in = data.get("segments")
            if segs_in is None and data.get("segments_per_episode"):
                n = int(data["segments_per_episode"])
                segs_in = [{"ep": idx, "seg": j + 1, "duration_sec": defaults.get("segment_seconds", 8.0)}
                           for idx in ep_ids for j in range(n)]
            for i, s in enumerate(segs_in or []):
                ep_idx = int(s.get("ep") or s.get("episode") or 1)
                if ep_idx not in ep_ids:
                    eid = new_id("e")
                    ep_ids[ep_idx] = eid
                    conn.execute(
                        "INSERT INTO episodes(id,project_id,idx,code,title,summary,overrides_json,status) "
                        "VALUES (?,?,?,?,?,?,?,?)",
                        (eid, pid, ep_idx, ep_code(ep_idx), f"第{ep_idx}集", "", _dump([]), "pending"),
                    )
                seg_idx = int(s.get("seg") or s.get("idx") or i + 1)
                sid = new_id("s")
                dur = float(s.get("duration_sec") or s.get("duration") or defaults.get("segment_seconds") or 8.0)
                conn.execute(
                    "INSERT INTO segments(id,episode_id,project_id,idx,code,title,duration_sec,mode,motion,style,"
                    "content_rating,overrides_json,meta_json,stage_states_json,stale_json,status,notes) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (sid, ep_ids[ep_idx], pid, seg_idx, seg_code(seg_idx),
                     str(s.get("title") or f"第{seg_idx}段"), dur,
                     str(s.get("mode") or defaults.get("mode") or "ref2va"),
                     str(s.get("motion") or defaults.get("motion") or "dialogue"),
                     s.get("style"), s.get("content_rating"), _dump([]), _dump({}), _dump({}), _dump([]),
                     "draft", str(s.get("notes") or "")),
                )

            # explicit project overrides
            for i, o in enumerate(data.get("overrides") or []):
                _insert_override(conn, pid, o, seq=i + 1, branch_id=branch_id)
            _event(conn, pid, "project.created", actor=actor,
                   payload={"title": title, "profile": profile, "content_rating": rating,
                            "template": template_id, "agent_task": agent_task},
                   branch_id=branch_id)
    finally:
        conn.close()

    conn = connect(st.db_path)
    try:
        project = get_project(conn, pid)
        plan = resolve_project_plan(reg, conn, pid)
        _export_project(conn, st, pid)
    finally:
        conn.close()
    return {"project": project, "plan": plan, "summary": project_summary(reg, st, pid)}


def project_summary(reg: Registry, settings: Settings, pid: str) -> dict:
    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        return {
            "project_id": pid, "revision": p["revision"], "title": p["title"],
            "profile": p["profile"], "content_rating": p["content_rating"],
            "defaults": p["defaults"], "adult_consent_at": p["adult_consent_at"],
            "branch": _active_branch(conn, p),
            "episode_count": conn.execute("SELECT COUNT(*) AS n FROM episodes WHERE project_id=?", (pid,)).fetchone()["n"],
            "segment_count": conn.execute("SELECT COUNT(*) AS n FROM segments WHERE project_id=?", (pid,)).fetchone()["n"],
        }
    finally:
        conn.close()


def update_project(conn, pid: str, patch: dict, *, actor: str = "owner") -> dict:
    p = get_project(conn, pid)
    allowed = {"title", "meta", "status"}
    clean = {k: v for k, v in (patch or {}).items() if k in allowed}
    if not clean:
        raise ValidationError("PATCH 只允许 title/meta/status；defaults/overrides 走 /switch",
                              errors=[{"code": "E_VALIDATION", "message": "仅元数据可 PATCH"}])
    sets, args = [], []
    if "title" in clean:
        sets.append("title=?"); args.append(str(clean["title"]))
    if "status" in clean:
        sets.append("status=?"); args.append(str(clean["status"]))
    if "meta" in clean:
        sets.append("meta_json=?"); args.append(_dump(clean["meta"]))
    sets.append("revision=revision+1"); sets.append("updated_at=?")
    args.append(now_iso()); args.append(pid)
    with transaction(conn):
        conn.execute(f"UPDATE projects SET {', '.join(sets)} WHERE id=?", args)
        _event(conn, pid, "project.updated", actor=actor, payload=clean)
    return get_project(conn, pid)


# --------------------------------------------------------------------- episodes/segments
def list_episodes(conn, pid: str) -> list[dict]:
    get_project(conn, pid)
    rows = conn.execute("SELECT * FROM episodes WHERE project_id=? ORDER BY idx", (pid,)).fetchall()
    return [{"id": r["id"], "idx": r["idx"], "code": r["code"], "title": r["title"],
             "summary": r["summary"], "status": r["status"]} for r in rows]


def add_episode(conn, pid: str, title: str = "", summary: str = "", *, actor: str = "owner") -> dict:
    get_project(conn, pid)
    with transaction(conn):
        nxt = conn.execute("SELECT COALESCE(MAX(idx),0)+1 AS n FROM episodes WHERE project_id=?",
                           (pid,)).fetchone()["n"]
        eid = new_id("e")
        conn.execute(
            "INSERT INTO episodes(id,project_id,idx,code,title,summary,overrides_json,status) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (eid, pid, int(nxt), ep_code(int(nxt)), title or f"第{nxt}集", summary or "", _dump([]), "pending"),
        )
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        _event(conn, pid, "episode.added", actor=actor, payload={"idx": int(nxt)})
    return {"id": eid, "idx": int(nxt), "code": ep_code(int(nxt)), "title": title or f"第{nxt}集"}


def update_episode(conn, eid: str, patch: dict, *, actor: str = "owner") -> dict:
    row = conn.execute("SELECT * FROM episodes WHERE id=?", (eid,)).fetchone()
    if not row:
        raise NotFoundError("集", eid)
    clean = {k: v for k, v in (patch or {}).items() if k in ("title", "summary", "status")}
    if not clean:
        raise ValidationError("集 PATCH 只允许 title/summary/status",
                              errors=[{"code": "E_VALIDATION", "message": "无可更新字段"}])
    sets = ", ".join(f"{k}=?" for k in clean)
    with transaction(conn):
        conn.execute(f"UPDATE episodes SET {sets} WHERE id=?", (*clean.values(), eid))
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), row["project_id"]))
        _event(conn, row["project_id"], "episode.updated", actor=actor,
               payload={"episode_id": eid, "patch": clean})
    out = dict(row)
    out.update(clean)
    return out


def find_segment_by_id(conn, sid: str) -> dict:
    row = conn.execute(
        "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
        (sid,)).fetchone()
    if not row:
        raise NotFoundError("段", sid)
    d = dict(row)
    d["meta"] = _json(d.pop("meta_json", "{}"), {})
    d["stale"] = _json(d.pop("stale_json", "[]"), [])
    return d


def _episode_row(conn, pid: str, ep: int) -> dict:
    row = conn.execute("SELECT * FROM episodes WHERE project_id=? AND idx=?", (pid, ep)).fetchone()
    if not row:
        raise NotFoundError("集", f"{pid} ep{ep}")
    return dict(row)


def _segment_row(conn, pid: str, ep: int, seg: int) -> dict:
    row = conn.execute(
        "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
        "WHERE s.project_id=? AND e.idx=? AND s.idx=?", (pid, ep, seg)).fetchone()
    if not row:
        raise NotFoundError("段", f"{pid} ep{ep} seg{seg}")
    return dict(row)


def list_segments(conn, pid: str, ep: int | None = None) -> list[dict]:
    get_project(conn, pid)
    if ep is not None:
        _episode_row(conn, pid, ep)
        rows = conn.execute(
            "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
            "WHERE s.project_id=? AND e.idx=? ORDER BY s.idx", (pid, ep)).fetchall()
    else:
        rows = conn.execute(
            "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
            "WHERE s.project_id=? ORDER BY e.idx, s.idx", (pid,)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        ep_idx = conn.execute("SELECT idx FROM episodes WHERE id=?", (d["episode_id"],)).fetchone()["idx"]
        d["ep"] = ep_idx
        d["overrides"] = _json(d.pop("overrides_json", "[]"), [])
        d["meta"] = _json(d.pop("meta_json", "{}"), {})
        d["stage_states"] = _json(d.pop("stage_states_json", "{}"), {})
        d["stale"] = _json(d.pop("stale_json", "[]"), [])
        out.append(d)
    return out


def add_segments(conn, pid: str, items: list[dict], *, actor: str = "owner") -> list[dict]:
    p = get_project(conn, pid)
    out = []
    with transaction(conn):
        for i, s in enumerate(items or []):
            ep_idx = int(s.get("ep") or 1)
            ep = _episode_row(conn, pid, ep_idx)
            nxt = conn.execute("SELECT COALESCE(MAX(idx),0)+1 AS n FROM segments WHERE episode_id=?",
                               (ep["id"],)).fetchone()["n"]
            seg_idx = int(s.get("seg") or nxt)
            sid = new_id("s")
            conn.execute(
                "INSERT INTO segments(id,episode_id,project_id,idx,code,title,duration_sec,mode,motion,style,"
                "content_rating,overrides_json,meta_json,stage_states_json,stale_json,status,notes) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (sid, ep["id"], pid, seg_idx, seg_code(seg_idx), str(s.get("title") or f"第{seg_idx}段"),
                 float(s.get("duration_sec") or p["defaults"].get("segment_seconds") or 8.0),
                 str(s.get("mode") or p["defaults"].get("mode") or "ref2va"),
                 str(s.get("motion") or p["defaults"].get("motion") or "dialogue"),
                 s.get("style"), s.get("content_rating"), _dump([]),
                 _dump(s.get("meta") or {}), _dump({}), _dump([]),
                 "draft", str(s.get("notes") or "")),
            )
            out.append({"id": sid, "ep": ep_idx, "seg": seg_idx, "code": seg_code(seg_idx)})
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        _event(conn, pid, "segments.added", actor=actor, payload={"items": out})
    return out


def update_segment(conn, pid: str, ep: int, seg: int, patch: dict, *, actor: str = "owner") -> dict:
    row = _segment_row(conn, pid, ep, seg)
    allowed = {"title", "duration_sec", "mode", "motion", "style", "content_rating", "notes",
               "status", "approved", "keyframe_prompt", "keyframe_refs"}
    clean = {k: v for k, v in (patch or {}).items() if k in allowed}
    if "status" in clean and clean["status"] not in ("draft", "done"):
        raise ValidationError("段 status 只允许 draft 或 done",
                              errors=[{"code": "E_VALIDATION", "message": "status 非法"}])
    if "approved" in clean and not isinstance(clean["approved"], bool):
        raise ValidationError("approved 必须是 true/false",
                              errors=[{"code": "E_VALIDATION", "message": "approved 非法"}])
    if "keyframe_prompt" in clean and not isinstance(clean["keyframe_prompt"], str):
        raise ValidationError("keyframe_prompt 必须是字符串",
                              errors=[{"code": "E_VALIDATION", "message": "keyframe_prompt 非法"}])
    if "keyframe_refs" in clean:
        refs_in = clean["keyframe_refs"]
        if not isinstance(refs_in, list) or any(not isinstance(x, str) for x in refs_in):
            raise ValidationError("keyframe_refs 必须是资产 id 字符串数组",
                                  errors=[{"code": "E_VALIDATION", "message": "keyframe_refs 非法"}])
    if clean.get("approved") is True and "status" not in clean:
        clean["status"] = "done"
    if not clean:
        raise ValidationError("段 PATCH 只允许 title/duration_sec/mode/motion/style/content_rating/notes/status/approved/keyframe_prompt/keyframe_refs",
                              errors=[{"code": "E_VALIDATION", "message": "无可更新字段"}])
    sets, args = [], []
    for k, v in clean.items():
        if k in ("approved", "keyframe_prompt", "keyframe_refs"):
            continue
        sets.append(f"{k}=?"); args.append(v)
    meta = None
    if "approved" in clean or "keyframe_prompt" in clean or "keyframe_refs" in clean:
        meta = _json(row.get("meta_json", "{}"), {})
        if "keyframe_prompt" in clean:
            kp = clean["keyframe_prompt"].strip()
            if kp:
                meta["keyframe_prompt"] = kp
            else:
                meta.pop("keyframe_prompt", None)
        if "keyframe_refs" in clean:
            refs = []
            seen = set()
            for x in clean["keyframe_refs"]:
                x = str(x).strip()
                if x and x not in seen:
                    seen.add(x)
                    refs.append(x)
            if refs:
                meta["keyframe_refs"] = refs
            else:
                meta.pop("keyframe_refs", None)
        if "approved" in clean:
            if clean["approved"]:
                meta["approved"] = True
                meta["approved_at"] = now_iso()
                meta["approved_by"] = actor
            else:
                meta.pop("approved", None)
                meta.pop("approved_at", None)
                meta.pop("approved_by", None)
        sets.append("meta_json=?"); args.append(_dump(meta))
    # Keep downstream stale markers when plan-affecting fields change; title/notes
    # edits alone do not invalidate generated media (prompt recompile does).
    stale = _json(row.get("stale_json", "[]"), [])
    plan_fields = {"duration_sec", "mode", "motion", "style", "content_rating"}
    if any(k in clean for k in plan_fields):
        seen = {s.get("stage") for s in stale}
        add = []
        if row.get("selected_keyframe_id"):
            add.append("keyframes")
        if row.get("selected_clip_id"):
            add.append("video")
        if row.get("selected_keyframe_id") or row.get("selected_clip_id"):
            add.append("finish")
        for st in add:
            if st not in seen:
                stale.append({"stage": st, "reasons": ["segment edited"]})
                seen.add(st)
    if clean.get("approved") is True:
        # Manual acceptance: the user is explicitly accepting the current
        # outputs, so pending "stale" markers no longer require a rerun.
        stale = []
    sets.append("stale_json=?"); args.append(_dump(stale))
    args.append(row["id"])
    with transaction(conn):
        conn.execute(f"UPDATE segments SET {', '.join(sets)} WHERE id=?", args)
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        _event(conn, pid, "segment.updated", actor=actor,
               payload={"ep": ep, "seg": seg, "patch": clean})
    return {"ep": ep, "seg": seg, "updated": list(clean)}


def mark_segment_stale(conn, seg_id: str, stages: list[str], *, reason: str = "upstream changed") -> None:
    """Append explicit stale stage markers to a segment (idempotent)."""
    row = conn.execute("SELECT stale_json FROM segments WHERE id=?", (seg_id,)).fetchone()
    if not row:
        return
    stale = _json(row["stale_json"], [])
    seen = {s.get("stage") for s in stale}
    for st in stages:
        if st and st not in seen:
            stale.append({"stage": st, "reasons": [reason]})
            seen.add(st)
    conn.execute("UPDATE segments SET stale_json=? WHERE id=?", (_dump(stale), seg_id))


def delete_segment(conn, pid: str, ep: int, seg: int, *, confirm: bool = False,
                   actor: str = "owner") -> dict:
    row = _segment_row(conn, pid, ep, seg)
    has_work = bool(row.get("selected_clip_id") or row.get("selected_keyframe_id"))
    if has_work and not confirm:
        raise ManjuError("E_CONFIRM_REQUIRED",
                         f"段 {ep}-{seg} 已有关键帧/视频，删除会移除引用（旧产物文件保留）",
                         fix="带 confirm:true 重新提交", http_status=409,
                         details={"ep": ep, "seg": seg, "has_clip": bool(row.get("selected_clip_id")),
                                  "has_keyframe": bool(row.get("selected_keyframe_id"))})
    with transaction(conn):
        conn.execute("DELETE FROM segments WHERE id=?", (row["id"],))
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        _event(conn, pid, "segment.deleted", actor=actor, payload={"ep": ep, "seg": seg})
    return {"ep": ep, "seg": seg, "deleted": True}


def delete_episode_segments(conn, pid: str, ep: int, *, confirm: bool = False,
                            actor: str = "owner") -> int:
    ep_row = _episode_row(conn, pid, ep)
    rows = conn.execute("SELECT * FROM segments WHERE episode_id=?", (ep_row["id"],)).fetchall()
    has_work = any(r["selected_clip_id"] or r["selected_keyframe_id"] for r in rows)
    if has_work and not confirm:
        raise ManjuError("E_CONFIRM_REQUIRED", f"第{ep}集已有段选了关键帧/视频，覆盖段表会删除这些段引用（旧文件保留）",
                         fix="带 confirm:true 重新提交", http_status=409,
                         details={"ep": ep, "count": len(rows)})
    with transaction(conn):
        conn.execute("DELETE FROM segments WHERE episode_id=?", (ep_row["id"],))
        conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        _event(conn, pid, "segments.replaced", actor=actor, payload={"ep": ep, "deleted": len(rows)})
    return len(rows)


# --------------------------------------------------------------------- overrides
def _insert_override(conn, pid: str, o: dict, *, seq: int, branch_id: str | None = None) -> str:
    oid = new_id("o")
    scope = str(o.get("scope") or "project")
    patch = o.get("patch") if isinstance(o.get("patch"), dict) else {}
    conn.execute(
        "INSERT INTO overrides(id,project_id,branch_id,scope,ep,ep_from,ep_to,seg,from_seg,patch_json,seq,enabled,note,created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (oid, pid, branch_id if branch_id is not None else o.get("branch_id"), scope,
         o.get("ep"), o.get("ep_from"), o.get("ep_to"), o.get("seg"), o.get("from_seg"),
         _dump(patch), int(o.get("seq") or seq), 1 if o.get("enabled", True) else 0,
         str(o.get("note") or ""), now_iso()),
    )
    return oid


def list_overrides(conn, pid: str, branch_id: str | None = None) -> list[dict]:
    rows = conn.execute("SELECT * FROM overrides WHERE project_id=? ORDER BY seq, created_at", (pid,)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["patch"] = _json(d.pop("patch_json", "{}"), {})
        d["enabled"] = bool(d["enabled"])
        if branch_id is not None and d.get("branch_id") not in (None, "", branch_id):
            continue
        out.append(d)
    return out


# --------------------------------------------------------------------- plan resolve
def _plan_inputs(conn, pid: str) -> tuple[dict, dict, list[dict]]:
    p = get_project(conn, pid)
    branch = _active_branch(conn, p)
    overrides = list_overrides(conn, pid, branch.get("id"))
    return p, branch, overrides


def resolve_project_plan(reg: Registry, conn, pid: str, explicit: dict | None = None,
                         adult_consent: bool | None = None) -> dict:
    p, branch, overrides = _plan_inputs(conn, pid)
    plan = resolve_plan(reg, project=p, episode=None, segment=None, overrides=overrides,
                        branch=branch, explicit=explicit)
    val = validate_plan(reg, plan, project=p, adult_consent=adult_consent)
    apply_validation(plan, val)
    return plan


def resolve_segment_plan(reg: Registry, conn, pid: str, ep: int, seg: int,
                         explicit: dict | None = None,
                         adult_consent: bool | None = None) -> dict:
    p, branch, overrides = _plan_inputs(conn, pid)
    episode = _episode_row(conn, pid, ep)
    segment = _segment_row(conn, pid, ep, seg)
    seg_in = {
        "idx": segment["idx"], "style": segment.get("style"),
        "content_rating": segment.get("content_rating"), "motion": segment.get("motion"),
        "mode": segment.get("mode"), "duration_sec": segment.get("duration_sec"),
    }
    ep_in = {"idx": episode["idx"], "title": episode.get("title")}
    plan = resolve_plan(reg, project=p, episode=ep_in, segment=seg_in, overrides=overrides,
                        branch=branch, explicit=explicit)
    val = validate_plan(reg, plan, project=p, segment=seg_in, adult_consent=adult_consent)
    apply_validation(plan, val)
    return plan


def _all_segment_keys(conn, pid: str) -> list[dict]:
    rows = conn.execute(
        "SELECT e.idx AS ep, s.idx AS seg FROM segments s JOIN episodes e ON e.id=s.episode_id "
        "WHERE s.project_id=? ORDER BY e.idx, s.idx", (pid,)).fetchall()
    return [{"ep": int(r["ep"]), "seg": int(r["seg"])} for r in rows]


def plan_summary(reg: Registry, settings: Settings, pid: str) -> dict:
    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        keys = _all_segment_keys(conn, pid)
        summary = []
        counts = {"segments": len(keys), "stale": 0, "failed": 0, "done": 0}
        for k in keys:
            plan = resolve_segment_plan(reg, conn, pid, k["ep"], k["seg"])
            row = _segment_row(conn, pid, k["ep"], k["seg"])
            stale = _compute_stale(plan, row)
            if stale:
                counts["stale"] += 1
            if row.get("selected_clip_id"):
                counts["done"] += 1
            if row.get("status") == "failed":
                counts["failed"] += 1
            summary.append({
                "ep": k["ep"], "seg": k["seg"], "code": row["code"],
                "status": row["status"], "image_recipe": plan.get("image_recipe"),
                "video_recipe": plan.get("video_recipe"),
                "plan_hash": plan.get("plan_hash"),
                "stage_plan_hashes": plan.get("stage_plan_hashes"),
                "stale": stale,
                "validation": {"ok": plan["validation"].get("ok"),
                               "errors": len(plan["validation"].get("errors") or []),
                               "warns": len(plan["validation"].get("warns") or [])},
            })
        return {"project_id": pid, "revision": p["revision"], "counts": counts,
                "summary": summary, "defaults": p["defaults"]}
    finally:
        conn.close()


def _compute_stale(plan: dict, segment: dict) -> list[dict]:
    """Stale = stored plan hashes differ from current resolved plan hashes."""
    meta = segment.get("meta") or {}
    stored = meta.get("stage_plan_hashes") or {}
    if not stored:
        return []
    cur = plan.get("stage_plan_hashes") or {}
    out = []
    for stage, h in cur.items():
        if stage in stored and stored[stage] != h:
            out.append({"stage": stage, "reasons": ["plan changed since last apply"]})
    return out


def segment_view(reg: Registry, conn, pid: str, segment: dict, plan: dict | None = None, *, settings=None) -> dict:
    ep = segment.get("ep")
    if ep is None:
        ep = conn.execute("SELECT idx FROM episodes WHERE id=?", (segment["episode_id"],)).fetchone()["idx"]
    seg = segment["idx"]
    if plan is None:
        plan = resolve_segment_plan(reg, conn, pid, ep, seg)
    stage_states = {"prompts": "missing", "assets": "missing", "keyframes": "missing",
                    "video": "missing", "finish": "missing"}
    pv = conn.execute("SELECT COUNT(*) AS n FROM prompt_versions WHERE segment_id=?", (segment["id"],)).fetchone()["n"]
    if pv:
        stage_states["prompts"] = "ready"
    if segment.get("selected_keyframe_id"):
        stage_states["keyframes"] = "ready"
    if segment.get("selected_clip_id"):
        stage_states["video"] = "ready"
    # assets are project-level: "ready" once every asset has a selected version
    # whose image file exists on disk (legacy_missing placeholders do not count).
    a_rows = conn.execute(
        "SELECT a.selected_version_id, av.image_path, av.status FROM assets a "
        "LEFT JOIN asset_versions av ON av.id=a.selected_version_id WHERE a.project_id=?",
        (pid,),
    ).fetchall()
    if a_rows:
        assets_ready = all(
            r["selected_version_id"] and r["status"] != "legacy_missing"
            and r["image_path"] and Path(r["image_path"]).is_file()
            for r in a_rows
        )
        stage_states["assets"] = "ready" if assets_ready else "missing"
    # finish is episode-level: ready when a delivery record exists for this episode
    ep_id = segment.get("episode_id")
    if ep_id:
        deliv = conn.execute(
            "SELECT 1 FROM deliveries WHERE project_id=? AND episode_id=? LIMIT 1", (pid, ep_id)
        ).fetchone()
        if deliv:
            stage_states["finish"] = "ready"
    stale = _compute_stale(plan, segment)
    seen_stale = {x.get("stage") for x in stale}
    # Explicit stale markers written by switch/rerun/asset changes (e.g. draft
    # segments that have no stored output hashes yet).
    for item in segment.get("stale") or []:
        st = item.get("stage")
        if st and st not in seen_stale:
            stale.append(item)
            seen_stale.add(st)
    for item in stale:
        st = item["stage"]
        if st in stage_states:
            stage_states[st] = "stale"
    kf_url = None
    if segment.get("selected_keyframe_id"):
        kf = conn.execute("SELECT image_path FROM keyframes WHERE id=?", (segment["selected_keyframe_id"],)).fetchone()
        if kf and kf["image_path"]:
            kf_url = kf["image_path"]
    meta = segment.get("meta")
    if not isinstance(meta, dict):
        meta = _json(segment.get("meta_json", "{}"), {})
    plan_video = plan.get("video") if isinstance(plan.get("video"), dict) else {}
    plan_mode = str(plan.get("mode") or plan_video.get("mode") or segment.get("mode") or "ref2va").lower()
    if plan_mode not in ("ref2va", "i2va", "fl2va"):
        plan_mode = "ref2va"
    cont_info = continuity.continuity_info(conn, segment, plan_mode, settings=settings)
    return {
        "id": segment["id"], "ep": int(ep), "idx": int(seg), "code": segment["code"],
        "title": segment.get("title") or "",
        "duration_sec": segment.get("duration_sec"), "mode": segment.get("mode"),
        "motion": segment.get("motion"), "style": segment.get("style"),
        "content_rating": segment.get("content_rating"),
        "status": segment.get("status") or "draft",
        "approved": bool(meta.get("approved")),
        "approved_at": meta.get("approved_at"),
        "approved_by": meta.get("approved_by"),
        "stage_states": stage_states, "stale": stale,
        "effective": {
            "image_recipe": plan.get("image_recipe"),
            "video_recipe": plan.get("video_recipe"),
            "keyframe_recipe": plan.get("keyframe_recipe"),
            "finish_recipe": plan.get("finish_recipe"),
            "style": plan.get("style"), "motion": plan.get("motion"),
            "content_rating": plan.get("content_rating"),
        },
        "selected": {
            "prompt_version": segment.get("selected_prompt_version"),
            "keyframe_id": segment.get("selected_keyframe_id"),
            "clip_id": segment.get("selected_clip_id"),
        },
        "first_frame_url": kf_url,
        "video_continuity": cont_info,
        "overrides_count": len(_json(segment.get("overrides_json", "[]"), [])),
        "notes": segment.get("notes") or "",
        "keyframe_prompt": meta.get("keyframe_prompt") or "",
        "keyframe_refs": [str(x) for x in (meta.get("keyframe_refs") or []) if isinstance(x, str)],
    }


# --------------------------------------------------------------------- preview / switch
def _segments_in_scope(keys: list[dict], scope: dict) -> set[tuple[int, int]]:
    return {(int(s["ep"]), int(s["seg"])) for s in impact_mod.segments_in_scope(keys, scope)}


def preview_switch(reg: Registry, settings: Settings, pid: str, scope: dict, patch: dict,
                   *, base_revision: int | None = None, expected_plan_hash: str | None = None,
                   apply_to: str = "existing", adult_consent: bool | None = None) -> dict:
    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        if base_revision is not None and int(base_revision) != int(p["revision"]):
            raise ManjuError("E_REVISION_CONFLICT",
                             f"项目 revision 已变化（当前 {p['revision']}，请求 {base_revision}）",
                             fix="重新读取项目/计划后再提交", details={"revision": p["revision"]},
                             http_status=409)
        keys = _all_segment_keys(conn, pid)
        in_scope = _segments_in_scope(keys, scope)
        before_plans, after_plans = [], []
        all_errors, all_warns = [], []
        needs_adult = False
        for k in keys:
            b = resolve_segment_plan(reg, conn, pid, k["ep"], k["seg"], adult_consent=adult_consent)
            explicit = patch if (k["ep"], k["seg"]) in in_scope else None
            a = resolve_segment_plan(reg, conn, pid, k["ep"], k["seg"], explicit=explicit,
                                     adult_consent=adult_consent)
            before_plans.append({"ep": k["ep"], "seg": k["seg"], "plan": b})
            after_plans.append({"ep": k["ep"], "seg": k["seg"], "plan": a})
            if (k["ep"], k["seg"]) in in_scope:
                all_errors.extend(a["validation"].get("errors") or [])
                all_warns.extend(a["validation"].get("warns") or [])
                needs_adult = needs_adult or bool(a["validation"].get("needs_adult_consent"))
        if expected_plan_hash:
            hashes = {x["plan"].get("plan_hash") for x in before_plans}
            if expected_plan_hash not in hashes:
                raise ManjuError("E_CONFLICT", "expected_plan_hash 与当前计划不一致",
                                 fix="重新 preview 后再 apply", details={"expected": expected_plan_hash},
                                 http_status=409)
        imp = impact_mod.compute_impact(before_plans, after_plans, scope=scope, segments=keys,
                                        apply_to=apply_to)
        if needs_adult:
            if "内容分级变化需 18+ 确认/内容闸门" not in imp["confirm_reasons"]:
                imp["confirm_reasons"].append("内容分级变化需 18+ 确认/内容闸门")
            imp["requires_confirm"] = True
        if apply_to == "future":
            imp["requires_confirm"] = False
            imp["confirm_reasons"] = []
        # dedupe errors/warns
        errors = _dedupe_items(all_errors)
        warns = _dedupe_items(all_warns)
        # choose representative plans
        rep_plans = [{"ep": x["ep"], "seg": x["seg"], "plan": x["plan"]}
                     for x in after_plans if (x["ep"], x["seg"]) in in_scope]
        if not rep_plans and keys:
            rep_plans = [after_plans[0]]
        project_plan = resolve_project_plan(reg, conn, pid,
                                            explicit=patch if scope.get("kind") == "project" else None,
                                            adult_consent=adult_consent)
        return {
            "effective_plan": project_plan if scope.get("kind") == "project" else (rep_plans[0]["plan"] if rep_plans else project_plan),
            "plans": rep_plans,
            "validation": {"ok": not errors, "errors": errors, "warns": warns,
                           "needs_adult_consent": needs_adult},
            "impact": imp,
            "revision": p["revision"],
            "scope": scope, "patch": patch,
        }
    finally:
        conn.close()


def _dedupe_items(items: list[dict]) -> list[dict]:
    seen, out = set(), []
    for it in items:
        key = (it.get("code"), it.get("message"))
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def apply_switch(reg: Registry, settings: Settings, pid: str, scope: dict, patch: dict, *,
                 apply: str = "plan", apply_to: str = "existing", confirm: bool = False,
                 ack_warnings: list[str] | None = None, base_revision: int | None = None,
                 expected_plan_hash: str | None = None, adult_consent: dict | bool | None = None,
                 actor: str = "owner", agent_task: str | None = None) -> dict:
    if apply not in ("plan", "rerun"):
        raise ValidationError("apply 只能是 plan/rerun", errors=[{"code": "E_VALIDATION", "message": "apply=plan|rerun"}])
    if apply_to not in ("existing", "future"):
        raise ValidationError("apply_to 只能是 existing/future", errors=[{"code": "E_VALIDATION", "message": "apply_to=existing|future"}])
    consent_ok = bool(adult_consent.get("confirmed")) if isinstance(adult_consent, dict) else bool(adult_consent)
    # Validate with consent assumed so a one-shot SFW→adult switch can be
    # confirmed in the same request; consent itself is gated just below.
    pv = preview_switch(reg, settings, pid, scope, patch, base_revision=base_revision,
                        expected_plan_hash=expected_plan_hash, apply_to=apply_to,
                        adult_consent=True)
    validation = pv["validation"]
    errors = validation.get("errors") or []
    warns = validation.get("warns") or []
    if errors:
        raise ValidationError("切换校验未通过", errors=errors, warns=warns)
    # adult consent: any plan produced by this switch rated adult/mixed?
    candidate_plans = [pv["effective_plan"]] + [x["plan"] for x in pv["plans"]]
    needs_adult = any(str(pl.get("content_rating") or "sfw") in ("adult", "mixed")
                      for pl in candidate_plans)
    conn0 = connect(settings.db_path)
    try:
        p0 = get_project(conn0, pid)
    finally:
        conn0.close()
    if needs_adult and not consent_ok and not p0.get("adult_consent_at"):
        raise ManjuError("E_CONFIRM_REQUIRED", "18+ 内容需要确认 18+",
                         fix="传入 adult_consent:{confirmed:true} 并确认 18+",
                         details={"reason": "adult_consent", "needs_adult_consent": True,
                                  "impact": pv["impact"]},
                         http_status=409)
    # confirmation
    if pv["impact"].get("requires_confirm") and not confirm:
        raise ManjuError("E_CONFIRM_REQUIRED", "该切换超过自动上限或属高风险，需要确认",
                         fix="确认影响后带 confirm:true 重新提交",
                         details={"impact": pv["impact"], "confirm_reasons": pv["impact"].get("confirm_reasons") or []},
                         http_status=409)
    ack_set = set(ack_warnings or [])
    ackable = [w for w in warns if w.get("ackable")]
    need_ack = [w for w in ackable if w.get("code") not in ack_set and "*" not in ack_set]
    if need_ack and (apply == "rerun" or pv["impact"].get("requires_confirm")):
        raise ManjuError("E_ACK_REQUIRED", "存在需要确认的警告（ack_warnings）",
                         fix="查看 warnings，确认后带 ack_warnings:[\"*\"] 或具体 code",
                         details={"warnings": need_ack}, http_status=409)

    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        branch = _active_branch(conn, p)
        with transaction(conn):
            seq = conn.execute("SELECT COALESCE(MAX(seq),0)+1 AS n FROM overrides WHERE project_id=?",
                               (pid,)).fetchone()["n"]
            oid = _insert_override(conn, pid, {"scope": scope.get("kind"), **{
                k: v for k, v in scope.items() if k != "kind"}, "patch": patch,
                "note": f"switch {scope.get('kind')} apply={apply} by {actor}"},
                seq=seq, branch_id=branch.get("id"))
            # adult consent record
            if needs_adult and consent_ok and not p.get("adult_consent_at"):
                conn.execute(
                    "UPDATE projects SET adult_consent_at=?, adult_consent_version=?, adult_consent_by=? WHERE id=?",
                    (now_iso(), str((adult_consent or {}).get("version") if isinstance(adult_consent, dict) else "2026-12-22"), actor, pid))
            conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
            _event(conn, pid, "plan.switched", actor=actor,
                   payload={"override_id": oid, "scope": scope, "patch": patch, "apply": apply,
                            "apply_to": apply_to, "impact": pv["impact"], "agent_task": agent_task},
                   branch_id=branch.get("id"))
            # store plan hashes on affected segments + stale markers
            affected_keys = {(a["ep"], a["seg"]) for a in pv["impact"].get("affected") or []}
            keys = _all_segment_keys(conn, pid)
            for k in keys:
                seg_row = _segment_row(conn, pid, k["ep"], k["seg"])
                plan = resolve_segment_plan(reg, conn, pid, k["ep"], k["seg"])
                meta = seg_row.get("meta") or {}
                is_affected = (k["ep"], k["seg"]) in affected_keys
                # Affected segments keep the hashes their outputs were built with
                # so `_compute_stale` also flags them; draft segments rely on
                # stale_json (merged in segment_view).
                if not is_affected:
                    meta["stage_plan_hashes"] = plan.get("stage_plan_hashes") or {}
                    meta["plan_hash"] = plan.get("plan_hash")
                stale = [{"stage": s, "reasons": ["switch applied; rerun required"]}
                         for s in (pv["impact"].get("affected") and next(
                             (a["stages"] for a in pv["impact"]["affected"]
                              if (a["ep"], a["seg"]) == (k["ep"], k["seg"])), []) or [])]
                if apply_to == "future":
                    stale = []
                conn.execute("UPDATE segments SET meta_json=?, stale_json=?, status=? WHERE id=?",
                             (_dump(meta), _dump(stale),
                              ("stale" if stale and seg_row["status"] not in ("draft", "failed") else seg_row["status"]),
                              seg_row["id"]))
            # plan snapshots
            for item in pv["plans"]:
                snap_id = new_id("ps")
                conn.execute(
                    "INSERT INTO plan_snapshots(id,project_id,branch_id,revision,scope_json,plan_hash,plan_json,registry_fingerprint,rules_version,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (snap_id, pid, branch.get("id"), p.get("revision", 0) + 1, _dump(scope),
                     item["plan"].get("plan_hash"), _dump(item["plan"]),
                     reg.fingerprint, "2.22", now_iso()),
                )
            run_id = None
            job_ids: list[str] = []
            if apply == "rerun":
                run_id = new_id("r")
                conn.execute(
                    "INSERT INTO runs(id,project_id,branch_id,kind,scope_json,plan_hash,status,triggered_by,triggered_by_agent,agent_task_id,summary_json,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_id, pid, branch.get("id"), "switch_rerun", _dump(scope),
                     pv["effective_plan"].get("plan_hash"), "queued", actor, None, agent_task,
                     _dump({"affected": len(affected_keys)}), now_iso()),
                )
                for a in pv["impact"].get("affected") or []:
                    seg_row = _segment_row(conn, pid, a["ep"], a["seg"])
                    plan = resolve_segment_plan(reg, conn, pid, a["ep"], a["seg"])
                    for st in a["stages"]:
                        jid = new_id("j")
                        recipe_id = plan.get(f"{st}_recipe") or plan.get("video_recipe")
                        conn.execute(
                            "INSERT INTO jobs(id,run_id,project_id,branch_id,stage,target_type,target_id,engine,recipe_id,combo_hash,params_json,status,priority,created_at) "
                            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            (jid, run_id, pid, branch.get("id"), st, "segment", seg_row["id"],
                             plan.get("toolchain") or "comfy", recipe_id,
                             hashing.combo_hash(plan.get(f"{st}") or plan.get("video") or {}),
                             _dump({"ep": a["ep"], "seg": a["seg"], "plan_hash": plan.get("plan_hash")}),
                             "queued", 50, now_iso()),
                        )
                        job_ids.append(jid)
                _event(conn, pid, "run.created", actor=actor, run_id=run_id,
                       payload={"kind": "switch_rerun", "job_ids": job_ids})
        project = get_project(conn, pid)
        _export_project(conn, settings, pid)
        return {
            "revision": project["revision"], "applied": apply, "apply_to": apply_to,
            "override_id": oid, "impact": pv["impact"], "validation": validation,
            "plan": pv["effective_plan"], "plans": pv["plans"],
            "run_id": run_id, "job_ids": job_ids,
        }
    finally:
        conn.close()


def validate_project(reg: Registry, settings: Settings, pid: str) -> dict:
    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        keys = _all_segment_keys(conn, pid)
        errors, warns = [], []
        if not keys:
            plan = resolve_project_plan(reg, conn, pid)
            errors.extend(plan["validation"].get("errors") or [])
            warns.extend(plan["validation"].get("warns") or [])
        for k in keys:
            plan = resolve_segment_plan(reg, conn, pid, k["ep"], k["seg"])
            errors.extend(plan["validation"].get("errors") or [])
            warns.extend(plan["validation"].get("warns") or [])
        errors, warns = _dedupe_items(errors), _dedupe_items(warns)
        return {"project_id": pid, "ok": not errors, "errors": errors, "warns": warns,
                "needs_adult_consent": bool(p["content_rating"] in ("adult", "mixed") and not p.get("adult_consent_at"))}
    finally:
        conn.close()


# --------------------------------------------------------------------- legacy import
_LEGACY_STYLE_MAP = {
    "真人A": "real_a", "真人B": "real_b", "2.5D_A": "d25_a", "2.5D_B": "d25_b",
    "2.5D_C": "d25_c", "2.5D_D": "d25_d", "2.5D_E": "d25_e", "日漫赛璐璐": "anime",
    
}

# Deterministic target ids for the known migration samples.
_LEGACY_PROJECT_IDS = {
    "demo_normal": "imported--demo-normal",
    }

_D_TAG_RE = re.compile(r"<d>\s*\[(?:Chinese|中文)\]\s*(.*?)</d>", re.S | re.I)


def _legacy_project_id(src_name: str) -> str:
    if src_name in _LEGACY_PROJECT_IDS:
        return _LEGACY_PROJECT_IDS[src_name]
    slug = "".join(ch if (ch.isalnum() or ch in "-_") else "-" for ch in src_name).strip("-").lower()
    return "imported--" + slug.replace("_", "-")


def _named_items(value: Any) -> list[dict]:
    """Normalize screenplay collections that may be lists or dict-keyed-by-name."""
    out: list[dict] = []
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, dict):
                item = dict(v)
                item.setdefault("name", k)
                item.setdefault("key", k)
            else:
                item = {"name": str(k), "key": str(k)}
            out.append(item)
    elif isinstance(value, list):
        for i, v in enumerate(value):
            if isinstance(v, dict):
                item = dict(v)
                item.setdefault("name", item.get("id") or f"item_{i + 1}")
            else:
                item = {"name": str(v)}
            out.append(item)
    return out


def _manifest_items(manifest: Any) -> list[dict]:
    """Return manifest items as a list; items may be a list or dict keyed by id."""
    items = manifest.get("items") if isinstance(manifest, dict) else None
    out: list[dict] = []
    if isinstance(items, dict):
        for key, item in items.items():
            if isinstance(item, dict):
                d = dict(item)
                d.setdefault("_key", key)
                out.append(d)
    elif isinstance(items, list):
        for i, item in enumerate(items):
            if isinstance(item, dict):
                d = dict(item)
                d.setdefault("_key", item.get("id") or item.get("slug") or f"item_{i + 1}")
                out.append(d)
    return out


def _extract_dialogue(prompt: str) -> list[str]:
    return [m.strip() for m in _D_TAG_RE.findall(prompt or "") if m.strip()]


def _legacy_style_info(raw: str | None, reg: Registry) -> tuple[str, list[str], list[dict]]:
    style_id, warns = _norm_style(raw, reg)
    conflicts: list[dict] = []
    if any("歧义" in w for w in warns):
        conflicts.append({
            "code": "style_conflict", "field": "style", "legacy_value": raw,
            "mapped_style_id": style_id, "requires_confirmation": True,
        })
    return style_id, warns, conflicts


def _legacy_gate_entries(legacy: dict, prompts: dict) -> list[dict]:
    """Collect legacy gates from project.json + 03_h3_prompts.json (never re-judged)."""
    entries: list[dict] = []
    seen: set[str] = set()
    sources = (("project", legacy.get("gates") or {}), ("h3", (prompts or {}).get("gates") or {}))
    for source, gates in sources:
        if not isinstance(gates, dict):
            continue
        for gate, info in gates.items():
            if gate in seen or not isinstance(info, dict):
                continue
            seen.add(gate)
            errs = info.get("errors")
            err_n = errs if isinstance(errs, int) else len(errs or [])
            ok = info.get("ok")
            derived = False
            if ok is None and gate == "keyframes":
                ok = not (info.get("missing") or [])
                derived = True
            passed = bool(ok) and err_n == 0
            entries.append({"gate": gate, "status": "pass" if passed else "fail",
                            "source": source, "info": info, "derived": derived})
    return entries


def _collect_legacy_paths(segs: list[dict]) -> tuple[list[str], list[str]]:
    """Return (unique keyframe paths, other referenced asset paths)."""
    kf_paths: list[str] = []
    ref_paths: list[str] = []
    seen: set[str] = set()
    for s in segs:
        kf = s.get("keyframe")
        if kf:
            kf = str(kf)
            if kf not in seen:
                seen.add(kf)
                kf_paths.append(kf)
        for r in s.get("refs") or []:
            path = r.get("path") if isinstance(r, dict) else str(r)
            role = str(r.get("role") or "") if isinstance(r, dict) else ""
            if path and role != "keyframe" and str(path) not in seen:
                seen.add(str(path))
                ref_paths.append(str(path))
    return kf_paths, ref_paths


def _declared_assets(sp: dict) -> list[dict]:
    """Screenplay-declared assets: chars→char, places→env, props_meta→prop, extra_assets→char."""
    out: list[dict] = []

    def add(kind: str, name: str, role: str, meta: dict) -> None:
        out.append({"kind": kind, "name": name, "role": role, "ward": "",
                    "meta": {**meta, "legacy": True, "declared": True}})

    for c in _named_items(sp.get("chars")):
        meta = {k: v for k, v in c.items() if k != "name"}
        add("char", str(c["name"]), "char", meta)
    for p in _named_items(sp.get("places")):
        meta = {k: v for k, v in p.items() if k != "name"}
        add("env", str(p["name"]), "env", meta)
    for prop in _named_items(sp.get("props_meta")):
        if prop.get("asset") is False:
            continue
        meta = {k: v for k, v in prop.items() if k != "name"}
        add("prop", str(prop["name"]), "prop", meta)
    for ex in _named_items(sp.get("extra_assets")):
        name = ex.get("name") or ex.get("slug") or ex.get("key") or ""
        if not name:
            continue
        meta = {k: v for k, v in ex.items() if k != "name"}
        add("char", str(name), str(ex.get("asset_kind") or "character_base"), meta)
    return out


def _manifest_assets(manifest: dict) -> list[dict]:
    out: list[dict] = []
    for it in _manifest_items(manifest):
        kind = str(it.get("kind") or it.get("asset_type") or "char")
        kind = {"character": "char", "environment": "env"}.get(kind, kind)
        if kind not in ("char", "env", "prop"):
            kind = "char"
        slug = str(it.get("slug") or it.get("_key") or it.get("name") or "")
        name = str(it.get("name") or slug)
        if not name:
            continue
        role = str(it.get("asset_type") or kind)
        ward = "L1" if (slug.endswith("_L1") or name.endswith("_L1")) else ""
        meta = {
            "legacy": True, "key": it.get("_key"), "slug": slug, "asset_type": it.get("asset_type"),
            "engine": it.get("engine"), "model": it.get("model"), "lora": it.get("lora"),
            "steps": it.get("steps"), "cfg": it.get("cfg"), "size": it.get("size"),
            "server": it.get("server"), "port": it.get("port"), "seed": it.get("seed"),
            "route": it.get("route"), "at": it.get("at"),
        }
        out.append({"kind": kind, "name": name, "role": role, "ward": ward,
                    "item": it, "meta": meta})
    return out


def _missing_files(dst: Path, kf_paths: list[str], ref_paths: list[str],
                   manifest: dict) -> dict:
    in_source: list[str] = []
    in_fixture: list[str] = []

    def add(lst: list[str], rel: str) -> None:
        if rel not in lst:
            lst.append(rel)

    for rel in kf_paths + ref_paths:
        if not (dst / rel).is_file():
            add(in_source, rel)
            add(in_fixture, rel)
    for it in _manifest_items(manifest):
        rel = str(it.get("rel") or "")
        if not rel or (dst / rel).is_file():
            continue
        add(in_fixture, rel)
        abs_file = it.get("file")
        # A stale absolute path outside the fixture means the image existed in
        # the source project but was omitted from the fixture copy.
        if not (abs_file and Path(str(abs_file)).is_absolute() and not str(abs_file).startswith(str(dst))):
            add(in_source, rel)
    in_source.sort()
    in_fixture.sort()
    return {
        "in_source": in_source,
        "in_fixture": in_fixture,
        "note": (f"{len(in_source)} referenced files missing in source; "
                 f"{len(in_fixture)} missing in the imported copy (files are never auto-regenerated)."),
    }


def _gate_log_duration(dst: Path) -> dict | None:
    logs = dst / "logs"
    if not logs.is_dir():
        return None
    files = sorted(logs.glob("gate_screenplay_*.json"))
    if not files:
        return None
    data = _json(files[-1].read_text(encoding="utf-8"), {})
    detail = data.get("detail") if isinstance(data.get("detail"), dict) else data
    if isinstance(detail, dict) and detail.get("durationSum") is not None:
        return {"file": files[-1].name, "durationSum": detail.get("durationSum"),
                "snappedSum": detail.get("snappedSum"),
                "estimateSeconds": detail.get("estimateSeconds")}
    return None


def _legacy_mismatches(*, legacy: dict, prompts: dict, segs: list[dict], sp: dict,
                       manifest: dict, kf_paths: list[str], ref_paths: list[str],
                       gates: list[dict], style_id: str, style_warns: list[str],
                       has_screenplay: bool, gate_log: dict | None) -> list[str]:
    out: list[str] = []
    texts = [str(s.get("prompt") or "") for s in segs]
    if any("<d>[Chinese]" in t or "<d> [Chinese]" in t for t in texts):
        out.append("prompt_lang: English + <d>[Chinese] (new canonical [中文])")
    if segs and all(
        int(s.get("duration_frames") or 0) == math.ceil(float(s.get("duration_sec") or 0) * 24)
        for s in segs
    ):
        out.append("frames_rule: ceil24 (legacy)")
    engines = legacy.get("engines") or {}
    if isinstance(engines, dict) and any("8188" in str(v) for v in engines.values() if v):
        out.append("engines: http://127.0.0.1:8188 (legacy)")
    cs = (prompts or {}).get("content_source") or {}
    if cs and re.search(r"[A-Za-z]:[\\/]", str(cs)):
        out.append("content_source.assets_check points to a stale absolute path")
    if sp and has_screenplay:
        sp_shots = sp.get("shots") or []
        sp_dur = sum(float(x.get("duration_sec") or x.get("duration") or 0)
                     for x in sp_shots if isinstance(x, dict))
        seg_dur = sum(float(x.get("duration_sec") or 0) for x in segs)
        if sp_shots and segs and abs(sp_dur - seg_dur) > 1.0:
            out.append(f"screenplay {len(sp_shots)} shots / {sp_dur:g}s vs segments {len(segs)} / {seg_dur:g}s (segment table is authoritative)")
    if any("歧义" in w for w in style_warns):
        out.append(f"style: {legacy.get('style')} ambiguous -> {style_id} + confirm")
    if manifest:
        stale = False
        mproj = str(manifest.get("project") or "")
        if mproj and not Path(mproj).exists():
            stale = True
        if not stale:
            for it in _manifest_items(manifest):
                f = it.get("file")
                if f and not Path(str(f)).exists():
                    stale = True
                    break
        if stale:
            out.append("manifest.project/file use stale legacy absolute paths; rel is project-relative")
        items = _manifest_items(manifest)
        if items and all(
            str((it.get("route") or {}).get("engine") or it.get("engine") or "") == "qw_t2i"
            for it in items
        ):
            steps = sorted({int(it.get("steps") or 0) for it in items})
            cfgs = sorted({float(it.get("cfg") or 0) for it in items})
            if steps == [24] and cfgs == [1.6]:
                out.append("asset recipe qw_t2i 24 steps/cfg1.6 (legacy; 1280x720 env, 720x1280 char/other)")
    if not has_screenplay:
        out.append("no 00_screenplay.json; 00_source.md is the legacy screenplay source")
    if segs and not any("dialogue" in s for s in segs):
        out.append("03_h3_prompts segments have no dialogue field; extract from <d> tags")
    if gate_log and segs:
        seg_dur = sum(float(x.get("duration_sec") or 0) for x in segs)
        if abs(float(gate_log.get("durationSum") or 0) - seg_dur) > 1.0:
            out.append(
                f"gate_screenplay durationSum={gate_log.get('durationSum')} / snappedSum={gate_log.get('snappedSum')} vs actual segment sum {seg_dur:g}s"
            )
    for e in gates:
        if e["gate"] != "assets":
            continue
        checked = e["info"].get("checked")
        missing_assets = [p for p in ref_paths if p.startswith("01_assets/")]
        if checked and missing_assets:
            out.append(
                f"gates.assets.checked={checked} while 01_assets is empty and {len(missing_assets)} asset paths are missing"
            )
    if len(kf_paths) == 1 and len(segs) > 1:
        out.append(
            f"only 1 keyframe discovered ({Path(kf_paths[0]).stem}) for {len(segs)} shots; {len(segs) - 1} segments have no keyframe"
        )
    return out


def _gate_log_evidence(dst: Path, gate: str) -> dict | None:
    """Latest logs/gate_<gate>_*.json as read-only evidence (never re-evaluated)."""
    logs = dst / "logs"
    if not logs.is_dir():
        return None
    files = sorted(logs.glob(f"gate_{gate}_*.json"))
    if not files:
        return None
    data = _json(files[-1].read_text(encoding="utf-8"), None)
    if data is None:
        return None
    return {"file": files[-1].name, "data": data}


def _read_legacy_dir(src: Path) -> dict:
    legacy = _json((src / "project.json").read_text(encoding="utf-8"), {}) if (src / "project.json").is_file() else {}
    prompts = _json((src / "03_h3_prompts.json").read_text(encoding="utf-8"), {}) if (src / "03_h3_prompts.json").is_file() else {}
    sp = _json((src / "00_screenplay.json").read_text(encoding="utf-8"), {}) if (src / "00_screenplay.json").is_file() else {}
    manifest = _json((src / "01_assets" / "manifest.json").read_text(encoding="utf-8"), {}) if (src / "01_assets" / "manifest.json").is_file() else {}
    return {"legacy": legacy, "prompts": prompts, "sp": sp, "manifest": manifest,
            "segs": prompts.get("segments") or [], "has_screenplay": (src / "00_screenplay.json").is_file(),
            "has_source_md": (src / "00_source.md").is_file()}


def import_preview(reg: Registry, settings: Settings, src_dir: str | Path) -> dict:
    """Inspect a legacy project dir and return mapping preview + warnings."""
    src = Path(src_dir)
    if not src.is_dir():
        raise NotFoundError("旧项目目录", str(src))
    if not (src / "project.json").is_file():
        return {"ok": False, "source": str(src), "errors": ["缺少 project.json（可能仅素材目录）"],
                "warnings": [], "mapping": {}, "legacy": {}, "conflicts": [], "missing": {}}
    data = _read_legacy_dir(src)
    legacy, prompts, sp, manifest, segs = data["legacy"], data["prompts"], data["sp"], data["manifest"], data["segs"]
    profile, rating = _norm_profile(legacy.get("line"), legacy.get("style"), None)
    style_id, style_warns, conflicts = _legacy_style_info(legacy.get("style"), reg)
    kf_paths, ref_paths = _collect_legacy_paths(segs)
    gates = _legacy_gate_entries(legacy, prompts)
    gate_log = _gate_log_duration(src)
    declared = _declared_assets(sp)
    manifest_specs = _manifest_assets(manifest)
    missing = _missing_files(src, kf_paths, ref_paths, manifest)
    warnings = list(style_warns)
    if not segs:
        warnings.append("03_h3_prompts.json 不存在或无 segments")
    if not (src / "01_assets").is_dir():
        warnings.append("无 01_assets（资产文件缺失，仅可映射剧本/提示词）")
    if not (src / "02_keyframes").is_dir():
        warnings.append("无 02_keyframes（关键帧文件缺失，仅保留引用）")
    if not (src / "04_clips").is_dir():
        warnings.append("无 04_clips（视频片段缺失）")
    if rating == "adult":
        warnings.append("18+ 内容：导入后仍需 18+ 确认与内容 gate")
    shots_n = len(sp.get("shots") or []) or len({int(s.get("shot_index") or s.get("index") or i + 1) for i, s in enumerate(segs)})
    link_count = sum(1 for s in segs if s.get("keyframe"))
    mismatches = _legacy_mismatches(
        legacy=legacy, prompts=prompts, segs=segs, sp=sp, manifest=manifest,
        kf_paths=kf_paths, ref_paths=ref_paths, gates=gates, style_id=style_id,
        style_warns=style_warns, has_screenplay=data["has_screenplay"], gate_log=gate_log,
    )
    return {
        "ok": True,
        "source": str(src),
        "project_id": _legacy_project_id(src.name),
        "mapping": {
            "profile": profile, "content_rating": rating, "style": style_id,
            "style_conflict": bool(conflicts), "requires_confirmation": bool(conflicts),
            "segments": len(segs), "shots": shots_n,
            "keyframe_refs": len(kf_paths), "keyframe_links": link_count,
            "assets": len(manifest_specs), "assets_declared": len(declared),
            "mode": (segs[0].get("mode") if segs else None),
        },
        "counts": {
            "shots": shots_n, "segments": len(segs), "keyframes": len(kf_paths),
            "keyframe_links": link_count, "assets": len(manifest_specs),
            "assets_declared": len(declared),
        },
        "legacy": {"line": legacy.get("line"), "style": legacy.get("style"),
                   "stage": legacy.get("stage"), "gates": legacy.get("gates") or {},
                   "h3_gates": prompts.get("gates") or {},
                   "playback_rate": legacy.get("playback_rate")},
        "conflicts": conflicts,
        "missing": missing,
        "legacy_gate_statuses": {e["gate"]: e["status"] for e in gates},
        "legacy_param_mismatch": mismatches,
        "warnings": warnings,
        "errors": [],
    }


def import_legacy_project(reg: Registry, settings: Settings, src_dir: str | Path, *,
                          project_id: str | None = None, title: str | None = None,
                          actor: str = "owner", confirm_adult: bool = False) -> dict:
    """Copy a legacy project into projects/<pid> and build DB rows.

    The source directory is never modified.  Legacy values are kept as legacy
    metadata and are not re-judged by new rules; no automatic reruns happen.
    """
    src = Path(src_dir)
    prev = import_preview(reg, settings, src)
    if not prev["ok"]:
        raise ValidationError("旧项目缺少 project.json，无法导入", errors=[{"code": "E_IMPORT", "message": "; ".join(prev["errors"])}])
    data = _read_legacy_dir(src)
    legacy, prompts, sp, manifest, segs = data["legacy"], data["prompts"], data["sp"], data["manifest"], data["segs"]
    profile, rating = _norm_profile(legacy.get("line"), legacy.get("style"), None)
    if rating == "adult" and not confirm_adult:
        raise ManjuError("E_CONFIRM_REQUIRED", "导入 18+ 项目需要确认 18+",
                         fix="传入 confirm_adult:true（确认 18+ 后写入记录）",
                         details={"reason": "adult_consent", "mapping": prev["mapping"]}, http_status=409)
    pid = project_id or _legacy_project_id(src.name)
    settings.ensure_dirs()
    dst = settings.projects_dir / pid
    if dst.exists():
        raise ConflictError(f"目标项目已存在：{dst}", fix="换 project_id 或先删除/归档旧副本")
    # copy source (never modify source); keep legacy project.json as a backup
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("*.mp4", "*.webm", "*.wav", "*.tmp"))
    if (dst / "project.json").is_file():
        shutil.copy2(dst / "project.json", dst / "project.v1.bak.json")

    style_id, style_warns, conflicts = _legacy_style_info(legacy.get("style"), reg)
    kf_paths, ref_paths = _collect_legacy_paths(segs)
    gate_entries = _legacy_gate_entries(legacy, prompts)
    gate_log = _gate_log_duration(dst)
    declared_specs = _declared_assets(sp)
    manifest_specs = _manifest_assets(manifest)
    missing = _missing_files(dst, kf_paths, ref_paths, manifest)
    mismatches = _legacy_mismatches(
        legacy=legacy, prompts=prompts, segs=segs, sp=sp, manifest=manifest,
        kf_paths=kf_paths, ref_paths=ref_paths, gates=gate_entries, style_id=style_id,
        style_warns=style_warns, has_screenplay=data["has_screenplay"], gate_log=gate_log,
    )
    legacy_models: list[str] = []
    for spec in manifest_specs:
        model_name = spec["item"].get("model")
        if not model_name:
            continue
        m = reg.model(str(model_name))
        if m and (m.get("available") is False or m.get("status") in ("missing", "deprecated")):
            if str(model_name) not in legacy_models:
                legacy_models.append(str(model_name))

    now = now_iso()
    defaults: dict = {}
    for k in ("aspect", "fps", "playback_rate"):
        if legacy.get(k) is not None:
            defaults[k] = legacy[k]
    if legacy.get("style"):
        defaults["style"] = style_id
    warnings = list(prev.get("warnings") or [])
    for m in mismatches:
        if m not in warnings:
            warnings.append(m)
    gate_statuses = {e["gate"]: e["status"] for e in gate_entries}
    report: dict = {"source": str(src), "target": str(dst), "warnings": warnings, "counts": {}}

    conn = connect(settings.db_path)
    try:
        with transaction(conn):
            legacy_block = {
                "source": str(src), "legacy": legacy, "legacy_style": legacy.get("style"),
                "legacy_line": legacy.get("line"), "legacy_gates": legacy.get("gates") or {},
                "legacy_h3_gates": prompts.get("gates") or {},
                "legacy_gate_statuses": gate_statuses, "style_conflict": bool(conflicts),
                "legacy_param_mismatch": mismatches, "missing": missing,
                "gate_log": gate_log, "warnings": warnings,
            }
            conn.execute(
                "INSERT INTO projects(id,title,type,schema_version,root_path,profile,content_rating,revision,"
                "adult_consent_at,adult_consent_version,adult_consent_by,defaults_json,policy_json,legacy_json,"
                "status,created_at,updated_at,meta_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (pid, title or legacy.get("title") or src.name, "manju", 2, str(dst), profile, rating, 1,
                 now if rating in ("adult", "mixed") else None,
                 "legacy" if rating in ("adult", "mixed") else None,
                 actor if rating in ("adult", "mixed") else None,
                 _dump(defaults), _dump({"model_restriction": "none", "content_gate": "strict"}),
                 _dump(legacy_block), "active", now, now,
                 _dump({"import_warnings": warnings, "legacy": True,
                        "legacy_param_mismatch": mismatches, "style_conflict": bool(conflicts)})),
            )
            branch_id = new_id("b")
            conn.execute("INSERT INTO branches(id,project_id,name,config_json,created_at) VALUES (?,?,?,?,?)",
                         (branch_id, pid, "main", _dump({}), now))
            conn.execute("UPDATE projects SET active_branch_id=? WHERE id=?", (branch_id, pid))
            # single episode (legacy has no episode split; 114/29/10 segments)
            ep_id = new_id("e")
            conn.execute(
                "INSERT INTO episodes(id,project_id,idx,code,title,summary,overrides_json,status) VALUES (?,?,?,?,?,?,?,?)",
                (ep_id, pid, 1, ep_code(1), "第1集", "", _dump([]), "legacy"),
            )
            # shots from screenplay (or unique shot_index / 1:1 order for demo)
            shot_ids: dict[int, str] = {}
            for i, sh in enumerate(sp.get("shots") or []):
                idx = int(sh.get("index") or i + 1)
                sid = new_id("h")
                shot_ids[idx] = sid
                conn.execute("INSERT INTO shots(id,episode_id,idx,code,spec_json) VALUES (?,?,?,?,?)",
                             (sid, ep_id, idx, shot_code(idx), _dump(sh)))
            for i, s in enumerate(segs):
                shot_idx = int(s.get("shot_index") or s.get("index") or i + 1)
                if shot_idx not in shot_ids:
                    sid = new_id("h")
                    shot_ids[shot_idx] = sid
                    conn.execute("INSERT INTO shots(id,episode_id,idx,code,spec_json) VALUES (?,?,?,?,?)",
                                 (sid, ep_id, shot_idx, shot_code(shot_idx), _dump({"legacy": True})))

            # -------- assets: screenplay declarations + manifest items
            def insert_asset(spec: dict, version: dict | None = None) -> str:
                row = conn.execute("SELECT id FROM assets WHERE project_id=? AND kind=? AND name=?",
                                   (pid, spec["kind"], spec["name"])).fetchone()
                if row:
                    aid = row["id"]
                else:
                    aid = new_id("a")
                    conn.execute(
                        "INSERT INTO assets(id,project_id,kind,name,role,locked,meta_json,selected_version_id,created_at,updated_at) "
                        "VALUES (?,?,?,?,?,?,?,?,?,?)",
                        (aid, pid, spec["kind"], spec["name"], spec["role"], 0,
                         _dump(spec["meta"]), None, now, now),
                    )
                if version:
                    av_id = new_id("av")
                    conn.execute(
                        "INSERT INTO asset_versions(id,asset_id,version,recipe_id,engine,combo_hash,role,ward,lang,"
                        "params_json,prompt_text,image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (av_id, aid, 1, version.get("recipe_id"), version.get("engine"), None,
                         version.get("role") or spec["role"], version.get("ward") or spec["ward"],
                         version.get("lang") or "", _dump(version.get("params") or {}),
                         version.get("prompt"), version.get("image_path"), version.get("sha256"),
                         version.get("status") or "legacy", version.get("seed"), now),
                    )
                    conn.execute("UPDATE assets SET selected_version_id=? WHERE id=?", (av_id, aid))
                return aid

            declared_count = 0
            for spec in declared_specs:
                insert_asset(spec)
                declared_count += 1
            manifest_count = 0
            asset_rows = 0
            for spec in manifest_specs:
                it = spec["item"]
                rel = str(it.get("rel") or "")
                img_path = str(dst / rel) if rel else None
                sha = hashing.sha256_file(img_path) if img_path and Path(img_path).is_file() else None
                route = it.get("route") if isinstance(it.get("route"), dict) else {}
                params = {k: it.get(k) for k in ("model", "lora", "steps", "cfg", "size", "server", "port",
                                                 "prompt_chars", "seconds", "at", "asset_type", "slug") if it.get(k) is not None}
                if route:
                    params["route"] = route
                insert_asset(spec, {
                    "recipe_id": route.get("template") or it.get("engine"),
                    "engine": it.get("engine") or route.get("engine") or "",
                    "role": spec["role"], "ward": spec["ward"], "lang": route.get("prompt_lang") or "",
                    "params": params, "image_path": img_path, "sha256": sha,
                    "status": "legacy" if sha else "legacy_missing", "seed": it.get("seed"),
                })
                manifest_count += 1
            asset_rows = declared_count + manifest_count

            # -------- segments + prompts + keyframes (N:1)
            kf_by_path: dict[str, dict] = {}
            kf_versions: dict[tuple[str, str], int] = {}
            kf_count = 0
            link_count = 0
            seg_count = 0
            for i, s in enumerate(segs):
                idx = int(s.get("index") or i + 1)
                shot_idx = int(s.get("shot_index") or s.get("index") or i + 1)
                dur = float(s.get("duration_sec") or 8.0)
                mode = str(s.get("mode") or "i2va")
                prompt = str(s.get("prompt") or "")
                dialogue = _extract_dialogue(prompt)
                seg_id = new_id("s")
                meta = {
                    "legacy": True, "shot_index": shot_idx, "part": int(s.get("part") or 1),
                    "parts_total": int(s.get("parts_total") or 1), "state": s.get("state"),
                    "speaker_inference": s.get("speaker_inference"), "frames_rule": "ceil24",
                    "legacy_index": idx, "keyframe_source": s.get("keyframe_source"),
                    "refs": s.get("refs") or [], "dialogue": dialogue,
                }
                conn.execute(
                    "INSERT INTO segments(id,episode_id,project_id,idx,code,title,shot_id,part,parts_total,duration_sec,"
                    "duration_frames,frames_snapped,mode,motion,style,content_rating,overrides_json,meta_json,"
                    "stage_states_json,stale_json,status,selected_prompt_version,notes) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (seg_id, ep_id, pid, idx, seg_code(idx), str(s.get("title") or f"第{idx}段"),
                     shot_ids[shot_idx], int(s.get("part") or 1), int(s.get("parts_total") or 1),
                     dur, s.get("duration_frames"), None, mode, "dialogue", None, None, _dump([]),
                     _dump(meta), _dump({}), _dump([]), "legacy", 1, ""),
                )
                pv_id = new_id("pv")
                deps = {"legacy": True, "frames_rule": "ceil24", "dialogue": dialogue,
                        "shot_index": shot_idx, "part": int(s.get("part") or 1),
                        "parts_total": int(s.get("parts_total") or 1), "index": idx}
                conn.execute(
                    "INSERT INTO prompt_versions(id,segment_id,version,format,dialect,template_id,prompt_text,"
                    "prompt_hash,compiler,deps_json,rules_version,lint_json,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (pv_id, seg_id, 1, mode, "en", "legacy", prompt,
                     hashing.short_hash(prompt), "legacy", _dump(deps), "legacy",
                     _dump({"legacy": True}), now),
                )
                kf_rel = s.get("keyframe")
                if kf_rel:
                    kf_rel = str(kf_rel)
                    if kf_rel not in kf_by_path:
                        kf_path = dst / kf_rel
                        sha = hashing.sha256_file(kf_path) if kf_path.is_file() else None
                        role = "closeup" if ("_closeup" in kf_rel.replace("\\", "/") or Path(kf_rel).name.startswith("pov_")) else "first"
                        ver_key = (shot_ids[shot_idx], role)
                        ver = kf_versions.get(ver_key, 0) + 1
                        kf_versions[ver_key] = ver
                        kf_id = new_id("k")
                        kf_by_path[kf_rel] = {"id": kf_id, "role": role, "sha256": sha}
                        kf_count += 1
                        conn.execute(
                            "INSERT INTO keyframes(id,project_id,shot_id,segment_id,role,idx,version,ward,recipe_id,"
                            "combo_hash,engine,params_json,prompt_text,source_refs_json,base_role,image_path,sha256,"
                            "status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            (kf_id, pid, shot_ids[shot_idx], None, role, 0, ver, "", None, None, "legacy",
                             _dump({"legacy": True, "frames_rule": "ceil24"}),
                             None, _dump([{"path": kf_rel, "role": "keyframe"}]),
                             None, str(kf_path), sha,
                             "legacy" if sha else "legacy_missing", s.get("seed"), now),
                        )
                    kf_id = kf_by_path[kf_rel]["id"]
                    kf_role = kf_by_path[kf_rel]["role"]
                    conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                                 (kf_id, seg_id, 0, kf_role))
                    conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kf_id, seg_id))
                    link_count += 1
                seg_count += 1

            # -------- legacy gates -> gate_results (not re-judged, non-blocking)
            for e in gate_entries:
                info = e["info"]
                errs = info.get("errors")
                err_list = errs if isinstance(errs, list) else ([{"message": f"errors={errs}"}] if errs else [])
                warns_v = info.get("warns")
                warn_list = warns_v if isinstance(warns_v, list) else ([{"message": f"warns={warns_v}"}] if warns_v else [])
                gid = new_id("g")
                details = {"legacy": True, "derived": e["derived"], "source": e["source"], "info": info}
                log_ev = _gate_log_evidence(dst, e["gate"])
                if log_ev:
                    details["evidence"] = log_ev
                conn.execute(
                    "INSERT INTO gate_results(id,project_id,target_type,target_id,group_name,rule_id,gate,status,level,"
                    "source,mode,stage,errors_json,warns_json,details_json,rules_version,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (gid, pid, "project", pid, "legacy", f"legacy:{e['gate']}", e["gate"], e["status"],
                     "legacy", "legacy", "legacy", "legacy", _dump(err_list), _dump(warn_list),
                     _dump(details), "legacy", now),
                )

            # -------- legacy clips (if any; fixtures have none)
            clip_count = 0
            clip_dir = dst / "04_clips"
            clip_files = sorted(clip_dir.glob("*.mp4")) if clip_dir.is_dir() else []
            ep_mp4 = dst / "episode.mp4"
            if ep_mp4.is_file():
                clip_files.append(ep_mp4)
            for p in clip_files:
                cid = new_id("c")
                sha = hashing.sha256_file(str(p))
                kind = "series" if p.name == "episode.mp4" else "single"
                conn.execute(
                    "INSERT INTO clips(id,project_id,segment_id,branch_id,kind,version,video_path,sha256,status,created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (cid, pid, None, branch_id, kind, 1, str(p), sha, "legacy", now),
                )
                clip_count += 1

            gate_logs = len(list((dst / "logs").glob("gate_*.json"))) if (dst / "logs").is_dir() else 0
            counts = {
                "episodes": 1, "shots": len(shot_ids), "segments": seg_count,
                "prompt_versions": seg_count, "keyframes": kf_count, "keyframe_links": link_count,
                "assets": manifest_count, "assets_declared": declared_count,
                "assets_total": asset_rows, "clips": clip_count, "gate_logs": gate_logs,
            }
            report["counts"] = counts
            report["mapped"] = {
                "title": title or legacy.get("title") or src.name,
                "profile": profile, "content_rating": rating, "style_id": style_id,
                "aspect": legacy.get("aspect"), "fps": legacy.get("fps"),
                "shots": len(shot_ids), "segments": seg_count, "keyframes": kf_count,
                "keyframe_links": link_count, "assets": manifest_count,
            }
            report["missing"] = missing
            report["legacy_models"] = legacy_models
            report["conflicts"] = conflicts
            report["legacy_param_mismatch"] = mismatches
            report["legacy_gate_statuses"] = gate_statuses
            report["do_not_auto_rerun"] = True
            report["legacy"] = legacy_block
            _event(conn, pid, "project.imported", actor=actor,
                   payload={"source": str(src), "counts": counts, "gates": gate_statuses,
                            "conflicts": conflicts, "missing_count": len(missing["in_fixture"]),
                            "warnings": warnings, "legacy_param_mismatch": mismatches})
    finally:
        conn.close()
    conn = connect(settings.db_path)
    try:
        _export_project(conn, settings, pid)
        report["project_id"] = pid
        report["target"] = str(dst)
    finally:
        conn.close()
    return report


# --------------------------------------------------------------------- events/manifest
def list_events(conn, pid: str | None = None, *, after_id: int = 0, limit: int = 200) -> list[dict]:
    if pid:
        rows = conn.execute("SELECT * FROM events WHERE project_id=? AND id>? ORDER BY id LIMIT ?",
                            (pid, after_id, limit)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM events WHERE id>? ORDER BY id LIMIT ?", (after_id, limit)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["payload"] = _json(d.pop("payload_json", "{}"), {})
        out.append(d)
    return out


def build_manifest(settings: Settings, pid: str) -> dict:
    """Rebuild manifest from DB/artifacts (v2 §4.5)."""
    conn = connect(settings.db_path)
    try:
        p = get_project(conn, pid)
        keys = _all_segment_keys(conn, pid)
        segments: dict[str, Any] = {}
        for k in keys:
            seg_row = _segment_row(conn, pid, k["ep"], k["seg"])
            seg: dict[str, Any] = {}
            pv = conn.execute("SELECT * FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1",
                              (seg_row["id"],)).fetchone()
            if pv:
                seg["prompt"] = {"version": pv["version"], "prompt_hash": pv["prompt_hash"],
                                 "dialect": pv["dialect"], "format": pv["format"],
                                 "legacy": bool(_json(pv["deps_json"], {}).get("legacy"))}
            kf = None
            if seg_row.get("selected_keyframe_id"):
                kf = conn.execute("SELECT * FROM keyframes WHERE id=?", (seg_row["selected_keyframe_id"],)).fetchone()
            if kf:
                seg["keyframe"] = {"id": kf["id"], "role": kf["role"], "sha256": kf["sha256"],
                                   "status": kf["status"], "path": kf["image_path"]}
            clip = None
            if seg_row.get("selected_clip_id"):
                clip = conn.execute("SELECT * FROM clips WHERE id=?", (seg_row["selected_clip_id"],)).fetchone()
            if clip:
                seg["video"] = {"selected": {"clip_id": clip["id"], "sha256": clip["sha256"],
                                             "version": clip["version"], "kind": clip["kind"]},
                                "recipe_id": clip["recipe_id"], "combo_hash": clip["combo_hash"],
                                "plan_hash": clip["plan_hash"], "params": _json(clip["params_json"], {})}
            segments[f"{seg_row['code']}"] = seg
        return {"schema": "manju.manifest/v2", "project": pid, "generated_at": now_iso(),
                "rules_version": "2.22", "registry_fingerprint": None, "segments": segments,
                "note": "rebuilt from DB/artifacts; legacy entries are not re-judged"}
    finally:
        conn.close()
