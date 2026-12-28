"""Keyframe cards (materials) + their single generated image.

Model
-----
* A **card** is the editable material: prompt text, reference assets, linked
  segment, note/params.  Cards are the keyframe list the owner sees.
* A card has **at most one image** (``keyframes.card_id`` unique).  Generating
  again replaces that image in place; to keep alternatives, add another card.
* Backfill migrates pre-card data lazily: one card per segment is created and
  the selected image is attached; legacy orphan images (unlinked and not
  selected by any segment) are archived under ``02_keyframes/_superseded`` so
  the visible list count matches the real materials.
"""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from app.core import deletion, store
from app.core.ids import new_id, now_iso
from app.db.conn import transaction
from app.errors import NotFoundError, ValidationError

CARD_TITLE_FALLBACK = "关键帧卡片"
# Set when the owner deletes every card of a segment.  ensure_cards() must not
# resurrect an empty primary card for such a segment; generation / explicit
# create clears the marker and creates a new card when one is actually needed.
CARDS_CLEARED_META = "keyframe_cards_cleared"


def _set_cards_cleared(conn, segment_id: str | None, cleared: bool) -> None:
    if not segment_id:
        return
    row = conn.execute("SELECT meta_json FROM segments WHERE id=?", (segment_id,)).fetchone()
    if row is None:
        return
    meta = store._json(row["meta_json"], {})
    if not isinstance(meta, dict):
        meta = {}
    current = bool(meta.get(CARDS_CLEARED_META))
    if current == bool(cleared):
        return
    if cleared:
        meta[CARDS_CLEARED_META] = True
    else:
        meta.pop(CARDS_CLEARED_META, None)
    conn.execute("UPDATE segments SET meta_json=? WHERE id=?", (store._dump(meta), segment_id))


# --------------------------------------------------------------------- payloads
def keyframe_links(conn, kid: str) -> list[dict]:
    rows = conn.execute(
        "SELECT s.id AS segment_id, s.idx AS seg, e.idx AS ep, s.code, s.title "
        "FROM keyframe_links kl JOIN segments s ON s.id=kl.segment_id "
        "JOIN episodes e ON e.id=s.episode_id WHERE kl.keyframe_id=? "
        "ORDER BY e.idx, s.idx, kl.ord",
        (kid,),
    ).fetchall()
    return [dict(x) for x in rows]


def keyframe_payload(conn, row) -> dict:
    d = dict(row)
    d["params"] = store._json(d.pop("params_json", "{}"), {})
    d["source_refs"] = store._json(d.pop("source_refs_json", "[]"), [])
    d["links"] = keyframe_links(conn, d["id"])
    return d


def _segment_payload(conn, seg_id: str | None) -> dict | None:
    if not seg_id:
        return None
    row = conn.execute(
        "SELECT s.id, s.idx, s.code, s.title, e.idx AS ep FROM segments s "
        "JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
        (seg_id,),
    ).fetchone()
    return dict(row) if row else None


def _image_for_card(conn, card_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM keyframes WHERE card_id=? ORDER BY created_at DESC LIMIT 1", (card_id,)).fetchone()
    return keyframe_payload(conn, row) if row else None


def card_payload(conn, row) -> dict:
    d = dict(row)
    d["refs"] = store._json(d.pop("refs_json", "[]"), [])
    d["params"] = store._json(d.pop("params_json", "{}"), {})
    if not isinstance(d["params"], dict):
        d["params"] = {}
    d["note"] = str(d["params"].get("note") or "")
    image = _image_for_card(conn, d["id"])
    d["image"] = image
    d["image_id"] = image["id"] if image else None
    d["segment"] = _segment_payload(conn, d.get("segment_id"))
    return d


# --------------------------------------------------------------------- archive
def _archive_keyframe_file(conn, settings, pid: str, image_row) -> str | None:
    """Move an obsolete image file to ``02_keyframes/_superseded``.

    The DB row is removed separately.  Never raises for a missing file; a
    failed move falls back to keeping the file where it is (no data loss).
    """
    raw = str(image_row["image_path"] or "").strip()
    if not raw:
        return None
    try:
        path = deletion.safe_project_path(settings, pid, raw)
    except Exception:  # noqa: BLE001
        return None
    if path is None or not path.is_file():
        return None
    try:
        dest_dir = deletion.project_root(settings, pid) / "02_keyframes" / "_superseded"
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / f"{image_row['id']}_{path.name}"
        if dest.exists():
            dest = dest_dir / f"{image_row['id']}_{now_iso().replace(':', '-').replace('+', '_')}_{path.name}"
        shutil.move(str(path), str(dest))
        return str(dest)
    except OSError:
        return None


def archive_keyframe_file(conn, settings, pid: str, image_row) -> str | None:
    """Public wrapper used by generation when replacing a card's image."""
    return _archive_keyframe_file(conn, settings, pid, image_row)


def _remove_image_row(conn, settings, pid: str, image_row, *, archive: bool = False) -> dict:
    try:
        path = deletion.safe_project_path(settings, pid, image_row["image_path"])
    except Exception:  # noqa: BLE001 - legacy/imported path outside the project root
        path = None
    archived = _archive_keyframe_file(conn, settings, pid, image_row) if archive else None
    conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (image_row["id"],))
    conn.execute("DELETE FROM artifacts WHERE project_id=? AND path=?", (pid, str(image_row["image_path"] or "")))
    conn.execute("DELETE FROM keyframes WHERE id=?", (image_row["id"],))
    removed = {"deleted": 0, "missing": 0, "errors": []}
    if path is not None and not archive:
        removed = deletion.remove_many([path])
    return {"archived_path": archived, **removed}


# --------------------------------------------------------------------- ensure / backfill
def ensure_cards(conn, settings, pid: str) -> int:
    """Create cards for segments and attach images; archive orphan old images.

    Idempotent.  Run on a write connection outside an explicit transaction
    (statements auto-commit).  Returns the number of cards created.
    """
    segs = conn.execute(
        "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id "
        "WHERE s.project_id=? ORDER BY e.idx, s.idx",
        (pid,),
    ).fetchall()
    cards = conn.execute(
        "SELECT * FROM keyframe_cards WHERE project_id=? ORDER BY idx, created_at, id", (pid,)
    ).fetchall()
    card_by_id = {c["id"]: c for c in cards}
    primary_by_seg: dict[str, str] = {}
    for c in cards:
        sid = c["segment_id"]
        if sid and sid not in primary_by_seg:
            primary_by_seg[sid] = c["id"]

    created = 0
    now = now_iso()
    selected_by_seg = {s["id"]: s["selected_keyframe_id"] for s in segs}

    # 1) one primary card per segment (even if it has no image yet), unless the
    # owner explicitly deleted every card of that segment.  A new card is then
    # created only by explicit create / generation.
    for seg in segs:
        if seg["id"] in primary_by_seg:
            continue
        seg_meta = store._json(seg["meta_json"], {})
        if isinstance(seg_meta, dict) and seg_meta.get(CARDS_CLEARED_META) is True:
            continue
        img = None
        if selected_by_seg.get(seg["id"]):
            img = conn.execute("SELECT * FROM keyframes WHERE id=? AND project_id=?",
                               (selected_by_seg[seg["id"]], pid)).fetchone()
        if img is None:
            img = conn.execute(
                "SELECT k.* FROM keyframes k LEFT JOIN keyframe_links kl ON kl.keyframe_id=k.id "
                "WHERE k.project_id=? AND (kl.segment_id=? OR k.segment_id=?) "
                "ORDER BY k.created_at DESC LIMIT 1",
                (pid, seg["id"], seg["id"]),
            ).fetchone()
        meta = seg_meta if isinstance(seg_meta, dict) else {}
        # When the segment already carries a keyframe_prompt, leave the card
        # prompt empty so the segment prompt remains the single source of truth
        # (clearing/editing it continues to work).  Cards with their own edited
        # prompt are explicit material and win over the segment prompt.
        prompt = ""
        if not str(meta.get("keyframe_prompt") or "").strip() and img is not None:
            prompt = str(img["prompt_text"] or "")
        # Backfilled material keeps the prompt/note; refs are resolved from the
        # segment's assets (image params store file paths, not asset ids, so they
        # must not be copied into card.refs where generation expects asset ids).
        refs: list[Any] = []
        note = ""
        if img is not None:
            p = store._json(img["params_json"], {})
            note = str(p.get("note") or "")
        cid = new_id("c")
        conn.execute(
            "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)",
            (cid, pid, seg["id"], str(seg["title"] or seg["code"] or CARD_TITLE_FALLBACK),
             prompt, store._dump(refs), store._dump({"note": note} if note else {}),
             int(seg["idx"] or 0), now, now),
        )
        primary_by_seg[seg["id"]] = cid
        card_by_id[cid] = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
        created += 1

    # 2) attach every image to a card.  Selected images first so a segment's
    #    current image always wins the primary card.
    images = conn.execute(
        "SELECT * FROM keyframes WHERE project_id=? ORDER BY created_at ASC, id ASC", (pid,)
    ).fetchall()
    selected_ids = {sid for sid in selected_by_seg.values() if sid}
    images = sorted(images, key=lambda r: (0 if r["id"] in selected_ids else 1, str(r["created_at"] or ""), r["id"]))
    card_images: set[str] = {
        r["card_id"] for r in images if r["card_id"] and r["card_id"] in card_by_id
    }
    for img in images:
        links = [r["segment_id"] for r in conn.execute(
            "SELECT segment_id FROM keyframe_links WHERE keyframe_id=?", (img["id"],)
        ).fetchall()]
        # existing card link is authoritative
        if img["card_id"]:
            card = card_by_id.get(img["card_id"])
            if card is None:
                # dangling card id: create a standalone card to preserve the image
                cid = new_id("c")
                conn.execute(
                    "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (cid, pid, links[0] if links else None, str(img["prompt_text"] or CARD_TITLE_FALLBACK)[:60],
                     str(img["prompt_text"] or ""), store._dump([]),
                     store._dump({}), int((links and 1) or 0), now, now),
                )
                card_by_id[cid] = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
                card = card_by_id[cid]
                conn.execute("UPDATE keyframes SET card_id=? WHERE id=?", (cid, img["id"]))
                card_images.add(cid)
                _set_cards_cleared(conn, links[0] if links else None, False)
            if card["segment_id"]:
                conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (img["id"],))
                conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                             (img["id"], card["segment_id"], 0, "first"))
            continue

        chosen_seg = next((sid for sid in links if selected_by_seg.get(sid) == img["id"]), None)
        if chosen_seg is None and links:
            chosen_seg = links[0]
        if chosen_seg is None:
            # Orphan: not linked, not selected -> archive + remove from visible list.
            _remove_image_row(conn, settings, pid, img, archive=True)
            continue

        card_id = primary_by_seg.get(chosen_seg)
        card = card_by_id.get(card_id) if card_id else None
        if card is None:
            cid = new_id("c")
            conn.execute(
                "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (cid, pid, chosen_seg, str(img["prompt_text"] or CARD_TITLE_FALLBACK)[:60],
                 str(img["prompt_text"] or ""), store._dump([]), store._dump({}), 0, now, now),
            )
            card_by_id[cid] = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
            primary_by_seg[chosen_seg] = cid
            card = card_by_id[cid]
            _set_cards_cleared(conn, chosen_seg, False)
        if card["id"] in card_images:
            # Extra candidate image for the same segment: keep it as its own
            # card (material) so the image count remains honest.
            seg_row = conn.execute("SELECT * FROM segments WHERE id=?", (chosen_seg,)).fetchone()
            cid = new_id("c")
            title = f"{seg_row['code']} · 备选" if seg_row else "备选关键帧"
            idx = int(seg_row["idx"] or 0) if seg_row else 0
            conn.execute(
                "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (cid, pid, chosen_seg, title, str(img["prompt_text"] or ""), store._dump([]),
                 store._dump({}), idx, now, now),
            )
            card_by_id[cid] = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
            card_id = cid
            _set_cards_cleared(conn, chosen_seg, False)
        conn.execute("UPDATE keyframes SET card_id=? WHERE id=?", (card_id, img["id"]))
        card_images.add(card_id)
        conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (img["id"],))
        conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                     (img["id"], chosen_seg, 0, "first"))

    # 3) statuses reflect the real segment selection; stale "selected" flags on
    #    old candidates are corrected here.
    for img in conn.execute("SELECT id FROM keyframes WHERE project_id=?", (pid,)).fetchall():
        conn.execute("UPDATE keyframes SET status=? WHERE id=?",
                     ("selected" if img["id"] in selected_ids else "candidate", img["id"]))
    return created


def ensure_default_card(conn, settings, pid: str, segment_id: str) -> dict:
    """Return the primary card for a segment, creating cards/backfill if needed."""
    row = conn.execute(
        "SELECT * FROM keyframe_cards WHERE project_id=? AND segment_id=? ORDER BY idx, created_at, id LIMIT 1",
        (pid, segment_id),
    ).fetchone()
    if row is not None:
        _set_cards_cleared(conn, segment_id, False)
        return dict(row)
    ensure_cards(conn, settings, pid)
    row = conn.execute(
        "SELECT * FROM keyframe_cards WHERE project_id=? AND segment_id=? ORDER BY idx, created_at, id LIMIT 1",
        (pid, segment_id),
    ).fetchone()
    if row is not None:
        _set_cards_cleared(conn, segment_id, False)
        return dict(row)
    seg = conn.execute("SELECT * FROM segments WHERE id=? AND project_id=?", (segment_id, pid)).fetchone()
    if not seg:
        raise NotFoundError("段", segment_id)
    cid = new_id("c")
    now = now_iso()
    conn.execute(
        "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (cid, pid, segment_id, str(seg["title"] or seg["code"] or CARD_TITLE_FALLBACK),
         "", store._dump([]), store._dump({}), int(seg["idx"] or 0), now, now),
    )
    _set_cards_cleared(conn, segment_id, False)
    return dict(conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone())


# --------------------------------------------------------------------- CRUD
def _validate_segment(conn, pid: str, segment_id: str) -> dict:
    seg = conn.execute(
        "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND s.project_id=?",
        (segment_id, pid),
    ).fetchone()
    if not seg:
        raise NotFoundError("段", segment_id)
    return dict(seg)


def _fallback_image(conn, seg_id: str, exclude_card_id: str | None = None,
                    exclude_image_id: str | None = None) -> str | None:
    rows = conn.execute(
        "SELECT k.id FROM keyframe_cards c JOIN keyframes k ON k.card_id=c.id "
        "WHERE c.segment_id=? AND c.id<>? AND k.id<>? ORDER BY c.idx, c.created_at, k.created_at DESC",
        (seg_id, exclude_card_id or "", exclude_image_id or ""),
    ).fetchall()
    if rows:
        return rows[0]["id"]
    # Legacy rows (created before cards / imported directly) are linked through
    # keyframe_links without a card; keep fallback working for them.
    legacy = conn.execute(
        "SELECT k.id FROM keyframes k JOIN keyframe_links kl ON kl.keyframe_id=k.id "
        "WHERE kl.segment_id=? AND k.id<>? ORDER BY k.version DESC, k.created_at DESC LIMIT 1",
        (seg_id, exclude_image_id or ""),
    ).fetchone()
    return legacy["id"] if legacy else None


def _mark_selected(conn, seg_id: str, image_id: str) -> None:
    old = conn.execute("SELECT selected_keyframe_id, selected_clip_id FROM segments WHERE id=?", (seg_id,)).fetchone()
    if old and old["selected_keyframe_id"] and old["selected_keyframe_id"] != image_id:
        conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (old["selected_keyframe_id"],))
    conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (image_id, seg_id))
    conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (image_id,))
    if old and old["selected_clip_id"]:
        store.mark_segment_stale(conn, seg_id, ["video", "finish"], reason="keyframe changed")


def create_card(conn, settings, pid: str, body: dict) -> dict:
    store.get_project(conn, pid)
    seg_id = str(body.get("segment_id") or "").strip() or None
    seg = _validate_segment(conn, pid, seg_id) if seg_id else None
    title = str(body.get("title") or "").strip()
    if not title:
        title = str((seg or {}).get("title") or (seg or {}).get("code") or CARD_TITLE_FALLBACK)
    prompt = str(body.get("prompt_text") or body.get("prompt") or "")
    refs = body.get("refs") if isinstance(body.get("refs"), list) else []
    params = body.get("params") if isinstance(body.get("params"), dict) else {}
    params = dict(params)
    if "note" in body:
        params["note"] = str(body.get("note") or "")
    idx = body.get("idx")
    if idx is None:
        idx = int((seg or {}).get("idx") or 0)
    now = now_iso()
    cid = new_id("c")
    conn.execute(
        "INSERT INTO keyframe_cards(id,project_id,segment_id,title,prompt_text,refs_json,params_json,idx,created_at,updated_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (cid, pid, seg_id, title, prompt, store._dump(refs), store._dump(params), int(idx), now, now),
    )
    _set_cards_cleared(conn, seg_id, False)
    store._event(conn, pid, "keyframe_card.created", actor="owner",
                 payload={"card_id": cid, "segment_id": seg_id, "title": title})
    row = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
    return card_payload(conn, row)


def update_card(conn, settings, pid: str, cid: str, body: dict, *, actor: str = "owner") -> dict:
    card = conn.execute("SELECT * FROM keyframe_cards WHERE id=? AND project_id=?", (cid, pid)).fetchone()
    if not card:
        raise NotFoundError("关键帧卡片", cid)
    editable = ("title", "prompt_text", "prompt", "note", "segment_id", "refs", "params", "idx", "select")
    if not any(k in body for k in editable):
        raise ValidationError("没有可更新的字段（title / prompt_text / note / segment_id / refs / params / idx / select）",
                              errors=[{"code": "E_VALIDATION", "message": "没有可更新的字段"}])
    new_seg_id: str | None = card["segment_id"]
    if "segment_id" in body:
        new_seg_id = str(body.get("segment_id") or "").strip() or None
        if new_seg_id:
            _validate_segment(conn, pid, new_seg_id)
    image = conn.execute("SELECT * FROM keyframes WHERE card_id=?", (cid,)).fetchone()
    old_seg_id = card["segment_id"]
    moved = new_seg_id != old_seg_id
    select = bool(body.get("select", moved and image is not None))
    now = now_iso()
    with transaction(conn):
        fields: list[str] = []
        vals: list[Any] = []
        if "title" in body:
            title = str(body.get("title") or "").strip() or CARD_TITLE_FALLBACK
            fields.append("title=?"); vals.append(title)
        if "prompt_text" in body or "prompt" in body:
            prompt = str(body.get("prompt_text") if "prompt_text" in body else body.get("prompt") or "")
            fields.append("prompt_text=?"); vals.append(prompt)
            # The card prompt is material for the NEXT generation; keep the
            # generated image's recorded prompt intact (even when material is
            # cleared), so clearing a card never erases the image provenance.
        if "note" in body or "params" in body:
            params = store._json(card["params_json"], {})
            if not isinstance(params, dict):
                params = {}
            if isinstance(body.get("params"), dict):
                params.update(body["params"])
            if "note" in body:
                params["note"] = str(body.get("note") or "")
            fields.append("params_json=?"); vals.append(store._dump(params))
        if "refs" in body:
            refs = body.get("refs") if isinstance(body.get("refs"), list) else []
            fields.append("refs_json=?"); vals.append(store._dump(refs))
        if "idx" in body and body.get("idx") is not None:
            fields.append("idx=?"); vals.append(int(body["idx"]))
        if moved:
            fields.append("segment_id=?"); vals.append(new_seg_id)
        fields.append("updated_at=?"); vals.append(now)
        conn.execute(f"UPDATE keyframe_cards SET {', '.join(fields)} WHERE id=?", (*vals, cid))

        if moved:
            if new_seg_id:
                _set_cards_cleared(conn, new_seg_id, False)
            if image is not None:
                conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (image["id"],))
                if new_seg_id:
                    conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                                 (image["id"], new_seg_id, 0, "first"))
                if old_seg_id:
                    old = conn.execute("SELECT selected_keyframe_id, selected_clip_id FROM segments WHERE id=?", (old_seg_id,)).fetchone()
                    if old and old["selected_keyframe_id"] == image["id"]:
                        fb = _fallback_image(conn, old_seg_id, exclude_card_id=cid, exclude_image_id=image["id"])
                        conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (fb, old_seg_id))
                        if fb:
                            conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (fb,))
                        if old["selected_clip_id"]:
                            store.mark_segment_stale(conn, old_seg_id, ["video", "finish"], reason="keyframe reassigned")
                if select and new_seg_id:
                    _mark_selected(conn, new_seg_id, image["id"])
            # moving an empty card simply relinks the material
        elif select and image is not None:
            if not new_seg_id:
                raise ValidationError("卡片尚未关联到段，无法设为当前", errors=[
                    {"code": "E_VALIDATION", "message": "卡片尚未关联到段"}])
            _mark_selected(conn, new_seg_id, image["id"])

        deletion.bump_project(conn, pid)
        store._event(conn, pid, "keyframe_card.updated", actor=actor,
                     payload={"card_id": cid, "fields": [k for k in editable if k in body],
                              "segment_id": new_seg_id, "select": select})
    row = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (cid,)).fetchone()
    return card_payload(conn, row)


def delete_card(conn, settings, pid: str, cid: str, *, actor: str = "owner") -> dict:
    card = conn.execute("SELECT * FROM keyframe_cards WHERE id=? AND project_id=?", (cid, pid)).fetchone()
    if not card:
        raise NotFoundError("关键帧卡片", cid)
    image = conn.execute("SELECT * FROM keyframes WHERE card_id=?", (cid,)).fetchone()
    seg_id = card["segment_id"]
    selected_segs: list[dict] = []
    replacements: dict[str, str | None] = {}
    if image is not None:
        selected_segs = [dict(r) for r in conn.execute(
            "SELECT id, selected_clip_id FROM segments WHERE project_id=? AND selected_keyframe_id=?", (pid, image["id"])
        ).fetchall()]
        for seg in selected_segs:
            replacements[seg["id"]] = _fallback_image(conn, seg["id"], exclude_card_id=cid, exclude_image_id=image["id"])
    removed_paths: list[Path | None] = []
    with transaction(conn):
        if image is not None:
            path = deletion.safe_project_path(settings, pid, image["image_path"])
            removed_paths.append(path)
            conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (image["id"],))
            conn.execute("DELETE FROM artifacts WHERE project_id=? AND path=?", (pid, str(image["image_path"] or "")))
            conn.execute("DELETE FROM keyframes WHERE id=?", (image["id"],))
            for seg in selected_segs:
                new_kid = replacements.get(seg["id"])
                conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (new_kid, seg["id"]))
                if new_kid:
                    conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (new_kid,))
                if seg["selected_clip_id"]:
                    store.mark_segment_stale(conn, seg["id"], ["video", "finish"], reason="keyframe deleted")
        conn.execute("DELETE FROM keyframe_cards WHERE id=?", (cid,))
        if seg_id:
            remaining = conn.execute(
                "SELECT 1 FROM keyframe_cards WHERE project_id=? AND segment_id=? LIMIT 1",
                (pid, seg_id),
            ).fetchone()
            if remaining is None:
                # Remember that the last card was explicitly deleted; a later
                # list/backfill must not silently recreate an empty card.
                _set_cards_cleared(conn, seg_id, True)
        deletion.bump_project(conn, pid)
        store._event(conn, pid, "keyframe_card.deleted", actor=actor,
                     payload={"card_id": cid, "segment_id": seg_id,
                              "image_id": image["id"] if image is not None else None,
                              "selected_segments": len(selected_segs)})
    removed = deletion.remove_many(removed_paths)
    return {"card_id": cid, "deleted": True, "image_deleted": image is not None,
            "selected_segments": len(selected_segs), **removed}


def delete_image(conn, settings, pid: str, kid: str, *, actor: str = "owner") -> dict:
    """Delete one image under a card; the card itself stays (empty)."""
    image = conn.execute("SELECT * FROM keyframes WHERE id=? AND project_id=?", (kid, pid)).fetchone()
    if not image:
        raise NotFoundError("关键帧", kid)
    card_id = image["card_id"]
    selected_segs = [dict(r) for r in conn.execute(
        "SELECT id, selected_clip_id FROM segments WHERE project_id=? AND selected_keyframe_id=?", (pid, kid)
    ).fetchall()]
    replacements: dict[str, str | None] = {}
    for seg in selected_segs:
        replacements[seg["id"]] = _fallback_image(conn, seg["id"], exclude_card_id=card_id, exclude_image_id=kid)
    path = deletion.safe_project_path(settings, pid, image["image_path"])
    with transaction(conn):
        conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (kid,))
        conn.execute("DELETE FROM artifacts WHERE project_id=? AND path=?", (pid, str(image["image_path"] or "")))
        conn.execute("DELETE FROM keyframes WHERE id=?", (kid,))
        for seg in selected_segs:
            new_kid = replacements.get(seg["id"])
            conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (new_kid, seg["id"]))
            if new_kid:
                conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (new_kid,))
            if seg["selected_clip_id"]:
                store.mark_segment_stale(conn, seg["id"], ["video", "finish"], reason="keyframe deleted")
        deletion.bump_project(conn, pid)
        store._event(conn, pid, "keyframe.deleted", actor=actor,
                     payload={"keyframe_id": kid, "card_id": card_id, "selected_segments": len(selected_segs)})
    removed = deletion.remove_many([path])
    return {"keyframe_id": kid, "card_id": card_id, "deleted": True,
            "selected_segments": len(selected_segs), **removed}


def select_image(conn, settings, pid: str, kid: str, segment_id: str | None = None, *, actor: str = "owner") -> dict:
    image = conn.execute("SELECT * FROM keyframes WHERE id=? AND project_id=?", (kid, pid)).fetchone()
    if not image:
        raise NotFoundError("关键帧", kid)
    card = conn.execute("SELECT * FROM keyframe_cards WHERE id=?", (image["card_id"],)).fetchone() if image["card_id"] else None
    target_seg = segment_id or (card["segment_id"] if card else None)
    if not target_seg:
        links = [r["segment_id"] for r in conn.execute("SELECT segment_id FROM keyframe_links WHERE keyframe_id=?", (kid,)).fetchall()]
        target_seg = links[0] if links else None
    if not target_seg:
        raise ValidationError("关键帧尚未关联到段，无法设为当前", errors=[{"code": "E_VALIDATION", "message": "关键帧尚未关联到段"}])
    _validate_segment(conn, pid, target_seg)
    seg_ids = [target_seg]
    if card is not None and card["segment_id"] != target_seg:
        # Selecting a standalone card for a segment links the card/image to it.
        new_seg = target_seg
        with transaction(conn):
            conn.execute("UPDATE keyframe_cards SET segment_id=?, updated_at=? WHERE id=?", (new_seg, now_iso(), card["id"]))
            conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (kid,))
            conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)", (kid, new_seg, 0, "first"))
            _mark_selected(conn, new_seg, kid)
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "keyframe.selected", actor=actor,
                         payload={"keyframe_id": kid, "card_id": card["id"], "segments": seg_ids})
    else:
        with transaction(conn):
            for sid in seg_ids:
                conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)", (kid, sid, 0, "first"))
                _mark_selected(conn, sid, kid)
            deletion.bump_project(conn, pid)
            store._event(conn, pid, "keyframe.selected", actor=actor,
                         payload={"keyframe_id": kid, "card_id": image["card_id"], "segments": seg_ids})
    return {"keyframe_id": kid, "card_id": image["card_id"], "segments": seg_ids}


__all__ = [
    "ensure_cards", "ensure_default_card", "create_card", "update_card", "delete_card",
    "delete_image", "select_image", "card_payload", "keyframe_payload", "keyframe_links",
]
