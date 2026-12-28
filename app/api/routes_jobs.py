"""M2 API: assets, keyframes, video generation, jobs/runs/queue, media, gates."""
from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import FileResponse, JSONResponse

from app.api.deps import actor_of, require_human_production, require_token
from app.core import continuity, deletion, jobs as jobs_mod
from app.core import keyframe_cards as kcards
from app.core import prompts as prompts_mod
from app.core import stages, store
from app.core.ids import new_id, now_iso, shot_code
from app.db.conn import connect, transaction
from app.errors import ConflictError, ManjuError, NotFoundError, ValidationError
from app.registry.loader import load_registry

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]
MEDIA_AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _reg(request: Request):
    return load_registry(_st(request))


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _worker(request: Request):
    return getattr(request.app.state, "worker", None)


def _queue_paused(conn) -> bool:
    row = conn.execute("SELECT value_json FROM settings WHERE key='queue.paused'").fetchone()
    if not row:
        return False
    try:
        return bool(json.loads(row["value_json"]))
    except Exception:  # noqa: BLE001
        return False


# --------------------------------------------------------------------- assets
@router.get("/projects/{pid}/assets", dependencies=AUTH)
async def list_assets(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        rows = conn.execute(
            "SELECT * FROM assets WHERE project_id=? ORDER BY CASE kind WHEN 'char' THEN 0 WHEN 'env' THEN 1 ELSE 2 END, name",
            (pid,),
        ).fetchall()
        items = []
        for r in rows:
            d = dict(r)
            d["meta"] = store._json(d.pop("meta_json", "{}"), {})
            versions = []
            for v in conn.execute("SELECT * FROM asset_versions WHERE asset_id=? ORDER BY version DESC", (d["id"],)).fetchall():
                vd = dict(v)
                vd["params"] = store._json(vd.pop("params_json", "{}"), {})
                versions.append(vd)
            d["versions"] = versions
            d["selected_version"] = next((v for v in versions if v["id"] == d.get("selected_version_id")), None)
            items.append(d)
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.post("/projects/{pid}/assets", dependencies=AUTH)
async def create_asset(request: Request, pid: str, body: dict = Body(default={}), actor: dict = Depends(actor_of)):
    st = _st(request)
    kind = str(body.get("kind") or "char").strip()
    name = str(body.get("name") or "").strip()
    if not name:
        raise ValidationError("资产 name 不能为空", errors=[{"code": "E_VALIDATION", "message": "name 必填"}])
    if kind not in ("char", "env", "prop", "refmod"):
        raise ValidationError("资产 kind 只能是 char/env/prop/refmod", errors=[{"code": "E_VALIDATION", "message": "kind 非法"}])
    role = str(body.get("role") or {"char": "portrait", "env": "landscape", "prop": "portrait"}.get(kind, ""))
    meta = body.get("meta") if isinstance(body.get("meta"), dict) else {}
    if body.get("visual"):
        meta = {**meta, "visual": str(body["visual"])}
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        existing = conn.execute("SELECT id FROM assets WHERE project_id=? AND kind=? AND name=?", (pid, kind, name)).fetchone()
        if existing:
            raise ConflictError(f"资产已存在：{kind}/{name}")
        aid = new_id("a")
        now = now_iso()
        with transaction(conn):
            conn.execute(
                "INSERT INTO assets(id,project_id,kind,name,role,locked,meta_json,selected_version_id,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (aid, pid, kind, name, role, 0, store._dump(meta), None, now, now),
            )
            store._event(conn, pid, "asset.created", actor=actor["actor"],
                         payload={"asset_id": aid, "kind": kind, "name": name, "role": role})
        return _ok({"id": aid, "project_id": pid, "kind": kind, "name": name, "role": role,
                    "meta": meta, "selected_version_id": None, "versions": []}, 201)
    finally:
        conn.close()


@router.patch("/assets/{aid}", dependencies=AUTH)
async def patch_asset(request: Request, aid: str, body: dict = Body(default={}),
                     actor: dict = Depends(actor_of)):
    """Edit asset descriptive fields/prompt without regenerating by itself."""
    st = _st(request)
    conn = connect(st.db_path)
    try:
        asset = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
        if not asset:
            raise NotFoundError("资产", aid)
        asset = dict(asset)
        pid = asset["project_id"]
        store.get_project(conn, pid)
        name = str((body.get("name") if "name" in body else (asset["name"] or "")) or "").strip()
        if not name:
            raise ValidationError("资产 name 不能为空", errors=[{"code": "E_VALIDATION", "message": "name 必填"}])
        role = str((body.get("role") if "role" in body else (asset["role"] or "")) or "").strip()
        meta = store._json(asset.get("meta_json", "{}"), {})
        if "visual" in body:
            meta["visual"] = str(body.get("visual") or "").strip()
        if name != asset["name"]:
            dup = conn.execute(
                "SELECT id FROM assets WHERE project_id=? AND kind=? AND name=? AND id<>?",
                (pid, asset["kind"], name, aid),
            ).fetchone()
            if dup:
                raise ConflictError(f"资产已存在：{asset['kind']}/{name}")
        changed = name != asset["name"] or role != (asset["role"] or "") or meta != store._json(asset.get("meta_json", "{}"), {})
        if not changed:
            return _ok({"asset_id": aid, "name": name, "role": role, "meta": meta, "updated": False})
        with transaction(conn):
            conn.execute(
                "UPDATE assets SET name=?, role=?, meta_json=?, updated_at=? WHERE id=?",
                (name, role, store._dump(meta), now_iso(), aid),
            )
            conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
            store._event(conn, pid, "asset.updated", actor=actor["actor"],
                         payload={"asset_id": aid, "name": name, "role": role, "prompt_edited": "visual" in body})
        return _ok({"asset_id": aid, "name": name, "role": role, "meta": meta, "updated": True})
    finally:
        conn.close()


@router.post("/projects/{pid}/assets/generate", dependencies=AUTH)
async def generate_assets(request: Request, pid: str, body: dict = Body(default={}),
                          actor: dict = Depends(require_human_production)):
    st = _st(request)
    reg = _reg(request)
    specs, plan = stages.plan_asset_jobs(reg, st, pid, body)
    res = jobs_mod.enqueue_run(reg, st, pid, kind="assets", specs=specs,
                               scope={"kind": "assets", "targets": [s["target_id"] for s in specs]},
                               plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                               agent_task=actor.get("agent_task"),
                               base_revision=body.get("base_revision"), force=bool(body.get("force")))
    return _ok(res, 201)


@router.post("/assets/{aid}/select", dependencies=AUTH)
async def select_asset_version(request: Request, aid: str, body: dict = Body(default={}),
                               actor: dict = Depends(require_human_production)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        asset = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
        if not asset:
            raise NotFoundError("资产", aid)
        vid = str(body.get("version_id") or "")
        if not vid:
            raise ValidationError("version_id 必填", errors=[{"code": "E_VALIDATION", "message": "version_id 必填"}])
        ver = conn.execute("SELECT * FROM asset_versions WHERE id=? AND asset_id=?", (vid, aid)).fetchone()
        if not ver:
            raise NotFoundError("资产版本", vid)
        pid = asset["project_id"]
        with transaction(conn):
            conn.execute("UPDATE asset_versions SET status='candidate' WHERE asset_id=?", (aid,))
            conn.execute("UPDATE asset_versions SET status='selected' WHERE id=?", (vid,))
            conn.execute("UPDATE assets SET selected_version_id=?, updated_at=? WHERE id=?", (vid, now_iso(), aid))
            # Changing the selected asset invalidates keyframes/videos built from it.
            affected = 0
            for seg in conn.execute(
                "SELECT id, selected_keyframe_id, selected_clip_id FROM segments WHERE project_id=?", (pid,)
            ).fetchall():
                stages = []
                if seg["selected_keyframe_id"]:
                    stages.append("keyframes")
                if seg["selected_clip_id"]:
                    stages += ["video", "finish"]
                if stages:
                    store.mark_segment_stale(conn, seg["id"], stages, reason="asset selected version changed")
                    affected += 1
            if affected:
                conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
            store._event(conn, pid, "asset.selected", actor=actor["actor"],
                         payload={"asset_id": aid, "version_id": vid, "stale_segments": affected})
        return _ok({"asset_id": aid, "selected_version_id": vid, "stale_segments": affected})
    finally:
        conn.close()


# --------------------------------------------------------------------- keyframes
def _keyframe_links(conn, kid: str) -> list[dict]:
    rows = conn.execute(
        "SELECT s.id AS segment_id, s.idx AS seg, e.idx AS ep, s.code, s.title FROM keyframe_links kl "
        "JOIN segments s ON s.id=kl.segment_id JOIN episodes e ON e.id=s.episode_id WHERE kl.keyframe_id=? "
        "ORDER BY e.idx, s.idx, kl.ord",
        (kid,),
    ).fetchall()
    return [dict(x) for x in rows]


def _keyframe_payload(conn, row) -> dict:
    d = dict(row)
    d["params"] = store._json(d.pop("params_json", "{}"), {})
    d["source_refs"] = store._json(d.pop("source_refs_json", "[]"), [])
    d["links"] = _keyframe_links(conn, d["id"])
    return d


@router.get("/projects/{pid}/keyframes", dependencies=AUTH)
async def list_keyframes(request: Request, pid: str,
                         q: str | None = Query(default=None),
                         segment_id: str | None = Query(default=None),
                         card_id: str | None = Query(default=None),
                         status: str | None = Query(default=None)):
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        store.get_project(conn, pid)
        # Lazy migration: one material card per segment, old orphan images archived.
        kcards.ensure_cards(conn, st, pid)
        rows = conn.execute("SELECT * FROM keyframes WHERE project_id=? ORDER BY created_at DESC", (pid,)).fetchall()
        items = [_keyframe_payload(conn, r) for r in rows]
        if segment_id:
            items = [k for k in items if any(l.get("segment_id") == segment_id for l in k.get("links") or [])]
        if card_id:
            items = [k for k in items if k.get("card_id") == card_id]
        if status:
            items = [k for k in items if str(k.get("status") or "") == status]
        needle = (q or "").strip().lower()
        if needle:
            def _hit(k: dict) -> bool:
                hay = " ".join([
                    str(k.get("id") or ""),
                    str(k.get("prompt_text") or ""),
                    str(k.get("engine") or ""),
                    str((k.get("params") or {}).get("note") or ""),
                    str((k.get("params") or {}).get("title") or ""),
                    *[f"{l.get('code') or ''} {l.get('title') or ''}" for l in (k.get("links") or [])],
                ]).lower()
                return needle in hay
            items = [k for k in items if _hit(k)]
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


# ------------------------------------------------------------------ keyframe cards
@router.get("/projects/{pid}/keyframe-cards", dependencies=AUTH)
async def list_keyframe_cards(request: Request, pid: str,
                              q: str | None = Query(default=None),
                              segment_id: str | None = Query(default=None),
                              has_image: str | None = Query(default=None),
                              status: str | None = Query(default=None)):
    """List keyframe material cards (one card = one editable material slot).

    Each card carries at most one generated image (``image``); the visible list
    count is the card count, independent of image generations.
    """
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        store.get_project(conn, pid)
        kcards.ensure_cards(conn, st, pid)
        rows = conn.execute(
            "SELECT * FROM keyframe_cards WHERE project_id=? ORDER BY idx, created_at, id", (pid,)
        ).fetchall()
        items = [kcards.card_payload(conn, r) for r in rows]
        if segment_id:
            items = [c for c in items if c.get("segment_id") == segment_id]
        if has_image is not None and str(has_image).strip() != "":
            want = str(has_image).strip().lower() in ("1", "true", "yes", "with", "has")
            items = [c for c in items if (c.get("image") is not None) == want]
        if status:
            s = str(status).strip().lower()
            if s in ("image", "has_image", "done", "ready"):
                items = [c for c in items if c.get("image") is not None]
            elif s in ("empty", "no_image", "todo", "missing"):
                items = [c for c in items if c.get("image") is None]
            else:
                items = [c for c in items if str(c.get("image", {}).get("status") if c.get("image") else "") == s]
        needle = (q or "").strip().lower()
        if needle:
            def _hit(c: dict) -> bool:
                img = c.get("image") or {}
                hay = " ".join([
                    str(c.get("id") or ""),
                    str(c.get("title") or ""),
                    str(c.get("prompt_text") or ""),
                    str(c.get("note") or ""),
                    str((c.get("segment") or {}).get("code") or ""),
                    str((c.get("segment") or {}).get("title") or ""),
                    str(img.get("prompt_text") or ""),
                    str(img.get("engine") or ""),
                ]).lower()
                return needle in hay
            items = [c for c in items if _hit(c)]
        all_cards = [kcards.card_payload(conn, r) for r in rows]
        with_image = sum(1 for c in all_cards if c.get("image") is not None)
        return _ok({
            "items": items, "total": len(items),
            "counts": {"cards": len(all_cards), "with_image": with_image,
                       "without_image": len(all_cards) - with_image, "images": with_image},
        })
    finally:
        conn.close()


@router.post("/projects/{pid}/keyframe-cards", dependencies=AUTH)
async def create_keyframe_card(request: Request, pid: str, body: dict = Body(default={}),
                               actor: dict = Depends(require_human_production)):
    """Add a material card (empty until an image is generated or added)."""
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        kcards.ensure_cards(conn, st, pid)
        card = kcards.create_card(conn, st, pid, body)
        return _ok(card, 201)
    finally:
        conn.close()


@router.post("/projects/{pid}/keyframe-cards/generate", dependencies=AUTH)
async def generate_keyframe_cards(request: Request, pid: str, body: dict = Body(default={}),
                                  actor: dict = Depends(require_human_production)):
    """Generate (or replace) the single image of each selected card."""
    st = _st(request)
    reg = _reg(request)
    card_ids = [str(x) for x in (body.get("card_ids") or body.get("ids") or []) if str(x).strip()]
    if not card_ids:
        raise ValidationError("缺少要生成的卡片：card_ids", errors=[{"code": "E_VALIDATION", "message": "card_ids 不能为空"}])
    plan_body = {**body, "card_ids": card_ids}
    specs, plan = stages.plan_keyframe_jobs(reg, st, pid, plan_body)
    res = jobs_mod.enqueue_run(reg, st, pid, kind="keyframes", specs=specs,
                               scope={"kind": "keyframes", "card_ids": card_ids},
                               plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                               agent_task=actor.get("agent_task"),
                               base_revision=body.get("base_revision"), force=bool(body.get("force")))
    return _ok(res, 201)


@router.post("/projects/{pid}/keyframe-cards/batch", dependencies=AUTH)
async def batch_keyframe_cards(request: Request, pid: str, body: dict = Body(default={}),
                               actor: dict = Depends(require_human_production)):
    """One-click batch operations on keyframe cards (materials).

    Actions: create / delete / delete_images / select / update / move / generate.
    """
    st = _st(request)
    reg = _reg(request)
    action = str(body.get("action") or "").strip().lower()
    if action == "create":
        raw_items = body.get("items") if isinstance(body.get("items"), list) else []
        items: list[dict] = []
        for raw in raw_items:
            if isinstance(raw, dict):
                items.append({
                    "segment_id": raw.get("segment_id"),
                    "title": raw.get("title"),
                    "prompt_text": raw.get("prompt_text"),
                    "note": raw.get("note"),
                    "refs": raw.get("refs"),
                })
        seg_ids = [str(x) for x in (body.get("segment_ids") or []) if str(x).strip()]
        if not items and seg_ids:
            items = [{
                "segment_id": sid,
                "title": body.get("title"),
                "prompt_text": body.get("prompt_text"),
                "note": body.get("note"),
            } for sid in seg_ids]
        if not items:
            raise ValidationError("缺少要新建的卡片：items / segment_ids", errors=[
                {"code": "E_VALIDATION", "message": "items 或 segment_ids 至少提供一个"}])
        conn = connect(st.db_path, write=True)
        try:
            store.get_project(conn, pid)
            kcards.ensure_cards(conn, st, pid)
            results: list[dict] = []
            errors: list[dict] = []
            for idx, item in enumerate(items):
                try:
                    results.append(kcards.create_card(conn, st, pid, item))
                except Exception as exc:  # noqa: BLE001
                    errors.append({"index": idx, "segment_id": item.get("segment_id"), "error": str(exc)})
            return _ok({"action": action, "total": len(items), "ok": len(results),
                        "failed": len(errors), "errors": errors, "results": results}, 201)
        finally:
            conn.close()
    card_ids = [str(x) for x in (body.get("card_ids") or body.get("ids") or []) if str(x).strip()]
    if not card_ids:
        raise ValidationError("缺少 card_ids", errors=[{"code": "E_VALIDATION", "message": "card_ids 不能为空"}])
    if action == "generate":
        specs, plan = stages.plan_keyframe_jobs(reg, st, pid, {**body, "card_ids": card_ids})
        res = jobs_mod.enqueue_run(reg, st, pid, kind="keyframes", specs=specs,
                                   scope={"kind": "keyframes", "card_ids": card_ids},
                                   plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                                   agent_task=actor.get("agent_task"),
                                   base_revision=body.get("base_revision"), force=bool(body.get("force")))
        return _ok({"action": action, "enqueued": True, **res}, 201)
    if action in ("delete", "delete_images") and not bool(body.get("confirm")):
        deletion.require_confirm(False, "关键帧卡片")
    conn = connect(st.db_path, write=True)
    try:
        store.get_project(conn, pid)
        kcards.ensure_cards(conn, st, pid)
        rows = {r["id"]: dict(r) for r in conn.execute(
            f"SELECT * FROM keyframe_cards WHERE project_id=? AND id IN ({','.join('?' for _ in card_ids)})",
            (pid, *card_ids),
        ).fetchall()}
        ok = 0
        errors: list[dict] = []
        results: list[dict] = []
        for cid in card_ids:
            card = rows.get(cid)
            if not card:
                errors.append({"card_id": cid, "error": "卡片不存在"})
                continue
            try:
                if action == "delete":
                    results.append(kcards.delete_card(conn, st, pid, cid, actor=actor["actor"]))
                elif action == "delete_images":
                    image = conn.execute("SELECT id FROM keyframes WHERE card_id=?", (cid,)).fetchone()
                    if image is None:
                        errors.append({"card_id": cid, "error": "该卡片没有图片"})
                        continue
                    results.append(kcards.delete_image(conn, st, pid, image["id"], actor=actor["actor"]))
                elif action == "select":
                    image = conn.execute("SELECT id FROM keyframes WHERE card_id=?", (cid,)).fetchone()
                    if image is None:
                        errors.append({"card_id": cid, "error": "该卡片没有图片，无法设为当前"})
                        continue
                    results.append(kcards.select_image(conn, st, pid, image["id"], card.get("segment_id"), actor=actor["actor"]))
                elif action == "update":
                    fields = body.get("fields") if isinstance(body.get("fields"), dict) else {}
                    patch = {k: v for k, v in fields.items() if k in ("title", "prompt_text", "note", "refs", "params", "idx", "segment_id", "select")}
                    if "select" not in patch:
                        patch["select"] = False
                    results.append(kcards.update_card(conn, st, pid, cid, patch, actor=actor["actor"]))
                elif action == "move":
                    patch = {"segment_id": body.get("segment_id"), "select": bool(body.get("select", False))}
                    results.append(kcards.update_card(conn, st, pid, cid, patch, actor=actor["actor"]))
                else:
                    raise ValidationError(f"不支持的卡片批量操作：{action}",
                                          errors=[{"code": "E_VALIDATION", "message": "action 不支持"}])
                ok += 1
            except Exception as exc:  # noqa: BLE001
                errors.append({"card_id": cid, "error": str(exc)})
        return _ok({"action": action, "total": len(card_ids), "ok": ok,
                    "failed": len(errors), "errors": errors, "results": results})
    finally:
        conn.close()


@router.post("/projects/{pid}/keyframes/batch", dependencies=AUTH)
async def batch_keyframes(request: Request, pid: str, body: dict = Body(default={}),
                          actor: dict = Depends(require_human_production)):
    """Batch operations on generated images (delete / select / generate)."""
    st = _st(request)
    reg = _reg(request)
    action = str(body.get("action") or "").strip().lower()
    image_ids = [str(x) for x in (body.get("image_ids") or body.get("keyframe_ids") or body.get("ids") or []) if str(x).strip()]
    if not image_ids:
        raise ValidationError("缺少 image_ids", errors=[{"code": "E_VALIDATION", "message": "image_ids 不能为空"}])
    if action == "generate":
        conn = connect(st.db_path)
        try:
            rows = conn.execute(
                f"SELECT id, card_id FROM keyframes WHERE project_id=? AND id IN ({','.join('?' for _ in image_ids)})",
                (pid, *image_ids),
            ).fetchall()
        finally:
            conn.close()
        card_ids = [r["card_id"] for r in rows if r["card_id"]]
        if not card_ids:
            raise ValidationError("选中的图片没有关联卡片，无法生成", errors=[{"code": "E_VALIDATION", "message": "缺少 card_id"}])
        specs, plan = stages.plan_keyframe_jobs(reg, st, pid, {**body, "card_ids": card_ids})
        res = jobs_mod.enqueue_run(reg, st, pid, kind="keyframes", specs=specs,
                                   scope={"kind": "keyframes", "card_ids": card_ids},
                                   plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                                   agent_task=actor.get("agent_task"),
                                   base_revision=body.get("base_revision"), force=bool(body.get("force")))
        return _ok({"action": action, "enqueued": True, **res}, 201)
    if action in ("delete", "delete_images") and not bool(body.get("confirm")):
        deletion.require_confirm(False, "关键帧图片")
    conn = connect(st.db_path, write=True)
    try:
        store.get_project(conn, pid)
        kcards.ensure_cards(conn, st, pid)
        rows = {r["id"]: dict(r) for r in conn.execute(
            f"SELECT * FROM keyframes WHERE project_id=? AND id IN ({','.join('?' for _ in image_ids)})",
            (pid, *image_ids),
        ).fetchall()}
        ok = 0
        errors: list[dict] = []
        results: list[dict] = []
        for kid in image_ids:
            if kid not in rows:
                errors.append({"image_id": kid, "error": "图片不存在"})
                continue
            try:
                if action in ("delete", "delete_images"):
                    results.append(kcards.delete_image(conn, st, pid, kid, actor=actor["actor"]))
                elif action == "select":
                    results.append(kcards.select_image(conn, st, pid, kid, body.get("segment_id"), actor=actor["actor"]))
                else:
                    raise ValidationError(f"不支持的图片批量操作：{action}",
                                          errors=[{"code": "E_VALIDATION", "message": "action 不支持"}])
                ok += 1
            except Exception as exc:  # noqa: BLE001
                errors.append({"image_id": kid, "error": str(exc)})
        return _ok({"action": action, "total": len(image_ids), "ok": ok,
                    "failed": len(errors), "errors": errors, "results": results})
    finally:
        conn.close()


@router.patch("/keyframe-cards/{cid}", dependencies=AUTH)
async def update_keyframe_card(request: Request, cid: str, body: dict = Body(default={}),
                               actor: dict = Depends(require_human_production)):
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        card = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
        if not card:
            raise NotFoundError("关键帧卡片", cid)
        card = kcards.update_card(conn, st, card["project_id"], cid, body, actor=actor["actor"])
        return _ok(card)
    finally:
        conn.close()


@router.delete("/keyframe-cards/{cid}", dependencies=AUTH)
async def delete_keyframe_card(request: Request, cid: str, confirm: bool = Query(False),
                               actor: dict = Depends(require_human_production)):
    deletion.require_confirm(confirm, "关键帧卡片")
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        card = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
        if not card:
            raise NotFoundError("关键帧卡片", cid)
        res = kcards.delete_card(conn, st, card["project_id"], cid, actor=actor["actor"])
        return _ok(res)
    finally:
        conn.close()


@router.get("/segments/{sid}/keyframe-refs", dependencies=AUTH)
async def get_segment_keyframe_refs(request: Request, sid: str,
                                    mode: str | None = Query(default=None),
                                    workflow_id: str | None = Query(default=None),
                                    prompt: str | None = Query(default=None)):
    """Options + effective order for one segment's keyframe reference inputs."""
    st = _st(request)
    reg = _reg(request)
    return _ok(stages.keyframe_ref_options(
        reg, st, sid, mode=mode or "auto", workflow_id=workflow_id or "", prompt=prompt or "",
    ))


@router.get("/segments/{sid}/video-refs", dependencies=AUTH)
async def get_segment_video_refs(request: Request, sid: str):
    """Options + effective order for one segment's video reference inputs."""
    st = _st(request)
    reg = _reg(request)
    return _ok(stages.video_ref_options(reg, st, sid))


@router.put("/segments/{sid}/video-refs", dependencies=AUTH)
async def put_segment_video_refs(request: Request, sid: str, body: dict = Body(default={}),
                                 actor: dict = Depends(require_human_production)):
    """Save/clear per-segment video reference selection + order."""
    st = _st(request)
    reg = _reg(request)
    return _ok(stages.save_video_refs(reg, st, sid, body, actor=actor["actor"]))


@router.put("/segments/{sid}/video-continuity", dependencies=AUTH)
async def put_segment_video_continuity(request: Request, sid: str, body: dict = Body(default={}),
                                       actor: dict = Depends(require_human_production)):
    """Save/clear 「接上一段尾帧」: as first frame (i2va/fl2va) or Picture 1 (ref2va)."""
    st = _st(request)
    reg = _reg(request)
    return _ok(stages.save_video_continuity(reg, st, sid, body, actor=actor["actor"]))


@router.post("/projects/{pid}/video-continuity/batch", dependencies=AUTH)
async def batch_project_video_continuity(request: Request, pid: str, body: dict = Body(default={}),
                                         actor: dict = Depends(require_human_production)):
    """Apply one 「接上一段尾帧」 setting to many segments (auto resolves per mode)."""
    st = _st(request)
    reg = _reg(request)
    return _ok(stages.batch_video_continuity(reg, st, pid, body, actor=actor["actor"]))


@router.post("/projects/{pid}/keyframes/generate", dependencies=AUTH)
async def generate_keyframes(request: Request, pid: str, body: dict = Body(default={}),
                             actor: dict = Depends(require_human_production)):
    st = _st(request)
    reg = _reg(request)
    specs, plan = stages.plan_keyframe_jobs(reg, st, pid, body)
    res = jobs_mod.enqueue_run(reg, st, pid, kind="keyframes", specs=specs,
                               scope={"kind": "keyframes", "ep": body.get("ep"), "segs": body.get("segs"),
                                      "segment_ids": body.get("segment_ids"), "card_ids": body.get("card_ids")},
                               plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                               agent_task=actor.get("agent_task"),
                               base_revision=body.get("base_revision"), force=bool(body.get("force")))
    return _ok(res, 201)


@router.post("/projects/{pid}/keyframes", dependencies=AUTH)
async def create_keyframe(request: Request, pid: str, body: dict = Body(default={}),
                          actor: dict = Depends(require_human_production)):
    """Manually add a keyframe candidate: copy an existing keyframe or an asset image.

    Generation already appends new keyframe candidates; this lets the owner add
    one without invoking a model (e.g. a hand-picked asset image or a duplicate
    of an existing keyframe), then select/edit/delete it like any other row.
    """
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        store.get_project(conn, pid)
        kcards.ensure_cards(conn, st, pid)
        card_id_in = str(body.get("card_id") or "").strip()
        card_row = None
        if card_id_in:
            card_row = conn.execute("SELECT * FROM keyframe_cards WHERE id=? AND project_id=?", (card_id_in, pid)).fetchone()
            if not card_row:
                raise NotFoundError("关键帧卡片", card_id_in)
        seg_id = str(body.get("segment_id") or (card_row["segment_id"] if card_row else "") or "").strip()
        if not seg_id:
            raise ValidationError("segment_id 必填：关键帧需要关联到一个段", errors=[{"code": "E_VALIDATION", "message": "segment_id 必填"}])
        seg = conn.execute(
            "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND s.project_id=?",
            (seg_id, pid),
        ).fetchone()
        if not seg:
            raise NotFoundError("段", seg_id)
        source_kid = str(body.get("source_keyframe_id") or "").strip()
        asset_vid = str(body.get("asset_version_id") or "").strip()
        raw_path = str(body.get("image_path") or "").strip()
        if not (source_kid or asset_vid or raw_path):
            raise ValidationError("缺少图片来源：source_keyframe_id / asset_version_id / image_path 至少一个")
        src_path: Path | None = None
        prompt_default = ""
        params_default: dict[str, Any] = {}
        engine = "manual"
        seed = None
        recipe_id = None
        source_refs: list[Any] = []
        if source_kid:
            src_row = conn.execute("SELECT * FROM keyframes WHERE id=? AND project_id=?", (source_kid, pid)).fetchone()
            if not src_row:
                raise NotFoundError("来源关键帧", source_kid)
            src_path = deletion.safe_project_path(st, pid, src_row["image_path"])
            prompt_default = str(src_row["prompt_text"] or "")
            params_default = store._json(src_row["params_json"], {})
            params_default = params_default if isinstance(params_default, dict) else {}
            engine = str(src_row["engine"] or "copy")
            seed = src_row["seed"]
            recipe_id = src_row["recipe_id"]
            source_refs = store._json(src_row["source_refs_json"], [])
            params_default["source"] = "keyframe_copy"
            params_default["source_keyframe_id"] = source_kid
        elif asset_vid:
            av = conn.execute(
                "SELECT av.*, a.name AS asset_name, a.kind AS asset_kind, a.meta_json AS asset_meta_json "
                "FROM asset_versions av JOIN assets a ON a.id=av.asset_id WHERE av.id=? AND a.project_id=?",
                (asset_vid, pid),
            ).fetchone()
            if not av:
                raise NotFoundError("资产版本", asset_vid)
            src_path = deletion.safe_project_path(st, pid, av["image_path"])
            asset_meta = store._json(av["asset_meta_json"], {})
            asset_meta = asset_meta if isinstance(asset_meta, dict) else {}
            prompt_default = str(body.get("prompt_text") or asset_meta.get("visual") or av["asset_name"] or "")
            engine = "asset_copy"
            params_default = {"source": "asset", "asset_id": av["asset_id"], "asset_version_id": av["id"],
                              "asset_name": av["asset_name"], "asset_kind": av["asset_kind"]}
        else:
            src_path = deletion.safe_project_path(st, pid, raw_path)
            engine = "manual"
            params_default = {"source": "manual"}
        if src_path is None or not src_path.is_file():
            raise ValidationError("来源图片不存在", errors=[{"code": "E_VALIDATION", "message": "来源图片不存在"}])
        prompt_text = str(body.get("prompt_text") if body.get("prompt_text") is not None else prompt_default)
        note = body.get("note")
        role = str(body.get("role") or "first")
        old_image = None
        old_version = 0
        old_was_selected = False
        if card_row is not None:
            old_image = conn.execute("SELECT * FROM keyframes WHERE card_id=?", (card_row["id"],)).fetchone()
            if old_image is not None:
                old_version = int(old_image["version"] or 0)
                if source_kid and source_kid == old_image["id"]:
                    raise ValidationError("不能用卡片自己的当前图片替换自身；请直接重抽或选择其他来源",
                                          errors=[{"code": "E_VALIDATION", "message": "来源图片即卡片当前图片"}])
                old_was_selected = bool(conn.execute(
                    "SELECT 1 FROM segments WHERE selected_keyframe_id=? LIMIT 1", (old_image["id"],)
                ).fetchone())
                # Replace-in-place semantics: a card has one image, so the old
                # image row/file is removed before inserting the new one.
                kcards.delete_image(conn, st, pid, old_image["id"], actor=actor["actor"])
            card_id = card_row["id"]
            card_created = False
        else:
            card_id = new_id("c")
            card_created = True
        select = bool(body.get("select", old_was_selected if old_image is not None else True))
        now = now_iso()
        with transaction(conn):
            if card_created:
                # Manual copies keep the generated image prompt as material; refs
                # stay on the segment (asset auto-selection) unless the owner sets
                # explicit asset ids on the card later.
                refs: list[Any] = []
                card_params = {"note": str(note)} if note is not None else {}
                title = str(body.get("title") or (
                    f"{seg['code']} · 副本" if source_kid else f"{seg['code']} · 手动" if asset_vid else f"{seg['code']} · 图片"
                ))
                conn.execute(
                    "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (card_id, pid, seg_id, title, prompt_text, store._dump(refs), store._dump(card_params),
                     int(seg["idx"] or 0), now, now),
                )
            else:
                # Keep the card material aligned with explicit edits.
                fields: list[str] = []
                vals: list[Any] = []
                if body.get("prompt_text") is not None:
                    fields.append("prompt_text=?"); vals.append(prompt_text)
                if body.get("title") is not None:
                    fields.append("title=?"); vals.append(str(body.get("title") or "") or str(seg["title"] or seg["code"]))
                if note is not None:
                    cp = store._json(card_row["params_json"], {})
                    cp = cp if isinstance(cp, dict) else {}
                    cp["note"] = str(note)
                    fields.append("params_json=?"); vals.append(store._dump(cp))
                if card_row["segment_id"] != seg_id:
                    fields.append("segment_id=?"); vals.append(seg_id)
                if fields:
                    fields.append("updated_at=?"); vals.append(now)
                    conn.execute(f"UPDATE keyframe_cards SET {', '.join(fields)} WHERE id=?", (*vals, card_id))
            shot_id = seg["shot_id"]
            if not shot_id:
                existing = conn.execute("SELECT id FROM shots WHERE episode_id=? AND idx=?", (seg["episode_id"], seg["idx"])).fetchone()
                if existing:
                    shot_id = existing["id"]
                else:
                    shot_id = new_id("h")
                    conn.execute(
                        "INSERT INTO shots(id,episode_id,idx,code,spec_json) VALUES (?,?,?,?,?)",
                        (shot_id, seg["episode_id"], seg["idx"], shot_code(seg["idx"]),
                         store._dump({"auto": True, "from": "keyframe-create", "seg": seg["idx"]})),
                    )
                conn.execute("UPDATE segments SET shot_id=? WHERE id=?", (shot_id, seg_id))
            linked = conn.execute(
                "SELECT DISTINCT k.* FROM keyframes k LEFT JOIN keyframe_links kl ON kl.keyframe_id=k.id "
                "WHERE k.project_id=? AND (kl.segment_id=? OR k.segment_id=?)",
                (pid, seg_id, seg_id),
            ).fetchall()
            ver = conn.execute("SELECT COALESCE(MAX(version),0)+1 AS v FROM keyframes WHERE shot_id=? AND role=?",
                               (shot_id, role)).fetchone()["v"]
            if linked:
                ver = max(ver, max(int(r["version"] or 0) for r in linked) + 1)
            if old_version:
                ver = max(ver, old_version + 1)
            dest_dir = deletion.project_root(st, pid) / "02_keyframes"
            dest_dir.mkdir(parents=True, exist_ok=True)
            ext = src_path.suffix or ".png"
            while True:
                dest = dest_dir / f"{seg['code']}_v{ver}{ext}"
                if not dest.exists():
                    break
                ver += 1
            shutil.copy2(src_path, dest)
            sha = hashlib.sha256(dest.read_bytes()).hexdigest()
            params = dict(params_default)
            params["prompt"] = prompt_text
            params["note"] = str(note) if note is not None else str(params.get("note") or "")
            params["created_manually"] = True
            params["card_id"] = card_id
            kf_id = new_id("k")
            conn.execute(
                "INSERT INTO keyframes(id,project_id,shot_id,segment_id,role,idx,version,ward,recipe_id,combo_hash,"
                "engine,params_json,prompt_text,source_refs_json,base_role,image_path,sha256,status,seed,created_at,card_id) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (kf_id, pid, shot_id, None, role, 0, ver, "", recipe_id, None, engine, store._dump(params),
                 prompt_text, store._dump(source_refs), None, str(dest), sha,
                 "selected" if select else "candidate", seed, now, card_id),
            )
            conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                         (kf_id, seg_id, 0, role))
            if select:
                for old in linked:
                    other_sel = conn.execute("SELECT COUNT(*) c FROM segments WHERE selected_keyframe_id=? AND id<>?",
                                             (old["id"], seg_id)).fetchone()["c"]
                    if other_sel == 0 and str(old["status"] or "") == "selected":
                        conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (old["id"],))
                conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kf_id, seg_id))
                down_stale = []
                if seg["selected_clip_id"]:
                    down_stale = [{"stage": "video", "reasons": ["keyframe replaced"]},
                                  {"stage": "finish", "reasons": ["keyframe replaced"]}]
                stages._seg_stage_update(conn, seg_id, stage="keyframes", plan_hash=None,
                                         stage_hash=None, add_stale=down_stale)
            stages._artifact(conn, pid=pid, job={}, kind="keyframe", role=role, path=str(dest), sha=sha,
                             meta={"keyframe_id": kf_id, "card_id": card_id, "segment_id": seg_id, "version": ver,
                                   "manual": True, "source_keyframe_id": source_kid or None,
                                   "asset_version_id": asset_vid or None})
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "keyframe.created", actor=actor["actor"],
                         payload={"keyframe_id": kf_id, "card_id": card_id, "segment_id": seg_id, "version": ver,
                                  "source_keyframe_id": source_kid or None, "asset_version_id": asset_vid or None,
                                  "selected": select})
        row = conn.execute("SELECT * FROM keyframes WHERE id=?", (kf_id,)).fetchone()
        return _ok(_keyframe_payload(conn, row), 201)
    finally:
        conn.close()


@router.post("/projects/{pid}/keyframe-cards/{cid}/image", dependencies=AUTH)
async def add_keyframe_card_image(request: Request, pid: str, cid: str,
                                  body: dict = Body(default={}),
                                  actor: dict = Depends(require_human_production)):
    """Add or replace the single image under one card (image create/update)."""
    return await create_keyframe(request, pid, {**body, "card_id": cid}, actor)


@router.post("/keyframes/{kid}/select", dependencies=AUTH)
async def select_keyframe(request: Request, kid: str, body: dict = Body(default={}),
                          actor: dict = Depends(require_human_production)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        kf = conn.execute("SELECT * FROM keyframes WHERE id=?", (kid,)).fetchone()
        if not kf:
            raise NotFoundError("关键帧", kid)
        pid = kf["project_id"]
        seg_ids: list[str] = []
        if body.get("segment_id"):
            seg_ids = [str(body["segment_id"])]
        else:
            seg_ids = [r["segment_id"] for r in conn.execute("SELECT segment_id FROM keyframe_links WHERE keyframe_id=?", (kid,)).fetchall()]
        with transaction(conn):
            affected = 0
            for sid in seg_ids:
                conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                             (kid, sid, 0, kf["role"] or "first"))
                if kf["card_id"]:
                    conn.execute("UPDATE keyframe_cards SET segment_id=?, updated_at=? WHERE id=?",
                                 (sid, now_iso(), kf["card_id"]))
                conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=? AND project_id=?", (kid, sid, pid))
                conn.execute(
                    "UPDATE keyframes SET status='candidate' WHERE id IN "
                    "(SELECT keyframe_id FROM keyframe_links WHERE segment_id=?) AND id<>?",
                    (sid, kid),
                )
                conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (kid,))
                seg = conn.execute("SELECT selected_clip_id FROM segments WHERE id=?", (sid,)).fetchone()
                if seg and seg["selected_clip_id"]:
                    store.mark_segment_stale(conn, sid, ["video", "finish"], reason="selected keyframe changed")
                    affected += 1
            if affected:
                conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
            store._event(conn, pid, "keyframe.selected", actor=actor["actor"],
                         payload={"keyframe_id": kid, "card_id": kf["card_id"], "segments": seg_ids, "stale_segments": affected})
        return _ok({"keyframe_id": kid, "card_id": kf["card_id"], "segments": seg_ids, "stale_segments": affected})
    finally:
        conn.close()


@router.patch("/keyframes/{kid}", dependencies=AUTH)
async def update_keyframe(request: Request, kid: str, body: dict = Body(default={}),
                          actor: dict = Depends(require_human_production)):
    """Edit one keyframe: prompt/note/role and (optionally) move it to another segment."""
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        kf = conn.execute("SELECT * FROM keyframes WHERE id=?", (kid,)).fetchone()
        if not kf:
            raise NotFoundError("关键帧", kid)
        pid = kf["project_id"]
        editable = ("prompt_text", "note", "role", "segment_id", "select")
        if not any(k in body for k in editable):
            raise ValidationError("没有可更新的字段（prompt_text / note / role / segment_id / select）",
                                  errors=[{"code": "E_VALIDATION", "message": "没有可更新的字段"}])
        current_links = [r["segment_id"] for r in conn.execute(
            "SELECT segment_id FROM keyframe_links WHERE keyframe_id=?", (kid,)).fetchall()]
        card_row = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (kf["card_id"],)).fetchone() if kf["card_id"] else None
        if not current_links and card_row is not None and card_row["segment_id"]:
            current_links = [card_row["segment_id"]]
        new_seg_id = str(body.get("segment_id") or "").strip() or None
        if new_seg_id is not None:
            seg = conn.execute(
                "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND s.project_id=?",
                (new_seg_id, pid),
            ).fetchone()
            if not seg:
                raise NotFoundError("段", new_seg_id)
        else:
            seg = conn.execute(
                "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND s.project_id=?",
                (current_links[0], pid),
            ).fetchone() if current_links else None
        select = bool(body.get("select", new_seg_id is not None))
        role = str(body.get("role") or kf["role"] or "first")
        with transaction(conn):
            params = store._json(kf["params_json"], {})
            params = params if isinstance(params, dict) else {}
            if "prompt_text" in body:
                prompt_text = str(body.get("prompt_text") or "")
                params["prompt"] = prompt_text
                conn.execute("UPDATE keyframes SET prompt_text=?, params_json=? WHERE id=?",
                             (prompt_text, store._dump(params), kid))
            if "note" in body:
                params["note"] = str(body.get("note") or "")
                conn.execute("UPDATE keyframes SET params_json=? WHERE id=?", (store._dump(params), kid))
            if "role" in body:
                conn.execute("UPDATE keyframes SET role=? WHERE id=?", (role, kid))
                conn.execute("UPDATE keyframe_links SET role=? WHERE keyframe_id=?", (role, kid))
            if card_row is not None:
                cfields: list[str] = []
                cvals: list[Any] = []
                if "prompt_text" in body:
                    cfields.append("prompt_text=?"); cvals.append(str(body.get("prompt_text") or ""))
                if "note" in body:
                    cp = store._json(card_row["params_json"], {})
                    cp = cp if isinstance(cp, dict) else {}
                    cp["note"] = str(body.get("note") or "")
                    cfields.append("params_json=?"); cvals.append(store._dump(cp))
                if new_seg_id is not None:
                    cfields.append("segment_id=?"); cvals.append(new_seg_id)
                if cfields:
                    cfields.append("updated_at=?"); cvals.append(now_iso())
                    conn.execute(f"UPDATE keyframe_cards SET {', '.join(cfields)} WHERE id=?", (*cvals, card_row["id"]))
            if new_seg_id is not None:
                # Move: one link to the target segment; old segments fall back to
                # another linked keyframe (or NULL) so no segment points at a
                # keyframe that is no longer its option.
                conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (kid,))
                conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                             (kid, new_seg_id, 0, role))
                conn.execute("UPDATE keyframes SET segment_id=NULL WHERE id=?", (kid,))
                for old_sid in current_links:
                    if old_sid == new_seg_id:
                        continue
                    row = conn.execute("SELECT selected_keyframe_id, selected_clip_id FROM segments WHERE id=?", (old_sid,)).fetchone()
                    if row and row["selected_keyframe_id"] == kid:
                        fb = conn.execute(
                            "SELECT k.id FROM keyframes k JOIN keyframe_links kl ON kl.keyframe_id=k.id "
                            "WHERE kl.segment_id=? AND k.id<>? ORDER BY k.version DESC, k.created_at DESC LIMIT 1",
                            (old_sid, kid),
                        ).fetchone()
                        new_kid = fb["id"] if fb else None
                        conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (new_kid, old_sid))
                        if new_kid:
                            conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (new_kid,))
                        if row["selected_clip_id"]:
                            store.mark_segment_stale(conn, old_sid, ["video", "finish"], reason="keyframe reassigned")
                if select:
                    old_sel = conn.execute("SELECT selected_keyframe_id, selected_clip_id FROM segments WHERE id=?", (new_seg_id,)).fetchone()
                    if old_sel and old_sel["selected_keyframe_id"] and old_sel["selected_keyframe_id"] != kid:
                        conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (old_sel["selected_keyframe_id"],))
                    conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kid, new_seg_id))
                    conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (kid,))
                    if old_sel and old_sel["selected_clip_id"]:
                        store.mark_segment_stale(conn, new_seg_id, ["video", "finish"], reason="keyframe changed")
                    stages._seg_stage_update(conn, new_seg_id, stage="keyframes", plan_hash=None,
                                             stage_hash=None,
                                             add_stale=[{"stage": "video", "reasons": ["keyframe changed"]},
                                                        {"stage": "finish", "reasons": ["keyframe changed"]}]
                                             if old_sel and old_sel["selected_clip_id"] else None)
            elif select:
                targets = current_links
                if not targets:
                    raise ValidationError("关键帧尚未关联到段，无法设为当前", errors=[{"code": "E_VALIDATION", "message": "关键帧尚未关联到段"}])
                for sid in targets:
                    row = conn.execute("SELECT selected_keyframe_id, selected_clip_id FROM segments WHERE id=?", (sid,)).fetchone()
                    if row and row["selected_keyframe_id"] and row["selected_keyframe_id"] != kid:
                        conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (row["selected_keyframe_id"],))
                    conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kid, sid))
                    if row and row["selected_clip_id"]:
                        store.mark_segment_stale(conn, sid, ["video", "finish"], reason="keyframe changed")
                conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (kid,))
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "keyframe.updated", actor=actor["actor"],
                         payload={"keyframe_id": kid, "fields": [k for k in editable if k in body],
                                  "segment_id": new_seg_id, "select": select})
        row = conn.execute("SELECT * FROM keyframes WHERE id=?", (kid,)).fetchone()
        return _ok(_keyframe_payload(conn, row))
    finally:
        conn.close()


# --------------------------------------------------------------------- video
@router.get("/projects/{pid}/clips", dependencies=AUTH)
async def list_clips(request: Request, pid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        rows = conn.execute(
            "SELECT c.*, s.idx AS seg, e.idx AS ep, s.code AS seg_code FROM clips c "
            "LEFT JOIN segments s ON s.id=c.segment_id LEFT JOIN episodes e ON e.id=s.episode_id "
            "WHERE c.project_id=? ORDER BY c.created_at DESC", (pid,),
        ).fetchall()
        items = []
        for r in rows:
            d = dict(r)
            d["params"] = store._json(d.pop("params_json", "{}"), {})
            d["refs"] = store._json(d.pop("refs_json", "[]"), [])
            d["deps"] = store._json(d.pop("deps_json", "{}"), {})
            d["qc"] = store._json(d.pop("qc_json", "{}"), {})
            items.append(d)
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.post("/clips/{cid}/select", dependencies=AUTH)
async def select_clip_version(request: Request, cid: str, body: dict = Body(default={}),
                              actor: dict = Depends(require_human_production)):
    """Make an existing video version the current one for its segment.

    This is an explicit rollback/forward-switch: the old clip rows are kept and
    only their ``status`` is flipped (one ``selected`` per segment).  A version
    switch invalidates the segment's previous acceptance (``approved*`` in
    ``meta_json``) and, when the project already has a delivery, appends a
    ``finish`` stale marker so the next finish run is visibly required.
    """
    st = _st(request)
    conn = connect(st.db_path)
    try:
        clip = conn.execute("SELECT * FROM clips WHERE id=?", (cid,)).fetchone()
        if not clip:
            raise NotFoundError("视频版本", cid)
        sid = clip["segment_id"]
        if not sid:
            raise ValidationError(
                "该视频版本未绑定段，无法设为当前版本",
                errors=[{"code": "E_VALIDATION", "message": "clip.segment_id 为空"}],
                fix="重新生成该段视频后再切换版本",
            )
        if body.get("segment_id") and str(body["segment_id"]) != sid:
            raise ValidationError(
                "视频版本不属于指定段",
                errors=[{"code": "E_VALIDATION", "message": "clip.segment_id 与请求 segment_id 不一致"}],
                fix="按视频所属段重新提交，或不传 segment_id",
            )
        seg = conn.execute("SELECT * FROM segments WHERE id=?", (sid,)).fetchone()
        if not seg:
            raise NotFoundError("段", sid)
        pid = seg["project_id"]
        if clip["project_id"] != pid:
            raise ValidationError(
                "视频版本与段不属于同一项目",
                errors=[{"code": "E_VALIDATION", "message": "clip.project_id 与 segment.project_id 不一致"}],
                fix="按视频所属项目重新选择版本",
            )
        changed = seg["selected_clip_id"] != cid
        # A rollback/switch produces a new current version: acceptance that was
        # granted to the previous version must not stick to it.
        meta = store._json(seg["meta_json"], {})
        if changed:
            for key in ("approved", "approved_at", "approved_by"):
                meta.pop(key, None)
        # Keep an existing completion state; otherwise the segment now has a
        # playable video.  Status 'stale' is expressed via stage markers, so it
        # is treated like any other non-complete state here.
        seg_status = seg["status"] if seg["status"] in ("video_ready", "done") else "video_ready"
        with transaction(conn):
            conn.execute("UPDATE clips SET status='candidate' WHERE segment_id=?", (sid,))
            conn.execute("UPDATE clips SET status='selected' WHERE id=?", (cid,))
            conn.execute(
                "UPDATE segments SET selected_clip_id=?, status=?, meta_json=? WHERE id=?",
                (cid, seg_status, store._dump(meta), sid),
            )
            stale_segments = 0
            if changed and conn.execute(
                "SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1", (pid,)
            ).fetchone():
                store.mark_segment_stale(conn, sid, ["finish"], reason="video version changed")
                stale_segments = 1
            dep_stale = continuity.mark_dependents_stale(
                conn, sid, reason="上一段视频版本切换（接上段尾帧）"
            ) if changed else []
            conn.execute("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now_iso(), pid))
            store._event(
                conn, pid, "clip.selected", actor=actor["actor"],
                payload={"clip_id": cid, "segment_id": sid, "version": clip["version"],
                         "previous_clip_id": seg["selected_clip_id"],
                         "stale_segments": stale_segments, "changed": changed,
                         "dependent_stale": dep_stale},
            )
        return _ok({
            "clip_id": cid, "segment_id": sid, "project_id": pid,
            "version": clip["version"], "status": "selected",
            "stale_segments": stale_segments,
        })
    finally:
        conn.close()


@router.post("/projects/{pid}/video/generate", dependencies=AUTH)
async def generate_video(request: Request, pid: str, body: dict = Body(default={}),
                         actor: dict = Depends(require_human_production)):
    st = _st(request)
    reg = _reg(request)
    specs, plan = stages.plan_video_jobs(reg, st, pid, body)
    res = jobs_mod.enqueue_run(reg, st, pid, kind="video", specs=specs,
                               scope={"kind": "video", "ep": body.get("ep"), "segs": body.get("segs")},
                               plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                               agent_task=actor.get("agent_task"),
                               base_revision=body.get("base_revision"), force=bool(body.get("force")))
    return _ok(res, 201)


@router.post("/segments/{sid}/video/generate", dependencies=AUTH)
async def generate_segment_video(request: Request, sid: str, body: dict = Body(default={}),
                                 actor: dict = Depends(require_human_production)):
    st = _st(request)
    reg = _reg(request)
    conn = connect(st.db_path)
    try:
        seg = conn.execute(
            "SELECT s.id, s.idx AS seg, e.idx AS ep, s.project_id FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
            (sid,),
        ).fetchone()
        if not seg:
            raise NotFoundError("段", sid)
        pid, ep, seg_idx = seg["project_id"], int(seg["ep"]), int(seg["seg"])
    finally:
        conn.close()
    body = {**body, "ep": ep, "segs": [seg_idx], "confirm": True}
    specs, plan = stages.plan_video_jobs(reg, st, pid, body)
    res = jobs_mod.enqueue_run(reg, st, pid, kind="video", specs=specs,
                               scope={"kind": "segment", "ep": ep, "seg": seg_idx},
                               plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                               agent_task=actor.get("agent_task"),
                               base_revision=body.get("base_revision"), force=bool(body.get("force")))
    return _ok(res, 201)


@router.post("/projects/{pid}/continue", dependencies=AUTH)
async def continue_production(request: Request, pid: str, body: dict = Body(default={}),
                              actor: dict = Depends(require_human_production)):
    """Advance the next missing stage for the target segments: assets → keyframes → video.

    One stage per call so refs (asset images / selected keyframes) are real when
    the next stage is planned; the UI reloads and can click again.
    """
    st = _st(request)
    reg = _reg(request)
    conn = connect(st.db_path)
    try:
        project = store.get_project(conn, pid)
        keys = stages._segment_keys(conn, pid, body)
        if not keys:
            raise ValidationError("没有目标段", errors=[{"code": "E_VALIDATION", "message": "先创建/导入段表"}])
        # 1) pending assets (no selected version, or selected file missing)
        pending_assets = []
        for r in conn.execute("SELECT * FROM assets WHERE project_id=? ORDER BY name", (pid,)).fetchall():
            a = dict(r)
            ok = False
            if a.get("selected_version_id"):
                v = conn.execute("SELECT image_path, status FROM asset_versions WHERE id=?",
                                 (a["selected_version_id"],)).fetchone()
                ok = bool(v and v["status"] != "legacy_missing" and v["image_path"] and Path(v["image_path"]).is_file())
            if not ok:
                pending_assets.append(a)
        if pending_assets:
            targets = [{"asset_id": a["id"]} for a in pending_assets[:20]]
            # Missing assets have no base image, so continue always fills them
            # with t2i; a text-to-image workflow can still be selected.
            asset_body: dict = {"targets": targets, "confirm": True,
                                "force": bool(body.get("force"))}
            if str(body.get("asset_mode") or "t2i").lower() == "t2i":
                asset_body["mode"] = "t2i"
                if body.get("asset_workflow_id"):
                    asset_body["workflow_id"] = body["asset_workflow_id"]
                if body.get("asset_prompt"):
                    asset_body["prompt"] = body["asset_prompt"]
            specs, plan = stages.plan_asset_jobs(reg, st, pid, asset_body)
            res = jobs_mod.enqueue_run(reg, st, pid, kind="continue", specs=specs,
                                       scope={"kind": "assets", "targets": [s["target_id"] for s in specs]},
                                       plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                                       agent_task=actor.get("agent_task"),
                                       base_revision=body.get("base_revision"), force=bool(body.get("force")))
            return _ok({**res, "stage": "assets", "done": False,
                        "message": f"生成 {len(specs)} 个资产；完成后再次继续将生成关键帧"}, 201)
        # 2) keyframes missing for target segments
        missing_kf = []
        for k in keys:
            seg = store._segment_row(conn, pid, k["ep"], k["seg"])
            ok = False
            if seg.get("selected_keyframe_id"):
                row = conn.execute("SELECT image_path, status FROM keyframes WHERE id=?",
                                   (seg["selected_keyframe_id"],)).fetchone()
                ok = bool(row and row["status"] != "legacy_missing" and row["image_path"]
                          and Path(row["image_path"]).is_file())
            if not ok:
                missing_kf.append(k)
        if missing_kf:
            kf_body: dict = {"segs": missing_kf, "confirm": True,
                             "force": bool(body.get("force"))}
            if body.get("keyframe_mode"):
                kf_body["mode"] = body["keyframe_mode"]
            if body.get("keyframe_workflow_id"):
                kf_body["workflow_id"] = body["keyframe_workflow_id"]
            if body.get("keyframe_prompt"):
                kf_body["prompt"] = body["keyframe_prompt"]
            specs, plan = stages.plan_keyframe_jobs(reg, st, pid, kf_body)
            res = jobs_mod.enqueue_run(reg, st, pid, kind="continue", specs=specs,
                                       scope={"kind": "keyframes", "segments": missing_kf},
                                       plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                                       agent_task=actor.get("agent_task"),
                                       base_revision=body.get("base_revision"), force=bool(body.get("force")))
            return _ok({**res, "stage": "keyframes", "done": False,
                        "message": f"生成 {len(specs)} 个关键帧；完成后再次继续将生成视频"}, 201)
        # 3) videos missing
        missing_clip = []
        for k in keys:
            seg = store._segment_row(conn, pid, k["ep"], k["seg"])
            if not seg.get("selected_clip_id"):
                missing_clip.append(k)
        if missing_clip:
            # M3 bridge: auto-compile prompts for segments that have none yet
            compiled = []
            if body.get("auto_prompts", True):
                for k in missing_clip:
                    seg_row = store._segment_row(conn, pid, k["ep"], k["seg"])
                    has_pv = conn.execute("SELECT 1 FROM prompt_versions WHERE segment_id=? LIMIT 1",
                                          (seg_row["id"],)).fetchone()
                    latest = conn.execute(
                        "SELECT compiler FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1",
                        (seg_row["id"],)).fetchone()
                    # Compile when missing; also refresh an auto-compiled bridge prompt
                    # once assets/keyframes exist so <Picture N> matches the refs.
                    # Manual edits (compiler='manual') are never overwritten.
                    if (not has_pv) or (latest and latest["compiler"] == "m3-bridge"
                                        and body.get("refresh_auto_prompts", True)):
                        compiled.append(prompts_mod.compile_for_segment(
                            reg, conn, pid, k["ep"], k["seg"], force=True,
                            actor=actor["actor"], auto=True))
            specs, plan = stages.plan_video_jobs(reg, st, pid, {"segs": missing_clip, "confirm": True,
                                                                "mode": "continue",
                                                                "force": bool(body.get("force"))})
            res = jobs_mod.enqueue_run(reg, st, pid, kind="continue", specs=specs,
                                       scope={"kind": "video", "segments": missing_clip},
                                       plan_hash=plan.get("plan_hash"), actor=actor["actor"],
                                       agent_task=actor.get("agent_task"),
                                       base_revision=body.get("base_revision"), force=bool(body.get("force")))
            return _ok({**res, "stage": "video", "done": False,
                        "prompts_compiled": len(compiled),
                        "message": f"生成 {len(specs)} 段视频" + (f"（自动编译 {len(compiled)} 段提示词）" if compiled else "")}, 201)
    finally:
        conn.close()
    return _ok({"done": True, "stage": None, "run_id": None, "job_ids": [],
                "message": "所选段已完成；可前往「成片与交付」生成并交付成片"})


# --------------------------------------------------------------------- jobs / runs / queue
@router.get("/jobs", dependencies=AUTH)
async def list_jobs(request: Request, project: str | None = None, status: str | None = None,
                    stage: str | None = None, run_id: str | None = None, limit: int = 100):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        items = jobs_mod.list_jobs(conn, project=project, status=status, stage=stage,
                                   run_id=run_id, limit=min(int(limit), 500))
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.get("/projects/{pid}/jobs", dependencies=AUTH)
async def list_project_jobs(request: Request, pid: str, status: str | None = None,
                            stage: str | None = None, limit: int = 100):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        items = jobs_mod.list_jobs(conn, project=pid, status=status, stage=stage, limit=min(int(limit), 500))
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.get("/jobs/{jid}", dependencies=AUTH)
async def get_job(request: Request, jid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        return _ok(jobs_mod.get_job(conn, jid))
    finally:
        conn.close()


@router.post("/jobs/{jid}/cancel", dependencies=AUTH)
async def cancel_job(request: Request, jid: str, actor: dict = Depends(actor_of)):
    st = _st(request)
    # Offload the DB write so a busy SQLite/disk moment cannot freeze the event
    # loop (the user must always be able to reach cancel during a long video).
    job = await asyncio.to_thread(jobs_mod.cancel_job, _reg(request), st, jid, actor=actor["actor"])
    return _ok(job)


@router.post("/projects/{pid}/jobs/cancel", dependencies=AUTH)
async def cancel_project_jobs(request: Request, pid: str, body: dict = Body(default={}),
                              actor: dict = Depends(actor_of)):
    """Cancel every queued/submitting/running job of one project.

    Destructive: when active jobs exist, ``confirm:true`` is required.
    Other projects' jobs are never touched.
    """
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        rows = conn.execute(
            "SELECT id, status FROM jobs WHERE project_id=? "
            "AND status IN ('queued','submitting','running') ORDER BY created_at ASC",
            (pid,),
        ).fetchall()
    finally:
        conn.close()
    active = [dict(r) for r in rows]
    if active and not bool(body.get("confirm")):
        raise ManjuError(
            "E_CONFIRM_REQUIRED",
            f"本项目当前有 {len(active)} 个排队/运行任务；停止全部任务需要确认",
            fix="传入 confirm:true，或在页面确认框中确认",
            http_status=409,
            details={"active": len(active), "job_ids": [r["id"] for r in active]},
        )
    reg = _reg(request)
    cancelled: list[str] = []
    requested: list[str] = []
    errors: list[dict] = []
    for row in active:
        try:
            jobs_mod.cancel_job(reg, st, row["id"], actor=actor["actor"])
            cancelled.append(row["id"])
            if row["status"] in ("submitting", "running"):
                requested.append(row["id"])
        except Exception as exc:  # noqa: BLE001
            errors.append({"job_id": row["id"], "error": str(exc)})
    return _ok({"project_id": pid, "cancelled": len(cancelled),
                "job_ids": cancelled, "requested": len(requested),
                "requested_job_ids": requested,
                "errors": errors})


@router.post("/jobs/{jid}/retry", dependencies=AUTH)
async def retry_job(request: Request, jid: str, actor: dict = Depends(require_human_production)):
    st = _st(request)
    return _ok(jobs_mod.retry_job(_reg(request), st, jid, actor=actor["actor"]), 201)


@router.get("/runs", dependencies=AUTH)
async def list_runs(request: Request, project: str | None = None, limit: int = 50):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        items = jobs_mod.list_runs(conn, project=project, limit=min(int(limit), 200))
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.get("/runs/{rid}", dependencies=AUTH)
async def get_run(request: Request, rid: str):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        return _ok(jobs_mod.get_run(conn, rid))
    finally:
        conn.close()


@router.post("/runs/{rid}/cancel", dependencies=AUTH)
async def cancel_run(request: Request, rid: str, actor: dict = Depends(actor_of)):
    st = _st(request)
    return _ok(jobs_mod.cancel_run(_reg(request), st, rid, actor=actor["actor"]))


@router.get("/queue", dependencies=AUTH)
async def queue_state(request: Request):
    st = _st(request)
    w = _worker(request)
    if w is not None:
        # w.info() performs synchronous HTTP probes to ComfyUI (up to ~6s when
        # 8188 is busy/loading).  Run it off the event loop so /api/health,
        # /api/jobs/{id}/cancel and the rest of the UI stay responsive while a
        # video/keyframe is running.  Blocking here was why cancel requests and
        # the UI could appear frozen during generation.
        info = await asyncio.to_thread(w.info)
    else:
        conn = connect(st.db_path)
        try:
            counts = jobs_mod.job_counts(conn)
            paused = _queue_paused(conn)
        finally:
            conn.close()
        info = {"worker": {"id": None, "alive": False, "current_job_id": None, "paused": paused,
                           "started_at": None, "last_error": None},
                "counts": counts, "comfy": {"url": st.comfy_url, "online": None, "queue": None,
                                             "own_busy": False, "external_busy": False,
                                             "own_prompt_ids": [], "own_running": [], "own_pending": [],
                                             "external_running_count": 0, "external_pending_count": 0}}
    return _ok(info)


@router.post("/queue/pause", dependencies=AUTH)
async def queue_pause(request: Request, actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with transaction(conn):
            conn.execute(
                "INSERT INTO settings(key,value_json,updated_at) VALUES ('queue.paused','true',?) "
                "ON CONFLICT(key) DO UPDATE SET value_json='true', updated_at=excluded.updated_at", (now_iso(),))
            store._event(conn, None, "queue.paused", actor=actor["actor"], payload={})
    finally:
        conn.close()
    return _ok({"paused": True})


@router.post("/queue/resume", dependencies=AUTH)
async def queue_resume(request: Request, actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        with transaction(conn):
            conn.execute(
                "INSERT INTO settings(key,value_json,updated_at) VALUES ('queue.paused','false',?) "
                "ON CONFLICT(key) DO UPDATE SET value_json='false', updated_at=excluded.updated_at", (now_iso(),))
            store._event(conn, None, "queue.resumed", actor=actor["actor"], payload={})
    finally:
        conn.close()
    return _ok({"paused": False})


# --------------------------------------------------------------------- gates
@router.get("/projects/{pid}/gates", dependencies=AUTH)
async def list_gates(request: Request, pid: str, gate: str | None = None, status: str | None = None):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        sql = "SELECT * FROM gate_results WHERE project_id=?"
        args: list[Any] = [pid]
        if gate:
            sql += " AND gate=?"
            args.append(gate)
        if status:
            sql += " AND status=?"
            args.append(status)
        sql += " ORDER BY created_at DESC"
        items = []
        for r in conn.execute(sql, args).fetchall():
            d = dict(r)
            d["errors"] = store._json(d.pop("errors_json", "[]"), [])
            d["warns"] = store._json(d.pop("warns_json", "[]"), [])
            d["details"] = store._json(d.pop("details_json", "{}"), {})
            d["evidence"] = store._json(d.pop("evidence_json", "{}"), {})
            d["accepted_warnings"] = store._json(d.pop("accepted_warnings_json", "[]"), [])
            items.append(d)
        return _ok({"items": items, "total": len(items)})
    finally:
        conn.close()


@router.post("/gates/{gid}/confirm", dependencies=AUTH)
async def confirm_gate(request: Request, gid: str, body: dict = Body(default={}),
                       actor: dict = Depends(require_human_production)):
    st = _st(request)
    conn = connect(st.db_path)
    try:
        row = conn.execute("SELECT * FROM gate_results WHERE id=?", (gid,)).fetchone()
        if not row:
            raise NotFoundError("gate", gid)
        warnings = body.get("accepted_warnings") if isinstance(body.get("accepted_warnings"), list) else ["*"]
        with transaction(conn):
            conn.execute(
                "UPDATE gate_results SET confirmed_by=?, confirmed_at=?, accepted_warnings_json=? WHERE id=?",
                (actor["actor"], now_iso(), store._dump(warnings), gid),
            )
            store._event(conn, row["project_id"], "gate.confirmed", actor=actor["actor"],
                         payload={"gate_id": gid, "gate": row["gate"], "accepted_warnings": warnings})
        return _ok({"gate_id": gid, "confirmed": True})
    finally:
        conn.close()


# --------------------------------------------------------------------- generated-content deletion
@router.delete("/assets/{aid}", dependencies=AUTH)
async def delete_asset(request: Request, aid: str, confirm: bool = Query(False),
                       actor: dict = Depends(require_human_production)):
    """Delete an asset and every generated image version (owner platform UI only)."""
    deletion.require_confirm(confirm, "资产")
    st = _st(request)
    conn = connect(st.db_path)
    try:
        asset = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
        if not asset:
            raise NotFoundError("资产", aid)
        pid = asset["project_id"]
        versions = conn.execute(
            "SELECT * FROM asset_versions WHERE asset_id=? ORDER BY version DESC", (aid,)
        ).fetchall()
        paths = [deletion.safe_project_path(st, pid, v["image_path"]) for v in versions]
        paths = [p for p in paths if p is not None]
        with transaction(conn):
            deletion.remove_artifacts(conn, pid, paths)
            conn.execute("DELETE FROM asset_versions WHERE asset_id=?", (aid,))
            conn.execute("DELETE FROM assets WHERE id=?", (aid,))
            stale = (deletion.mark_selected_downstream_stale(conn, pid, "asset deleted")
                     if asset["selected_version_id"] else 0)
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "asset.deleted", actor=actor["actor"],
                         payload={"asset_id": aid, "versions": len(versions), "stale_segments": stale})
        removed = deletion.remove_many(paths)
        return _ok({"asset_id": aid, "deleted": True, "versions": len(versions),
                    "stale_segments": stale, **removed})
    finally:
        conn.close()


@router.delete("/assets/{aid}/versions/{vid}", dependencies=AUTH)
async def delete_asset_version(request: Request, aid: str, vid: str, confirm: bool = Query(False),
                               actor: dict = Depends(require_human_production)):
    """Delete one generated asset version; if selected, fall back to the newest remaining."""
    deletion.require_confirm(confirm, "资产版本")
    st = _st(request)
    conn = connect(st.db_path)
    try:
        asset = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
        if not asset:
            raise NotFoundError("资产", aid)
        pid = asset["project_id"]
        ver = conn.execute(
            "SELECT * FROM asset_versions WHERE id=? AND asset_id=?", (vid, aid)
        ).fetchone()
        if not ver:
            raise NotFoundError("资产版本", vid)
        selected = asset["selected_version_id"] == vid
        replacement = None
        if selected:
            replacement = conn.execute(
                "SELECT id FROM asset_versions WHERE asset_id=? AND id<>? "
                "ORDER BY version DESC, created_at DESC LIMIT 1", (aid, vid)
            ).fetchone()
        path = deletion.safe_project_path(st, pid, ver["image_path"])
        with transaction(conn):
            if path is not None:
                deletion.remove_artifacts(conn, pid, [path])
            conn.execute("DELETE FROM asset_versions WHERE id=?", (vid,))
            if selected:
                conn.execute(
                    "UPDATE assets SET selected_version_id=?, updated_at=? WHERE id=?",
                    (replacement["id"] if replacement else None, now_iso(), aid),
                )
                if replacement:
                    conn.execute("UPDATE asset_versions SET status='candidate' WHERE asset_id=?", (aid,))
                    conn.execute("UPDATE asset_versions SET status='selected' WHERE id=?", (replacement["id"],))
            stale = (deletion.mark_selected_downstream_stale(conn, pid, "asset version deleted")
                     if selected else 0)
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "asset.version_deleted", actor=actor["actor"],
                         payload={"asset_id": aid, "version_id": vid, "selected": selected,
                                  "stale_segments": stale})
        removed = deletion.remove_many([path])
        return _ok({"asset_id": aid, "version_id": vid, "deleted": True,
                    "selected": selected, "stale_segments": stale, **removed})
    finally:
        conn.close()


@router.delete("/keyframes/{kid}", dependencies=AUTH)
async def delete_keyframe(request: Request, kid: str, confirm: bool = Query(False),
                          actor: dict = Depends(require_human_production)):
    """Delete one generated keyframe image; its material card remains (empty)."""
    deletion.require_confirm(confirm, "关键帧")
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        kf = conn.execute("SELECT * FROM keyframes WHERE id=?", (kid,)).fetchone()
        if not kf:
            raise NotFoundError("关键帧", kid)
        pid = kf["project_id"]
        res = kcards.delete_image(conn, st, pid, kid, actor=actor["actor"])
        return _ok(res)
    finally:
        conn.close()


@router.delete("/clips/{cid}", dependencies=AUTH)
async def delete_clip(request: Request, cid: str, confirm: bool = Query(False),
                      actor: dict = Depends(require_human_production)):
    """Delete one generated video version; if selected, fall back to the newest remaining."""
    deletion.require_confirm(confirm, "视频版本")
    st = _st(request)
    conn = connect(st.db_path)
    try:
        clip = conn.execute("SELECT * FROM clips WHERE id=?", (cid,)).fetchone()
        if not clip:
            raise NotFoundError("视频", cid)
        pid = clip["project_id"]
        seg_id = clip["segment_id"]
        seg = conn.execute(
            "SELECT id, selected_clip_id FROM segments WHERE id=?", (seg_id,)
        ).fetchone()
        selected = bool(seg and seg["selected_clip_id"] == cid)
        replacement = None
        if selected:
            replacement = conn.execute(
                "SELECT id FROM clips WHERE segment_id=? AND id<>? "
                "ORDER BY version DESC, created_at DESC LIMIT 1", (seg_id, cid)
            ).fetchone()
        path = deletion.safe_project_path(st, pid, clip["video_path"])
        has_delivery = bool(conn.execute(
            "SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1", (pid,)
        ).fetchone())
        with transaction(conn):
            if selected:
                conn.execute(
                    "UPDATE segments SET selected_clip_id=?, status=? WHERE id=?",
                    (replacement["id"] if replacement else None,
                     "video_ready" if replacement else "draft", seg_id),
                )
                if replacement:
                    conn.execute("UPDATE clips SET status='candidate' WHERE segment_id=?", (seg_id,))
                    conn.execute("UPDATE clips SET status='selected' WHERE id=?", (replacement["id"],))
                if has_delivery:
                    store.mark_segment_stale(conn, seg_id, ["finish"], reason="video version deleted")
                continuity.mark_dependents_stale(conn, seg_id, reason="上一段视频版本删除（接上段尾帧）")
            conn.execute("DELETE FROM clip_segments WHERE clip_id=?", (cid,))
            if path is not None:
                deletion.remove_artifacts(conn, pid, [path])
            conn.execute("DELETE FROM clips WHERE id=?", (cid,))
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "clip.deleted", actor=actor["actor"],
                         payload={"clip_id": cid, "segment_id": seg_id,
                                  "selected": selected, "replacement": replacement["id"] if replacement else None})
        removed = deletion.remove_many([path])
        return _ok({"clip_id": cid, "segment_id": seg_id, "deleted": True,
                    "selected": selected, "replacement": replacement["id"] if replacement else None,
                    **removed})
    finally:
        conn.close()


# --------------------------------------------------------------------- media
@router.get("/media/{rel:path}", dependencies=MEDIA_AUTH)
async def media_file(request: Request, rel: str):
    st = _st(request)
    base = st.projects_dir.resolve()
    target = (base / rel).resolve()
    if not str(target).startswith(str(base) + "\\") and not str(target).startswith(str(base) + "/") and target != base:
        raise ManjuError("E_FORBIDDEN", "非法媒体路径", http_status=403)
    if not target.is_file():
        raise NotFoundError("媒体", rel)
    return FileResponse(str(target))
