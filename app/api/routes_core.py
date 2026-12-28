"""M1 core API: registry, projects, plan/preview/switch, import, events."""
from __future__ import annotations

import asyncio
import copy
import json
import shutil
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from app import __version__
from app.api.deps import actor_of, assert_human_production, require_token
from app.config import get_settings
from app.core import maintenance, store
from app.core.ids import new_id, now_iso
from app.db.conn import connect, init_db
from app.errors import ConflictError, ManjuError, NotFoundError, ValidationError
from app.registry.loader import load_registry, validate_registry

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


# --------------------------------------------------------------------- helpers
def _st(request: Request):
    return request.app.state.settings


def _reg(request: Request):
    return load_registry(_st(request))


def _reg_with_user(request: Request, conn) -> Any:
    """Registry plus DB user recipes (D16)."""
    reg = _reg(request)
    try:
        rows = conn.execute("SELECT * FROM templates WHERE kind='recipe'").fetchall()
    except Exception:  # noqa: BLE001
        return reg
    if not rows:
        return reg
    reg2 = copy.copy(reg)
    reg2.recipes = dict(reg.recipes)
    for r in rows:
        try:
            defn = json.loads(r["definition_json"])
        except Exception:  # noqa: BLE001
            continue
        rid = str(defn.get("id") or r["id"])
        defn = dict(defn)
        defn.setdefault("id", rid)
        defn["builtin"] = False
        reg2.recipes[rid] = defn
    return reg2


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _asset_candidates(rel: str) -> list[Path]:
    st = get_settings()
    p = Path(rel)
    if p.is_absolute():
        return [p]
    return [st.home.parent / rel, st.home / rel, Path.cwd() / rel]


def _resolve_asset(rel: str | None) -> Path | None:
    if not rel:
        return None
    for cand in _asset_candidates(str(rel)):
        if cand.is_file():
            return cand
    return None


def _fourview_urls(request: Request, style: dict) -> list[str]:
    assets = style.get("fourview_assets") or []
    if isinstance(assets, str):
        assets = [assets]
    urls = []
    for i, a in enumerate(assets):
        if a:
            urls.append(str(request.base_url).rstrip("/") + f"/api/styles/{style['id']}/fourview/{i}")
    return urls


def _style_out(request: Request, style: dict) -> dict:
    out = dict(style)
    out["fourview_urls"] = _fourview_urls(request, style)
    out.setdefault("fourview_status", "ok" if out["fourview_urls"] else "missing")
    return out


def _recipe_out(recipe: dict) -> dict:
    out = dict(recipe)
    out.setdefault("builtin", True)
    return out


def _template_out(tpl: dict, *, builtin: bool = True) -> dict:
    out = dict(tpl)
    out["builtin"] = builtin
    return out


# --------------------------------------------------------------------- registry
@router.get("/models", dependencies=AUTH)
async def list_models(request: Request, kind: str | None = None, family: str | None = None,
                      status: str | None = None, q: str | None = None):
    reg = _reg(request)
    items = []
    for m in reg.models.values():
        if kind and str(m.get("kind") or "") != kind:
            continue
        if family and str(m.get("family") or "") != family:
            continue
        if status and str(m.get("status") or "") != status:
            continue
        if q and q.lower() not in json.dumps(m, ensure_ascii=False).lower():
            continue
        items.append(m)
    return _ok({"items": items, "total": len(items)})


@router.get("/models/{mid:path}", dependencies=AUTH)
async def get_model(request: Request, mid: str):
    reg = _reg(request)
    m = reg.model(mid)
    if not m:
        raise NotFoundError("模型", mid)
    return _ok(m)


@router.post("/models/refresh", dependencies=AUTH)
async def refresh_models(request: Request):
    st = _st(request)
    # Real disk scan + atomic rewrite of registry/models_manual.json.  The same
    # implementation backs POST /api/admin/rebuild-index.
    result = await run_in_threadpool(maintenance.rebuild_model_index, st)
    online = False
    detail = None
    try:
        async with httpx.AsyncClient(timeout=2.0, verify=False, trust_env=False) as c:
            r = await c.get(st.comfy_url + "/system_stats")
        online = r.status_code == 200
        detail = {"http_status": r.status_code}
    except Exception as exc:  # noqa: BLE001
        detail = {"error": type(exc).__name__}
    reg = _reg(request)
    return _ok({
        **result,
        "synced": True,
        "comfy_online": online,
        "detail": detail,
        "note": "已扫描磁盘模型并更新 registry/models_manual.json 的 available/last_checked",
        "counts": validate_registry(reg)["counts"],
    })


@router.get("/styles", dependencies=AUTH)
async def list_styles(request: Request):
    reg = _reg(request)
    return _ok({"items": [_style_out(request, s) for s in reg.styles.values()],
                "total": len(reg.styles)})


@router.get("/styles/{sid}", dependencies=AUTH)
async def get_style(request: Request, sid: str):
    reg = _reg(request)
    s = reg.style(sid)
    if not s:
        raise NotFoundError("画风", sid)
    return _ok(_style_out(request, s))


@router.get("/styles/{sid}/fourview/{idx}", dependencies=AUTH)
async def get_fourview(request: Request, sid: str, idx: int):
    reg = _reg(request)
    s = reg.style(sid)
    if not s:
        raise NotFoundError("画风", sid)
    assets = s.get("fourview_assets") or []
    if isinstance(assets, str):
        assets = [assets]
    if idx < 0 or idx >= len(assets):
        raise NotFoundError("画风参考图", f"{sid}#{idx}")
    path = _resolve_asset(assets[idx])
    if not path:
        raise NotFoundError("画风参考图文件", str(assets[idx]))
    return FileResponse(str(path))


@router.get("/recipes", dependencies=AUTH)
async def list_recipes(request: Request, kind: str | None = None, status: str | None = None,
                       style: str | None = None, motion: str | None = None,
                       rating: str | None = None, toolchain: str | None = None,
                       q: str | None = None):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    items = []
    for r in reg.recipes.values():
        # Only expose recipes whose execution path is implemented.  Hidden
        # entries stay resolvable by id for old projects/tests, but must not be
        # offered as new selectable combinations.
        rui = r.get("ui") if isinstance(r.get("ui"), dict) else {}
        if rui.get("hidden"):
            continue
        if kind and r.get("kind") != kind:
            continue
        if status and r.get("status") != status:
            continue
        if toolchain and r.get("toolchain") != toolchain:
            continue
        if style and style not in (r.get("style_hints") or []):
            # allow if no style_hints? no: filter strictly when requested
            continue
        if motion and motion not in (r.get("motion") or []):
            continue
        if rating and rating not in (r.get("content_rating") or []):
            continue
        if q and q.lower() not in json.dumps(r, ensure_ascii=False).lower():
            continue
        items.append(_recipe_out(r))
    return _ok({"items": items, "total": len(items)})


@router.get("/recipes/{rid}", dependencies=AUTH)
async def get_recipe(request: Request, rid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    r = reg.recipe(rid)
    if not r:
        raise NotFoundError("recipe", rid)
    return _ok(_recipe_out(r))


@router.post("/recipes", dependencies=AUTH)
async def save_recipe(request: Request, body: dict = Body(default={})):
    st = _st(request)
    definition = body.get("definition") if isinstance(body.get("definition"), dict) else body
    rid = str(definition.get("id") or body.get("id") or new_id("rcp"))
    kind = str(definition.get("kind") or body.get("kind") or "")
    if kind not in ("image", "video"):
        raise ValidationError("recipe kind 必须是 image/video", errors=[{"code": "E_VALIDATION", "message": "kind=image|video"}])
    definition = dict(definition)
    definition["id"] = rid
    definition["kind"] = kind
    definition.setdefault("name", body.get("name") or rid)
    definition["builtin"] = False
    reg = _reg(request)
    if rid in reg.recipes:
        raise ConflictError(f"recipe id 与内置冲突：{rid}", fix="换一个 id")
    conn = connect(st.db_path)
    try:
        existing = conn.execute("SELECT 1 FROM templates WHERE id=? AND kind='recipe'", (rid,)).fetchone()
        if existing:
            raise ConflictError(f"用户 recipe 已存在：{rid}", fix="换 id 或删除旧版本")
        with conn:
            conn.execute("INSERT INTO templates(id,kind,name,version,builtin,definition_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
                         (rid, "recipe", definition["name"], 1, 0, json.dumps(definition, ensure_ascii=False),
                          now_iso(), now_iso()))
    finally:
        conn.close()
    return _ok(_recipe_out(definition), 201)


@router.get("/templates", dependencies=AUTH)
async def list_templates(request: Request, kind: str | None = None):
    st = _st(request)
    reg = _reg(request)
    items: list[dict] = []
    for t in reg.templates.values():
        if kind and t.get("kind") != kind:
            continue
        items.append(_template_out(t, builtin=True))
    conn = connect(st.db_path)
    try:
        rows = conn.execute("SELECT * FROM templates WHERE kind!='recipe' ORDER BY updated_at DESC").fetchall()
        for r in rows:
            if kind and r["kind"] != kind:
                continue
            try:
                defn = json.loads(r["definition_json"])
            except Exception:  # noqa: BLE001
                defn = {}
            item = {"id": r["id"], "kind": r["kind"], "name": r["name"], "version": r["version"],
                    "builtin": False, "definition": defn}
            items.append(item)
    finally:
        conn.close()
    return _ok({"items": items, "total": len(items)})


@router.get("/templates/{tid}", dependencies=AUTH)
async def get_template(request: Request, tid: str):
    st = _st(request)
    reg = _reg(request)
    t = reg.template(tid)
    if t:
        return _ok(_template_out(t, builtin=True))
    conn = connect(st.db_path)
    try:
        r = conn.execute("SELECT * FROM templates WHERE id=?", (tid,)).fetchone()
    finally:
        conn.close()
    if not r:
        raise NotFoundError("模板", tid)
    return _ok({"id": r["id"], "kind": r["kind"], "name": r["name"], "version": r["version"],
                "builtin": False, "definition": json.loads(r["definition_json"])})


@router.post("/templates", dependencies=AUTH)
async def save_template(request: Request, body: dict = Body(default={})):
    st = _st(request)
    kind = str(body.get("kind") or "")
    name = str(body.get("name") or "").strip()
    definition = body.get("definition") if isinstance(body.get("definition"), dict) else body.get("definition")
    if not kind or not name or not isinstance(definition, dict):
        raise ValidationError("模板需要 kind/name/definition", errors=[{"code": "E_VALIDATION", "message": "kind/name/definition 必填"}])
    tid = str(body.get("id") or new_id("t"))
    reg = _reg(request)
    if reg.template(tid):
        raise ConflictError(f"模板 id 与内置冲突：{tid}", fix="换 id")
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute("INSERT INTO templates(id,kind,name,version,builtin,definition_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
                         (tid, kind, name, 1, 0, json.dumps(definition, ensure_ascii=False), now_iso(), now_iso()))
    finally:
        conn.close()
    return _ok({"id": tid, "kind": kind, "name": name, "version": 1, "builtin": False, "definition": definition}, 201)


@router.post("/templates/import", dependencies=AUTH)
async def import_template(request: Request, body: dict = Body(default={})):
    """Import a template JSON.  Returns a preview/validation envelope; does not
    apply anything to projects."""
    st = _st(request)
    reg = _reg(request)
    raw = body.get("template") if isinstance(body.get("template"), dict) else body
    kind = str(raw.get("kind") or "")
    name = str(raw.get("name") or "")
    definition = raw.get("definition") if isinstance(raw.get("definition"), dict) else raw
    warnings: list[str] = []
    errors: list[str] = []
    if not kind or not name:
        errors.append("模板缺少 kind/name")
    if not isinstance(definition, dict):
        errors.append("模板缺少 definition")
    if kind == "project":
        for key in ("image_recipe", "video_recipe"):
            rid = definition.get(key) or (definition.get("defaults") or {}).get(key)
            if rid and not reg.recipe(rid):
                warnings.append(f"缺 recipe：{rid}")
        sid = definition.get("style") or (definition.get("defaults") or {}).get("style")
        if sid and not reg.style(sid):
            warnings.append(f"缺 style：{sid}")
    if errors:
        raise ValidationError("模板导入校验失败", errors=[{"code": "E_VALIDATION", "message": e} for e in errors], warns=[{"code": "C16", "message": w} for w in warnings])
    tid = str(raw.get("id") or new_id("t"))
    if reg.template(tid):
        tid = new_id("t")
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute("INSERT INTO templates(id,kind,name,version,builtin,definition_json,created_at,updated_at,installed_from) VALUES (?,?,?,?,?,?,?,?,?)",
                         (tid, kind, name, 1, 0, json.dumps(definition, ensure_ascii=False), now_iso(), now_iso(), "import"))
    finally:
        conn.close()
    return _ok({"id": tid, "kind": kind, "name": name, "imported": True, "warnings": warnings})


@router.get("/templates/{tid}/export", dependencies=AUTH)
async def export_template(request: Request, tid: str):
    st = _st(request)
    reg = _reg(request)
    t = reg.template(tid)
    if t:
        return _ok({"schema_version": 1, "kind": t.get("kind"), "name": t.get("name"),
                    "definition": t.get("definition") or t,
                    "dependencies": {"models": [], "loras": [], "nodes": []},
                    "provenance": {"source": "builtin", "license": "see registry"}})
    conn = connect(st.db_path)
    try:
        r = conn.execute("SELECT * FROM templates WHERE id=?", (tid,)).fetchone()
    finally:
        conn.close()
    if not r:
        raise NotFoundError("模板", tid)
    return _ok({"schema_version": 1, "kind": r["kind"], "name": r["name"],
                "definition": json.loads(r["definition_json"]),
                "dependencies": {"models": [], "loras": [], "nodes": []},
                "provenance": {"source": "user", "license": "user-provided"}})


# --------------------------------------------------------------------- projects
@router.get("/projects", dependencies=AUTH)
async def list_projects(request: Request):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        items = store.list_projects(conn)
    finally:
        conn.close()
    return _ok({"items": items, "total": len(items)})


@router.post("/projects", dependencies=AUTH)
async def create_project(request: Request, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    res = store.create_project(reg, body, st, actor=actor["actor"], agent_task=actor.get("agent_task"))
    return _ok(res, 201)


@router.get("/projects/{pid}", dependencies=AUTH)
async def get_project(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
        p = store.get_project(conn, pid)
        eps = store.list_episodes(conn, pid)
        keys = store._all_segment_keys(conn, pid)
        return _ok({"project": p, "episodes": eps, "segment_count": len(keys),
                    "summary": {"segments": keys}, "registry_fingerprint": reg.fingerprint})
    finally:
        conn.close()


@router.patch("/projects/{pid}", dependencies=AUTH)
async def patch_project(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with conn:
            p = store.update_project(conn, pid, body, actor=actor["actor"])
        store._export_project(conn, st, pid)
    finally:
        conn.close()
    return _ok({"project": p})


@router.post("/projects/{pid}/archive", dependencies=AUTH)
async def archive_project(request: Request, pid: str, actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with conn:
            p = store.update_project(conn, pid, {"status": "archived"}, actor=actor["actor"])
        store._export_project(conn, st, pid)
    finally:
        conn.close()
    return _ok({"project": p})


@router.get("/projects/{pid}/episodes", dependencies=AUTH)
async def list_episodes(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        return _ok({"items": store.list_episodes(conn, pid)})
    finally:
        conn.close()


@router.post("/projects/{pid}/episodes", dependencies=AUTH)
async def create_episode(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with conn:
            ep = store.add_episode(conn, pid, title=str(body.get("title") or ""),
                                   summary=str(body.get("summary") or ""), actor=actor["actor"])
    finally:
        conn.close()
    return _ok(ep, 201)


@router.patch("/episodes/{eid}", dependencies=AUTH)
async def patch_episode(request: Request, eid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with conn:
            ep = store.update_episode(conn, eid, body, actor=actor["actor"])
    finally:
        conn.close()
    return _ok({"episode": ep, "ep": ep.get("idx")})


@router.get("/projects/{pid}/segments", dependencies=AUTH)
async def list_segments(request: Request, pid: str, ep: int | None = None, view: bool = True):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
        segs = store.list_segments(conn, pid, ep)
        if not view:
            return _ok({"items": segs, "total": len(segs)})
        items = [store.segment_view(reg, conn, pid, s, settings=st) for s in segs]
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.post("/projects/{pid}/segments", dependencies=AUTH)
async def add_segments(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    items = body.get("items") if isinstance(body.get("items"), list) else [body]
    conn = connect(st.db_path)
    try:
        with conn:
            out = store.add_segments(conn, pid, items, actor=actor["actor"])
        store._export_project(conn, st, pid)
    finally:
        conn.close()
    return _ok({"items": out}, 201)


@router.patch("/segments/{sid}", dependencies=AUTH)
async def patch_segment(request: Request, sid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        seg = store.find_segment_by_id(conn, sid)
        # Human review/approval is a platform-only action; the agent may still
        # edit descriptive fields (title/notes) but must not approve segments.
        if "approved" in body or "status" in body:
            assert_human_production(actor, request=request)
        with conn:
            out = store.update_segment(conn, seg["project_id"], seg["ep"], seg["idx"], body, actor=actor["actor"])
        store._export_project(conn, st, seg["project_id"])
    finally:
        conn.close()
    return _ok(out)


# --------------------------------------------------------------------- plan / switch
@router.get("/projects/{pid}/plan", dependencies=AUTH)
async def get_plan(request: Request, pid: str, ep: int | None = None, seg: int | None = None,
                   branch: str | None = None):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
        if ep is not None and seg is not None:
            plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
        else:
            plan = store.resolve_project_plan(reg, conn, pid)
        return _ok({"plan": plan, "revision": store.get_project(conn, pid)["revision"]})
    finally:
        conn.close()


@router.get("/projects/{pid}/plan/summary", dependencies=AUTH)
async def get_plan_summary(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    return _ok(store.plan_summary(reg, st, pid))


@router.post("/projects/{pid}/plan/preview", dependencies=AUTH)
async def preview_plan(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    scope = body.get("scope") or {"kind": "project"}
    patch = body.get("patch") or {}
    res = store.preview_switch(reg, st, pid, scope, patch,
                               base_revision=body.get("base_revision"),
                               expected_plan_hash=body.get("expected_plan_hash"),
                               apply_to=body.get("apply_to") or "existing")
    return _ok(res)


@router.post("/projects/{pid}/switch", dependencies=AUTH)
async def switch_project(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    if str(body.get("apply") or "plan") == "rerun":
        assert_human_production(actor, request=request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    scope = body.get("scope") or {"kind": "project"}
    patch = body.get("patch") or {}
    res = store.apply_switch(
        reg, st, pid, scope, patch,
        apply=str(body.get("apply") or "plan"),
        apply_to=str(body.get("apply_to") or "existing"),
        confirm=bool(body.get("confirm")),
        ack_warnings=body.get("ack_warnings"),
        base_revision=body.get("base_revision"),
        expected_plan_hash=body.get("expected_plan_hash"),
        adult_consent=body.get("adult_consent"),
        actor=actor["actor"], agent_task=actor.get("agent_task"),
    )
    return _ok(res)


@router.post("/projects/{pid}/validate", dependencies=AUTH)
async def validate_project(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        reg = _reg_with_user(request, conn)
    finally:
        conn.close()
    return _ok(store.validate_project(reg, st, pid))


# --------------------------------------------------------------------- import / events / manifest
@router.post("/import/preview", dependencies=AUTH)
async def import_preview(request: Request, body: dict = Body(default={})):
    st = _st(request)
    reg = _reg(request)
    src = body.get("source") or body.get("path") or body.get("dir")
    if not src:
        raise ValidationError("需要 source（旧项目目录）", errors=[{"code": "E_VALIDATION", "message": "source 必填"}])
    return _ok(store.import_preview(reg, st, src))


@router.post("/import/apply", dependencies=AUTH)
async def import_apply(request: Request, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    reg = _reg(request)
    src = body.get("source") or body.get("path") or body.get("dir")
    if not src:
        raise ValidationError("需要 source（旧项目目录）", errors=[{"code": "E_VALIDATION", "message": "source 必填"}])
    report = store.import_legacy_project(
        reg, st, src, project_id=body.get("project_id"), title=body.get("title"),
        actor=actor["actor"], confirm_adult=bool(body.get("confirm_adult")),
    )
    return _ok(report, 201)


@router.post("/projects/{pid}/import/preview", dependencies=AUTH)
async def import_preview_alias(request: Request, pid: str, body: dict = Body(default={})):
    st = _st(request)
    reg = _reg(request)
    src = body.get("source") or body.get("path") or body.get("dir")
    if not src:
        raise ValidationError("需要 source（旧项目目录）", errors=[{"code": "E_VALIDATION", "message": "source 必填"}])
    return _ok(store.import_preview(reg, st, src))


@router.post("/projects/{pid}/import/apply", dependencies=AUTH)
async def import_apply_alias(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    reg = _reg(request)
    src = body.get("source") or body.get("path") or body.get("dir")
    if not src:
        raise ValidationError("需要 source（旧项目目录）", errors=[{"code": "E_VALIDATION", "message": "source 必填"}])
    report = store.import_legacy_project(
        reg, st, src, project_id=body.get("project_id") or pid, title=body.get("title"),
        actor=actor["actor"], confirm_adult=bool(body.get("confirm_adult")),
    )
    return _ok(report, 201)


@router.get("/projects/{pid}/events", dependencies=AUTH)
async def get_events(request: Request, pid: str, after_id: int = 0, limit: int = 200):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        items = store.list_events(conn, pid, after_id=after_id, limit=limit)
    finally:
        conn.close()
    return _ok({"items": items, "total": len(items)})


@router.get("/projects/{pid}/manifest", dependencies=AUTH)
async def get_manifest(request: Request, pid: str):
    st = _st(request)
    return _ok(store.build_manifest(st, pid))


@router.get("/events", dependencies=AUTH)
async def sse_events(request: Request, project: str | None = None, after_id: int = 0):
    """Server-Sent Events: poll DB events, emit new ones + heartbeat."""
    st = _st(request)

    async def gen():
        last = int(after_id or 0)
        yield "retry: 2000\n\n"
        hb = time.monotonic()
        while True:
            if await request.is_disconnected():
                break
            try:
                conn = connect(st.db_path)
                try:
                    rows = store.list_events(conn, project, after_id=last, limit=100)
                finally:
                    conn.close()
            except Exception:  # noqa: BLE001
                rows = []
            for ev in rows:
                last = int(ev["id"])
                payload = json.dumps({"id": ev["id"], "type": ev["type"], "ts": ev["ts"],
                                      "project_id": ev["project_id"], "actor": ev["actor"],
                                      "payload": ev["payload"]}, ensure_ascii=False)
                yield f"id: {ev['id']}\nevent: {ev['type']}\ndata: {payload}\n\n"
            if time.monotonic() - hb > 15:
                hb = time.monotonic()
                yield ": ping\n\n"
            await asyncio.sleep(1.0)

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# --------------------------------------------------------------------- doctor
@router.get("/doctor", dependencies=AUTH)
async def doctor(request: Request):
    st = _st(request)
    checks: list[dict] = []
    reg = _reg(request)
    vr = validate_registry(reg)
    checks.append({"name": "registry", "ok": vr["ok"], "detail": vr["counts"],
                   "errors": vr["errors"], "warns": vr["warns"][:20]})
    # comfy
    comfy = {"online": False, "url": st.comfy_url}
    try:
        async with httpx.AsyncClient(timeout=1.0, verify=False, trust_env=False) as c:
            r = await c.get(st.comfy_url + "/system_stats")
        comfy["online"] = r.status_code == 200
    except Exception as exc:  # noqa: BLE001
        comfy["detail"] = type(exc).__name__
    checks.append({"name": "comfyui", "ok": comfy["online"], "detail": comfy})
    # tela (optional external toolchain; not configured is not an error)
    tela_exe = str(st.tela_exe or "").strip()
    tela = {"configured": bool(tela_exe),
            "exe_exists": Path(tela_exe).is_file() if tela_exe else False,
            "url": st.tela_url}
    try:
        async with httpx.AsyncClient(timeout=1.0, verify=False, trust_env=False) as c:
            r = await c.get(st.tela_url + "/health")
        tela["online"] = r.status_code == 200
    except Exception:  # noqa: BLE001
        tela["online"] = False
    checks.append({"name": "tela", "ok": (not tela_exe) or tela["exe_exists"], "detail": tela})
    # ffmpeg / disk
    checks.append({"name": "ffmpeg", "ok": bool(shutil.which(st.ffmpeg)), "detail": shutil.which(st.ffmpeg)})
    try:
        usage = shutil.disk_usage(str(st.home))
        free_gb = round(usage.free / 1024 ** 3, 1)
        checks.append({"name": "disk", "ok": free_gb >= 50, "detail": {"free_gb": free_gb}})
    except Exception as exc:  # noqa: BLE001
        checks.append({"name": "disk", "ok": False, "detail": type(exc).__name__})
    checks.append({"name": "db", "ok": Path(st.db_path).is_file(), "detail": str(st.db_path)})
    return _ok({"ok": all(c["ok"] for c in checks if c["name"] != "comfyui"),
                "checks": checks, "version": __version__})
