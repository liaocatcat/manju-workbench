"""M3 bridge API: prompt compile/lint/update + source/screenplay storage."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import actor_of, require_human_production, require_token
from app.core import deletion, prompts as prompts_mod
from app.core import screenplay as screenplay_mod
from app.core import store
from app.core.ids import now_iso
from app.db.conn import connect, transaction
from app.errors import NotFoundError, ValidationError
from app.registry.loader import load_registry

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _seg_by_id(conn, sid: str) -> dict:
    row = conn.execute(
        "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
        (sid,),
    ).fetchone()
    if not row:
        raise NotFoundError("段", sid)
    d = dict(row)
    d["meta"] = store._json(d.get("meta_json", "{}"), {})
    return d


def _project_root(request: Request, pid: str) -> Path:
    st = _st(request)
    return st.projects_dir / pid


# --------------------------------------------------------------------- prompts
@router.post("/projects/{pid}/prompts/compile", dependencies=AUTH)
async def compile_prompts(request: Request, pid: str, body: dict = Body(default={}),
                          actor: dict = Depends(actor_of)):
    st = _st(request)
    reg = load_registry(st, force=False)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        items = prompts_mod.compile_project(
            reg, conn, pid, ep=body.get("ep"), segs=body.get("segs"),
            force=bool(body.get("force")), prompts=body.get("prompts") if isinstance(body.get("prompts"), dict) else None,
            dialogues=body.get("dialogues") if isinstance(body.get("dialogues"), dict) else None,
            actor=actor["actor"], auto=bool(body.get("auto")),
        )
        # A newly compiled/selected prompt invalidates videos (and deliveries) built from the old one.
        stale_n = 0
        with transaction(conn):
            for it in items:
                if it.get("reused"):
                    continue
                seg = conn.execute("SELECT selected_clip_id FROM segments WHERE id=?", (it["segment_id"],)).fetchone()
                if seg and seg["selected_clip_id"]:
                    store.mark_segment_stale(conn, it["segment_id"], ["video", "finish"], reason="prompt changed")
                    stale_n += 1
            if stale_n:
                conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
        return _ok({"items": items, "total": len(items), "stale_segments": stale_n})
    finally:
        conn.close()


@router.get("/segments/{sid}/prompts", dependencies=AUTH)
async def list_segment_prompts(request: Request, sid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        seg = _seg_by_id(conn, sid)
        rows = conn.execute("SELECT * FROM prompt_versions WHERE segment_id=? ORDER BY version DESC", (sid,)).fetchall()
        items = []
        for r in rows:
            d = dict(r)
            d["deps"] = store._json(d.pop("deps_json", "{}"), {})
            d["lint"] = store._json(d.pop("lint_json", "{}"), {})
            items.append(d)
        return _ok({"segment_id": sid, "ep": seg["ep_idx"], "seg": seg["idx"],
                    "selected_version": seg.get("selected_prompt_version"),
                    "items": items, "total": len(items)})
    finally:
        conn.close()


@router.put("/segments/{sid}/prompts", dependencies=AUTH)
async def update_segment_prompt(request: Request, sid: str, body: dict = Body(default={}),
                                actor: dict = Depends(actor_of)):
    st = _st(request)
    text = str(body.get("prompt_text") or body.get("prompt") or "")
    if not text.strip():
        raise ValidationError("prompt_text 不能为空", errors=[{"code": "E_VALIDATION", "message": "prompt_text 必填"}])
    conn = connect(st.db_path)
    try:
        seg = _seg_by_id(conn, sid)
        pid = seg["project_id"]
        lint = prompts_mod.lint_prompt(text)
        saved = prompts_mod.save_prompt(
            conn, pid, seg, text=text, dialect=str(body.get("dialect") or "zh"),
            fmt=str(body.get("format") or seg.get("mode") or "ref2va"),
            template_id=body.get("template_id"), compiler="manual", actor=actor["actor"],
            select=bool(body.get("select", True)),
        )
        saved["lint"] = lint
        # Manual prompt update → videos built from the previous prompt become stale.
        stale_n = 0
        with transaction(conn):
            seg2 = conn.execute("SELECT selected_clip_id FROM segments WHERE id=?", (sid,)).fetchone()
            if saved.get("selected") and seg2 and seg2["selected_clip_id"]:
                store.mark_segment_stale(conn, sid, ["video", "finish"], reason="prompt edited")
                conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
                stale_n = 1
        saved["stale_segments"] = stale_n
        return _ok(saved, 201)
    finally:
        conn.close()


@router.post("/segments/{sid}/prompts/lint", dependencies=AUTH)
async def lint_segment_prompt(request: Request, sid: str, body: dict = Body(default={})):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        seg = _seg_by_id(conn, sid)
        text = body.get("prompt_text") or body.get("prompt")
        if not text:
            row = conn.execute(
                "SELECT prompt_text FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1", (sid,)
            ).fetchone()
            text = row["prompt_text"] if row else ""
        reg = load_registry(st, force=False)
        plan = store.resolve_segment_plan(reg, conn, pid=seg["project_id"], ep=seg["ep_idx"], seg=seg["idx"])
        dlg = seg["meta"].get("dialogue") if isinstance(seg["meta"].get("dialogue"), list) else None
        return _ok(prompts_mod.lint_prompt(str(text), plan=plan, dialogue=dlg))
    finally:
        conn.close()


# --------------------------------------------------------------------- source / screenplay
@router.get("/projects/{pid}/source", dependencies=AUTH)
async def get_source(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
    finally:
        conn.close()
    p = _project_root(request, pid) / "00_source.md"
    return _ok({"project_id": pid, "text": p.read_text(encoding="utf-8") if p.is_file() else "",
                "exists": p.is_file()})


@router.put("/projects/{pid}/source", dependencies=AUTH)
async def put_source(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    text = str(body.get("text") or body.get("source") or "")
    conn = connect(st.db_path)
    try:
        with transaction(conn):
            store.get_project(conn, pid)
            store._event(conn, pid, "source.updated", actor=actor["actor"], payload={"chars": len(text)})
    finally:
        conn.close()
    root = _project_root(request, pid)
    root.mkdir(parents=True, exist_ok=True)
    (root / "00_source.md").write_text(text, encoding="utf-8")
    return _ok({"project_id": pid, "chars": len(text), "path": "00_source.md"})


@router.get("/projects/{pid}/screenplay", dependencies=AUTH)
async def get_screenplay(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
    finally:
        conn.close()
    p = _project_root(request, pid) / "00_screenplay.json"
    data = store._json(p.read_text(encoding="utf-8"), {}) if p.is_file() else {}
    return _ok({"project_id": pid, "screenplay": data, "exists": p.is_file()})


@router.put("/projects/{pid}/screenplay", dependencies=AUTH)
async def put_screenplay(request: Request, pid: str, body: dict = Body(default={}),
                         actor: dict = Depends(actor_of)):
    st = _st(request)
    data = body.get("screenplay") if isinstance(body.get("screenplay"), dict) else body
    if not isinstance(data, dict) or not data:
        raise ValidationError("screenplay 必须是非空 JSON 对象", errors=[{"code": "E_VALIDATION", "message": "screenplay 必填"}])
    conn = connect(st.db_path)
    try:
        with transaction(conn):
            store.get_project(conn, pid)
            store._event(conn, pid, "screenplay.updated", actor=actor["actor"],
                         payload={"shots": len(data.get("shots") or [])})
    finally:
        conn.close()
    root = _project_root(request, pid)
    root.mkdir(parents=True, exist_ok=True)
    (root / "00_screenplay.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    return _ok({"project_id": pid, "shots": len(data.get("shots") or []), "path": "00_screenplay.json"})


@router.post("/projects/{pid}/screenplay/parse", dependencies=AUTH)
async def parse_screenplay(request: Request, pid: str, body: dict = Body(default={}),
                           actor: dict = Depends(actor_of)):
    """Parse source text (scene headers / speaker lines / paragraphs) into a segment table.

    Preview by default; ``apply:true`` creates the segments.  ``replace:true``
    replaces the episode's segments first (needs ``confirm:true`` when any
    segment already selected a keyframe/clip; old artifact files are kept).
    """
    st = _st(request)
    body = body or {}
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        root = _project_root(request, pid)
        src_path = root / "00_source.md"
        text = str(body.get("text") or "").strip()
        if text:
            root.mkdir(parents=True, exist_ok=True)
            src_path.write_text(text, encoding="utf-8")
            with transaction(conn):
                store._event(conn, pid, "source.updated", actor=actor["actor"], payload={"chars": len(text)})
        elif src_path.is_file():
            text = src_path.read_text(encoding="utf-8")
        if not text.strip():
            raise ValidationError("没有原文可解析", errors=[{"code": "E_VALIDATION", "message": "先粘贴原文或保存 source"}])
        ep = int(body.get("ep") or 1)
        existing = [k for k in store._all_segment_keys(conn, pid) if k["ep"] == ep]
        replace = bool(body.get("replace"))
        apply = bool(body.get("apply"))
        start_seg = 1 if replace else (max((k["seg"] for k in existing), default=0) + 1)
        parsed = screenplay_mod.parse_script(
            text, ep=ep, start_seg=start_seg,
            default_duration=float(body.get("default_duration") or 8.0),
        )
        result = {
            **parsed,
            "ep": ep,
            "existing_segments": len(existing),
            "replace_will_delete": len(existing) if replace else 0,
            "applied": False,
            "added": 0,
            "deleted": 0,
        }
        if apply:
            if not parsed["segments"]:
                raise ValidationError("原文未解析出可导入的段", errors=[{"code": "E_VALIDATION", "message": "请检查原文格式"}])
            if replace:
                result["deleted"] = store.delete_episode_segments(
                    conn, pid, ep, confirm=bool(body.get("confirm")), actor=actor["actor"])
            items_in = []
            for s in parsed["segments"]:
                item = dict(s)
                if s.get("dialogue"):
                    item["meta"] = {"dialogue": s["dialogue"]}
                items_in.append(item)
            items = store.add_segments(conn, pid, items_in, actor=actor["actor"])
            store._export_project(conn, st, pid)
            result.update(applied=True, added=len(items), items=items)
            if body.get("auto_prompts", True):
                reg = load_registry(st, force=False)
                seg_nos = [it["seg"] for it in items]
                compiled = prompts_mod.compile_project(
                    reg, conn, pid, ep=ep, segs=seg_nos, force=True,
                    actor=actor["actor"], auto=True)
                result["prompts_compiled"] = len(compiled)
            return _ok(result, 201)
        return _ok(result)
    finally:
        conn.close()


@router.delete("/segments/{sid}", dependencies=AUTH)
async def delete_segment(request: Request, sid: str, confirm: bool = False,
                         actor: dict = Depends(require_human_production)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        seg = _seg_by_id(conn, sid)
        out = store.delete_segment(conn, seg["project_id"], int(seg["ep_idx"]), int(seg["idx"]),
                                   confirm=bool(confirm), actor=actor["actor"])
        store._export_project(conn, st, seg["project_id"])
        return _ok(out)
    finally:
        conn.close()


@router.delete("/segments/{sid}/prompts/{pvid}", dependencies=AUTH)
async def delete_prompt_version(request: Request, sid: str, pvid: str, confirm: bool = Query(False),
                                actor: dict = Depends(require_human_production)):
    """Delete one generated prompt version; if selected, fall back to the newest remaining."""
    deletion.require_confirm(confirm, "提示词版本")
    st = _st(request)
    conn = connect(st.db_path)
    try:
        seg = _seg_by_id(conn, sid)
        pv = conn.execute(
            "SELECT * FROM prompt_versions WHERE id=? AND segment_id=?", (pvid, sid)
        ).fetchone()
        if not pv:
            raise NotFoundError("提示词版本", pvid)
        selected = seg.get("selected_prompt_version") == pv["version"]
        replacement = None
        if selected:
            replacement = conn.execute(
                "SELECT version FROM prompt_versions WHERE segment_id=? AND id<>? "
                "ORDER BY version DESC, created_at DESC LIMIT 1", (sid, pvid)
            ).fetchone()
        with transaction(conn):
            conn.execute("DELETE FROM prompt_versions WHERE id=?", (pvid,))
            if selected:
                conn.execute(
                    "UPDATE segments SET selected_prompt_version=? WHERE id=?",
                    (replacement["version"] if replacement else None, sid),
                )
                seg2 = conn.execute(
                    "SELECT selected_clip_id FROM segments WHERE id=?", (sid,)
                ).fetchone()
                if seg2 and seg2["selected_clip_id"]:
                    store.mark_segment_stale(conn, sid, ["video", "finish"], reason="prompt version deleted")
            deletion.bump_project(conn, seg["project_id"])
            store._event(conn, seg["project_id"], "prompt.deleted", actor=actor["actor"],
                         payload={"segment_id": sid, "prompt_version_id": pvid,
                                  "version": pv["version"], "selected": selected})
        return _ok({"segment_id": sid, "prompt_version_id": pvid, "version": pv["version"],
                    "deleted": True, "selected": selected,
                    "replacement_version": replacement["version"] if replacement else None})
    finally:
        conn.close()


@router.post("/projects/{pid}/screenplay/import", dependencies=AUTH)
async def import_screenplay_segments(request: Request, pid: str, body: dict = Body(default={}),
                                     actor: dict = Depends(actor_of)):
    """Create/merge segments from a screenplay segment list (UI JSON import).

    Body: ``{"segments": [{"ep": 1, "seg": 1, "title": "...", "duration_sec": 8,
    "mode": "ref2va", "motion": "dialogue", "notes": "...", "dialogue": ["..."],
    "meta": {...}, "prompt_text": "..."}]}``.

    - Extra ``meta`` keys (shot/camera/speaker/who/...) are preserved; top-level
      ``shot/camera/speaker/who/location/cast`` also land in meta.
    - ``prompt_text`` (or ``prompt``) saves a selected *manual* prompt version
      for the newly created segment.  This lets a whole episode (segments +
      hand-written prompts) be recreated from the UI import in one step.
    - Existing ``(ep, seg)`` rows are left untouched (prompts included).
    """
    st = _st(request)
    items = body.get("segments")
    if not isinstance(items, list) or not items:
        raise ValidationError("segments 必须是非空列表", errors=[{"code": "E_VALIDATION", "message": "segments 必填"}])
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        existing = {(k["ep"], k["seg"]) for k in store._all_segment_keys(conn, pid)}
        to_add = []
        prompt_by_key: dict[tuple[int, int], dict] = {}
        for i, s in enumerate(items):
            if not isinstance(s, dict):
                continue
            ep = int(s.get("ep") or 1)
            seg = int(s.get("seg") or i + 1)
            if (ep, seg) in existing:
                continue
            meta = dict(s.get("meta")) if isinstance(s.get("meta"), dict) else {}
            if s.get("dialogue"):
                meta["dialogue"] = s.get("dialogue")
            for k in ("shot", "camera", "speaker", "who", "location", "cast"):
                if s.get(k) is not None and k not in meta:
                    meta[k] = s.get(k)
            raw_prompt = s.get("prompt_text") if isinstance(s.get("prompt_text"), str) else s.get("prompt")
            if isinstance(raw_prompt, str) and raw_prompt.strip():
                prompt_by_key[(ep, seg)] = {
                    "text": raw_prompt,
                    "dialect": str(s.get("dialect") or "zh"),
                    "format": str(s.get("format") or s.get("mode") or "ref2va"),
                    "template_id": s.get("template_id"),
                }
            to_add.append({
                "ep": ep, "seg": seg, "title": s.get("title") or f"第{seg}段",
                "duration_sec": s.get("duration_sec") or 8.0,
                "mode": s.get("mode") or "ref2va",
                "motion": s.get("motion") or "dialogue",
                "style": s.get("style"), "content_rating": s.get("content_rating"),
                "notes": s.get("notes") or "",
                "meta": meta,
            })
        out = store.add_segments(conn, pid, to_add, actor=actor["actor"]) if to_add else []
        prompts_saved = 0
        for item in out:
            spec = prompt_by_key.get((int(item["ep"]), int(item["seg"])))
            if not spec:
                continue
            seg_row = store._segment_row(conn, pid, int(item["ep"]), int(item["seg"]))
            prompts_mod.save_prompt(
                conn, pid, seg_row, text=spec["text"], dialect=spec["dialect"],
                fmt=spec["format"], template_id=spec["template_id"], compiler="manual",
                actor=actor["actor"], select=True,
            )
            prompts_saved += 1
        store._export_project(conn, st, pid)
        return _ok({"added": len(out), "skipped": len(items) - len(out), "items": out,
                    "prompts_saved": prompts_saved}, 201 if out else 200)
    finally:
        conn.close()
