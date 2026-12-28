"""Video edit timeline document (kind=edit, scope=ep:<n>).

The edit document is a single-main-video-track timeline::

    {"schema_version": 1, "ep": 1,
     "tracks": [{"id": "v1", "kind": "video", "name": "主视频",
                 "locked": false, "hidden": false,
                 "clips": [{"id": "c_...",
                            "source": {"kind": "clip", "clip_id": "c_...",
                                       "label": "seg001 v1",
                                       "path": "04_clips/seg001_v1.mp4",
                                       "duration": 5.167},
                            "start": 0.0, "in": 0.0, "duration": 5.167}]}],
     "view": {"zoom": 80, "scroll": 0}}

Time values are seconds.  ``start`` is the timeline position, ``in`` the
offset inside the source clip and ``duration`` the length used on the
timeline (also the length consumed from the source).  Gaps are allowed; clips
on the same track must not overlap.

This module owns schema normalisation/validation and the ``ops`` mutations.
Persistence and optimistic concurrency live in :mod:`app.core.creative_docs`.
"""
from __future__ import annotations

import copy
import math
from pathlib import Path
from typing import Any

from app.config import Settings
from app.core import creative_docs
from app.core.creative_docs import scope_for_ep
from app.core.ids import new_id
from app.db.conn import connect
from app.errors import NotFoundError, ValidationError

EPS = 0.01
OVERLAP_EPS = 1e-6
DEFAULT_ZOOM = 80
DEFAULT_SCROLL = 0
DEFAULT_TRACK_ID = "v1"
DEFAULT_TRACK_NAME = "主视频"


# ================================================================ small helpers
def _invalid(message: str, **extra: Any) -> ValidationError:
    err = {"code": "E_VALIDATION", "message": message}
    err.update(extra)
    return ValidationError(message, errors=[err])


def parse_ep(raw: Any, default: int = 1) -> int:
    """Parse an episode number (1-based); ``None``/``""`` fall back to default."""
    if raw is None or raw == "":
        raw = default
    if isinstance(raw, bool):
        raise _invalid(f"ep 必须是正整数：{raw!r}")
    try:
        ep = int(raw)
    except (TypeError, ValueError):
        raise _invalid(f"ep 必须是正整数：{raw!r}")
    if ep < 1:
        raise _invalid(f"ep 必须是正整数：{raw!r}")
    return ep


def parse_base_version(raw: Any) -> int | None:
    """Parse an optional optimistic-concurrency version."""
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool):
        raise _invalid("base_version 必须是整数")
    try:
        version = int(raw)
    except (TypeError, ValueError):
        raise _invalid(f"base_version 必须是整数：{raw!r}")
    if version < 0:
        raise _invalid(f"base_version 不能为负：{raw!r}")
    return version


def _num(value: Any, name: str, *, minimum: float | None = None,
         positive: bool = False) -> float:
    if value is None or isinstance(value, bool):
        raise _invalid(f"{name} 必须是数字")
    try:
        num = float(value)
    except (TypeError, ValueError):
        raise _invalid(f"{name} 必须是数字")
    if not math.isfinite(num):
        raise _invalid(f"{name} 必须是有限数字")
    if positive and num <= 0:
        raise _invalid(f"{name} 必须大于 0")
    if minimum is not None and num < minimum:
        raise _invalid(f"{name} 不能小于 {minimum}")
    return num


def _media_url(pid: str, rel_path: str) -> str:
    return f"/api/media/{pid}/{rel_path}"


def _project_root(st: Settings, pid: str) -> Path:
    return Path(st.projects_dir) / pid


# ================================================================ default doc
def _default_track() -> dict:
    return {
        "id": DEFAULT_TRACK_ID,
        "kind": "video",
        "name": DEFAULT_TRACK_NAME,
        "locked": False,
        "hidden": False,
        "clips": [],
    }


def default_edit_doc(ep: int = 1) -> dict:
    ep = parse_ep(ep)
    return {
        "schema_version": 1,
        "ep": ep,
        "tracks": [_default_track()],
        "view": {"zoom": DEFAULT_ZOOM, "scroll": DEFAULT_SCROLL},
    }


def main_video_track(doc: dict) -> dict | None:
    """First ``kind == "video"`` track (the only track used for rendering)."""
    for track in (doc or {}).get("tracks") or []:
        if isinstance(track, dict) and str(track.get("kind") or "video") == "video":
            return track
    return None


def _ensure_doc_shape(doc: Any, ep: int) -> dict:
    """Lenient top-level shape for reads; never raises for partially written docs."""
    ep = parse_ep(ep)
    out = copy.deepcopy(doc) if isinstance(doc, dict) else {}
    out["schema_version"] = int(out.get("schema_version") or 1)
    out["ep"] = ep
    tracks = out.get("tracks")
    if not isinstance(tracks, list) or not tracks:
        tracks = copy.deepcopy(default_edit_doc(ep)["tracks"])
    elif not any(isinstance(t, dict) and str(t.get("kind") or "video") == "video"
                 for t in tracks):
        tracks = copy.deepcopy(default_edit_doc(ep)["tracks"]) + [
            t for t in tracks if isinstance(t, dict)
        ]
    out["tracks"] = tracks
    view = out.get("view")
    if not isinstance(view, dict):
        view = {}
    view = dict(view)
    view.setdefault("zoom", DEFAULT_ZOOM)
    view.setdefault("scroll", DEFAULT_SCROLL)
    out["view"] = view
    return out


# ================================================================ normalise / validate
def normalize_doc(doc: Any, ep: int) -> dict:
    """Validate structure and fill defaults for a full-document write.

    Raises :class:`ValidationError` (422) on malformed tracks/clips or bad
    numeric fields.  Source files are validated separately by
    :func:`validate_doc`.
    """
    if not isinstance(doc, dict):
        raise _invalid("edit 文档必须是 JSON 对象")
    ep = parse_ep(ep)
    out = copy.deepcopy(doc)
    try:
        out["schema_version"] = int(out.get("schema_version") or 1)
    except (TypeError, ValueError):
        raise _invalid("schema_version 必须是整数")
    out["ep"] = ep
    tracks_raw = out.get("tracks")
    if tracks_raw is None:
        tracks_raw = []
    if not isinstance(tracks_raw, list):
        raise _invalid("tracks 必须是数组")
    if not tracks_raw:
        tracks_raw = [copy.deepcopy(_default_track())]
    tracks: list[dict] = []
    track_ids: set[str] = set()
    clip_ids: set[str] = set()
    for i, track in enumerate(tracks_raw):
        if not isinstance(track, dict):
            raise _invalid(f"tracks[{i}] 必须是对象")
        nt = copy.deepcopy(track)
        tid = str(nt.get("id") or "").strip() or f"v{i + 1}"
        if tid in track_ids:
            raise _invalid(f"轨道 id 重复：{tid}")
        track_ids.add(tid)
        kind = str(nt.get("kind") or "video").strip().lower() or "video"
        nt["id"] = tid
        nt["kind"] = kind
        nt["name"] = str(nt.get("name") or (DEFAULT_TRACK_NAME if kind == "video" else tid))
        nt["locked"] = bool(nt.get("locked", False))
        nt["hidden"] = bool(nt.get("hidden", False))
        clips_raw = nt.get("clips")
        if clips_raw is None:
            clips_raw = []
        if not isinstance(clips_raw, list):
            raise _invalid(f"轨道 {tid} 的 clips 必须是数组")
        clips: list[dict] = []
        for j, clip in enumerate(clips_raw):
            if not isinstance(clip, dict):
                raise _invalid(f"轨道 {tid} clips[{j}] 必须是对象")
            nc = copy.deepcopy(clip)
            cid = str(nc.get("id") or "").strip() or new_id("c")
            if cid in clip_ids:
                raise _invalid(f"片段 id 重复：{cid}")
            clip_ids.add(cid)
            nc["id"] = cid
            src = nc.get("source")
            if not isinstance(src, dict):
                raise _invalid(f"片段 {cid} 缺少 source")
            ns = copy.deepcopy(src)
            ns["kind"] = str(ns.get("kind") or "clip").strip() or "clip"
            if ns.get("path") is not None:
                ns["path"] = str(ns["path"]).strip().replace("\\", "/")
            if ns.get("clip_id") is not None:
                ns["clip_id"] = str(ns["clip_id"])
            if ns.get("label") is not None:
                ns["label"] = str(ns["label"])
            ns["duration"] = _num(ns.get("duration"), f"片段 {cid} source.duration",
                                  positive=True)
            nc["source"] = ns
            nc["start"] = _num(nc.get("start", 0.0), f"片段 {cid} start", minimum=0.0)
            nc["in"] = _num(nc.get("in", 0.0), f"片段 {cid} in", minimum=0.0)
            nc["duration"] = _num(nc.get("duration"), f"片段 {cid} duration", positive=True)
            clips.append(nc)
        nt["clips"] = clips
        tracks.append(nt)
    if not any(t["kind"] == "video" for t in tracks):
        tracks.insert(0, copy.deepcopy(_default_track()))
    out["tracks"] = tracks
    view = out.get("view")
    if view is None:
        view = {}
    if not isinstance(view, dict):
        raise _invalid("view 必须是对象")
    nv = copy.deepcopy(view)
    nv["zoom"] = _num(nv.get("zoom", DEFAULT_ZOOM), "view.zoom", positive=True)
    nv["scroll"] = _num(nv.get("scroll", DEFAULT_SCROLL), "view.scroll")
    out["view"] = nv
    return out


def resolve_project_file(st: Settings, pid: str, raw: Any) -> tuple[Path, str]:
    """Resolve a project-relative (or project-contained absolute) media path.

    Returns ``(absolute_path, project_relative_posix_path)``.  Raises 422 when
    the path escapes the project directory or the file does not exist.
    """
    if not isinstance(raw, str) or not raw.strip():
        raise _invalid("素材路径不能为空")
    root = _project_root(st, pid).resolve()
    p = Path(raw.strip())
    target = p.resolve() if p.is_absolute() else (root / p).resolve()
    try:
        rel = target.relative_to(root).as_posix()
    except ValueError:
        raise _invalid(f"素材路径必须位于项目目录内：{raw}", path=str(raw))
    if not target.is_file():
        raise _invalid(f"素材文件不存在：{rel}", path=str(raw), rel_path=rel)
    return target, rel


def _validate_clip(st: Settings, pid: str, clip: dict) -> dict:
    cid = str(clip.get("id") or "")
    if not cid:
        raise _invalid("片段缺少 id")
    src = clip.get("source")
    if not isinstance(src, dict):
        raise _invalid(f"片段 {cid} 缺少 source")
    src_dur = _num(src.get("duration"), f"片段 {cid} source.duration", positive=True)
    path = src.get("path")
    if not isinstance(path, str) or not path.strip():
        raise _invalid(f"片段 {cid} 缺少 source.path")
    resolve_project_file(st, pid, path)
    start = _num(clip.get("start"), f"片段 {cid} start", minimum=0.0)
    in_val = _num(clip.get("in"), f"片段 {cid} in", minimum=0.0)
    dur = _num(clip.get("duration"), f"片段 {cid} duration", positive=True)
    if in_val + dur > src_dur + EPS:
        raise _invalid(
            f"片段 {cid} 超出源时长：in+duration={in_val + dur:.3f} > source.duration={src_dur:.3f}",
            clip_id=cid, in_=in_val, duration=dur, source_duration=src_dur,
        )
    return clip


def _check_overlap(track: dict) -> None:
    clips = sorted(
        track.get("clips") or [],
        key=lambda c: (float(c.get("start") or 0.0), str(c.get("id") or "")),
    )
    prev_end: float | None = None
    prev_id = ""
    for clip in clips:
        cid = str(clip.get("id") or "")
        start = float(clip.get("start") or 0.0)
        end = start + float(clip.get("duration") or 0.0)
        if prev_end is not None and start < prev_end - OVERLAP_EPS:
            raise _invalid(
                f"轨道 {track.get('id')} 片段重叠：{prev_id} 与 {cid}（{start:.3f}s < {prev_end:.3f}s）",
                track_id=track.get("id"), clip_id=cid, previous_clip_id=prev_id,
            )
        if prev_end is None or end > prev_end:
            prev_end = end
            prev_id = cid


def validate_doc(st: Settings, pid: str, doc: dict) -> None:
    """Validate every track/clip, including source file existence and overlaps."""
    tracks = (doc or {}).get("tracks")
    if not isinstance(tracks, list) or not tracks:
        raise _invalid("文档缺少 tracks")
    seen_tracks: set[str] = set()
    seen_clips: set[str] = set()
    for track in tracks:
        if not isinstance(track, dict):
            raise _invalid("轨道必须是对象")
        tid = str(track.get("id") or "")
        if not tid:
            raise _invalid("轨道缺少 id")
        if tid in seen_tracks:
            raise _invalid(f"轨道 id 重复：{tid}")
        seen_tracks.add(tid)
        clips = track.get("clips")
        if not isinstance(clips, list):
            raise _invalid(f"轨道 {tid} 的 clips 必须是数组")
        for clip in clips:
            if not isinstance(clip, dict):
                raise _invalid(f"轨道 {tid} 的片段必须是对象")
            cid = str(clip.get("id") or "")
            if not cid:
                raise _invalid("片段缺少 id")
            if cid in seen_clips:
                raise _invalid(f"片段 id 重复：{cid}")
            seen_clips.add(cid)
            _validate_clip(st, pid, clip)
        _check_overlap(track)
    view = (doc or {}).get("view")
    if isinstance(view, dict):
        if "zoom" in view:
            _num(view.get("zoom"), "view.zoom", positive=True)
        if "scroll" in view:
            _num(view.get("scroll"), "view.scroll")


# ================================================================ sources
def list_sources(st: Settings, pid: str, ep: int | None = 1) -> dict:
    """Map the project ``clips`` table to edit-timeline source items."""
    conn = connect(st.db_path)
    try:
        if not conn.execute("SELECT 1 FROM projects WHERE id=?", (pid,)).fetchone():
            raise NotFoundError("项目", pid)
        sql = (
            "SELECT c.*, s.code AS seg_code, s.idx AS seg_idx, s.title AS seg_title, "
            "s.selected_clip_id AS seg_selected_clip_id, e.idx AS ep_idx "
            "FROM clips c "
            "LEFT JOIN segments s ON s.id = c.segment_id "
            "LEFT JOIN episodes e ON e.id = s.episode_id "
            "WHERE c.project_id = ?"
        )
        params: list[Any] = [pid]
        if ep is not None:
            sql += " AND e.idx = ?"
            params.append(int(ep))
        sql += " ORDER BY e.idx, s.idx, c.created_at, c.id"
        rows = conn.execute(sql, params).fetchall()
    finally:
        conn.close()

    root = _project_root(st, pid).resolve()
    items: list[dict] = []
    for row in rows:
        raw = row["video_path"]
        rel: str | None = None
        url: str | None = None
        exists = False
        if raw:
            p = Path(str(raw))
            target = p.resolve() if p.is_absolute() else (root / p).resolve()
            try:
                rel = target.relative_to(root).as_posix()
            except ValueError:
                rel = str(raw).replace("\\", "/")
            exists = target.is_file()
            url = _media_url(pid, rel)
        dur = row["duration_sec"]
        width = row["width"]
        height = row["height"]
        # segments.selected_clip_id is the authoritative selection.
        selected = bool(row["seg_selected_clip_id"] == row["id"])
        items.append({
            "id": row["id"],
            "segment_id": row["segment_id"],
            "segment_code": row["seg_code"],
            "segment_title": row["seg_title"],
            "version": int(row["version"]) if row["version"] is not None else 1,
            "video_path": raw,
            "rel_path": rel,
            "url": url,
            "duration_sec": round(float(dur), 3) if dur is not None else None,
            "width": int(width) if width is not None else None,
            "height": int(height) if height is not None else None,
            "selected": selected,
            "created_at": row["created_at"],
            "segment_idx": int(row["seg_idx"]) if row["seg_idx"] is not None else None,
            "exists": exists,
        })
    return {"items": items, "total": len(items)}


# ================================================================ source resolution
def _probe_duration(st: Settings, path: Path) -> float | None:
    try:
        from app.core import finish as finish_mod

        pr = finish_mod.probe_media(st.ffprobe, path)
        dur = float(pr.get("video_duration_sec") or pr.get("duration_sec") or 0.0)
        return dur if dur > 0 else None
    except Exception:  # noqa: BLE001
        return None


def _source_from_clip(st: Settings, pid: str, clip_id: str) -> dict:
    conn = connect(st.db_path)
    try:
        row = conn.execute(
            "SELECT c.*, s.code AS seg_code FROM clips c "
            "LEFT JOIN segments s ON s.id = c.segment_id "
            "WHERE c.id = ? AND c.project_id = ?",
            (clip_id, pid),
        ).fetchone()
    finally:
        conn.close()
    if not row:
        raise _invalid(f"clip 不存在：{clip_id}", clip_id=clip_id)
    raw = row["video_path"]
    if not raw:
        raise _invalid(f"clip 没有视频文件：{clip_id}", clip_id=clip_id)
    target, rel = resolve_project_file(st, pid, raw)
    dur = row["duration_sec"]
    try:
        dur_val = float(dur) if dur is not None else 0.0
    except (TypeError, ValueError):
        dur_val = 0.0
    if dur_val <= 0:
        dur_val = _probe_duration(st, target) or 0.0
    if dur_val <= 0:
        raise _invalid(f"clip 时长无效：{clip_id}", clip_id=clip_id)
    code = row["seg_code"] or "clip"
    version = row["version"] if row["version"] is not None else 1
    return {
        "kind": "clip",
        "clip_id": str(clip_id),
        "label": f"{code} v{version}",
        "path": rel,
        "duration": round(dur_val, 3),
    }


def resolve_source_for_add(st: Settings, pid: str, op: dict) -> dict:
    """Resolve the ``source`` of an ``add_clip`` op from clips table or path."""
    src_in = op.get("source")
    if isinstance(src_in, dict):
        path_raw = src_in.get("path")
        if not path_raw and src_in.get("clip_id"):
            return _source_from_clip(st, pid, str(src_in["clip_id"]))
        if not path_raw:
            raise _invalid("add_clip 的 source 需要 path")
        kind = str(src_in.get("kind") or "clip").strip() or "clip"
        if kind not in ("clip", "video"):
            raise _invalid(f"source.kind 不支持：{kind}")
        target, rel = resolve_project_file(st, pid, str(path_raw))
        dur_raw = src_in.get("duration")
        if dur_raw is None:
            dur_val = _probe_duration(st, target)
            if not dur_val:
                raise _invalid(f"无法探测源时长：{rel}", path=rel)
        else:
            dur_val = _num(dur_raw, "source.duration", positive=True)
        out = {"kind": "clip", "path": rel, "duration": round(float(dur_val), 3)}
        if src_in.get("clip_id") is not None:
            out["clip_id"] = str(src_in["clip_id"])
        label = src_in.get("label")
        if label is not None and str(label).strip():
            out["label"] = str(label).strip()
        return out
    clip_id = op.get("clip_id")
    if clip_id:
        return _source_from_clip(st, pid, str(clip_id))
    raise _invalid("add_clip 需要 clip_id 或 source")


# ================================================================ read / save
def read_edit(st: Settings, pid: str, ep: int = 1) -> dict:
    ep = parse_ep(ep)
    res = creative_docs.read_doc(st, pid, "edit", scope_for_ep(ep), default_edit_doc(ep))
    doc = _ensure_doc_shape(res.get("doc"), ep)
    return {"doc": doc, "version": int(res.get("version") or 0)}


def save_edit(st: Settings, pid: str, ep: int, doc: Any,
              base_version: Any = None) -> dict:
    ep = parse_ep(ep)
    base = parse_base_version(base_version)
    norm = normalize_doc(doc, ep)
    validate_doc(st, pid, norm)
    res = creative_docs.write_doc(st, pid, "edit", scope_for_ep(ep), norm,
                                  base_version=base)
    return {"doc": res["doc"], "version": res["version"]}


# ================================================================ ops
def _get_track(doc: dict, track_id: Any = None) -> dict:
    tracks = doc.get("tracks") or []
    if track_id not in (None, ""):
        tid = str(track_id)
        for track in tracks:
            if isinstance(track, dict) and str(track.get("id")) == tid:
                return track
        raise _invalid(f"轨道不存在：{track_id}", track_id=tid)
    track = main_video_track(doc)
    if track is None:
        raise _invalid("文档没有视频轨")
    return track


def _get_clip(track: dict, clip_id: Any) -> dict:
    cid = str(clip_id or "")
    if not cid:
        raise _invalid("缺少 clip_id")
    for clip in track.get("clips") or []:
        if isinstance(clip, dict) and str(clip.get("id")) == cid:
            return clip
    raise _invalid(f"片段不存在：{cid}（轨道 {track.get('id')}）", clip_id=cid)


def _sort_clips(track: dict) -> None:
    track["clips"] = sorted(
        track.get("clips") or [],
        key=lambda c: (float(c.get("start") or 0.0), str(c.get("id") or "")),
    )


def _apply_op(st: Settings, pid: str, doc: dict, op: dict, created: list[str]) -> None:
    name = str(op.get("op") or "").strip()
    if not name:
        raise _invalid("op 缺少 op 字段")

    if name == "add_clip":
        track = _get_track(doc, op.get("track_id"))
        source = resolve_source_for_add(st, pid, op)
        in_val = _num(op.get("in", 0.0), "in", minimum=0.0)
        if op.get("duration") is not None:
            dur = _num(op.get("duration"), "duration", positive=True)
        else:
            dur = source["duration"] - in_val
            if dur <= 0:
                raise _invalid("片段时长必须大于 0（in 超出源时长）")
        if op.get("start") is not None:
            start = _num(op.get("start"), "start", minimum=0.0)
        else:
            start = max(
                (float(c.get("start") or 0.0) + float(c.get("duration") or 0.0)
                 for c in track.get("clips") or []),
                default=0.0,
            )
        clip = {
            "id": new_id("c"),
            "source": source,
            "start": round(start, 3),
            "in": round(in_val, 3),
            "duration": round(dur, 3),
        }
        _validate_clip(st, pid, clip)
        track.setdefault("clips", []).append(clip)
        _sort_clips(track)
        _check_overlap(track)
        created.append(clip["id"])
        return

    if name == "update_clip":
        track = _get_track(doc, op.get("track_id"))
        clip = _get_clip(track, op.get("clip_id"))
        patch = op.get("patch")
        if patch is None:
            patch = {}
        if not isinstance(patch, dict):
            raise _invalid("update_clip 的 patch 必须是对象")
        for key in ("start", "in", "duration"):
            if key in patch and patch[key] is not None:
                if key == "duration":
                    clip[key] = round(_num(patch[key], key, positive=True), 3)
                else:
                    clip[key] = round(_num(patch[key], key, minimum=0.0), 3)
        _validate_clip(st, pid, clip)
        _sort_clips(track)
        _check_overlap(track)
        return

    if name == "move_clip":
        track = _get_track(doc, op.get("track_id"))
        clip = _get_clip(track, op.get("clip_id"))
        clip["start"] = round(_num(op.get("start"), "start", minimum=0.0), 3)
        _validate_clip(st, pid, clip)
        _sort_clips(track)
        _check_overlap(track)
        return

    if name == "trim_clip":
        track = _get_track(doc, op.get("track_id"))
        clip = _get_clip(track, op.get("clip_id"))
        changed = False
        if op.get("in") is not None:
            clip["in"] = round(_num(op.get("in"), "in", minimum=0.0), 3)
            changed = True
        if op.get("duration") is not None:
            clip["duration"] = round(_num(op.get("duration"), "duration", positive=True), 3)
            changed = True
        if not changed:
            raise _invalid("trim_clip 需要 in 或 duration")
        _validate_clip(st, pid, clip)
        _sort_clips(track)
        _check_overlap(track)
        return

    if name == "split_clip":
        track = _get_track(doc, op.get("track_id"))
        clip = _get_clip(track, op.get("clip_id"))
        at = _num(op.get("at"), "at")
        start = float(clip.get("start") or 0.0)
        end = start + float(clip.get("duration") or 0.0)
        if at <= start + 1e-6 or at >= end - 1e-6:
            raise _invalid(
                f"split_clip 的 at={at:.3f} 必须位于片段内部（{start:.3f}..{end:.3f}）",
                clip_id=clip.get("id"), at=at, start=start, end=end,
            )
        left_dur = at - start
        right_dur = end - at
        if left_dur <= EPS or right_dur <= EPS:
            raise _invalid("split_clip 拆分后的片段时长必须大于 0")
        right = copy.deepcopy(clip)
        right["id"] = new_id("c")
        right["start"] = round(at, 3)
        right["in"] = round(float(clip.get("in") or 0.0) + left_dur, 3)
        right["duration"] = round(right_dur, 3)
        clip["duration"] = round(left_dur, 3)
        _validate_clip(st, pid, clip)
        _validate_clip(st, pid, right)
        track.setdefault("clips", []).append(right)
        _sort_clips(track)
        _check_overlap(track)
        created.append(right["id"])
        return

    if name == "delete_clip":
        track = _get_track(doc, op.get("track_id"))
        cid = str(op.get("clip_id") or "")
        if not cid:
            raise _invalid("缺少 clip_id")
        clips = track.get("clips") or []
        for idx, clip in enumerate(clips):
            if str(clip.get("id")) == cid:
                del clips[idx]
                return
        raise _invalid(f"片段不存在：{cid}（轨道 {track.get('id')}）", clip_id=cid)

    if name == "set_view":
        changed = False
        view = doc.get("view")
        if not isinstance(view, dict):
            view = {"zoom": DEFAULT_ZOOM, "scroll": DEFAULT_SCROLL}
            doc["view"] = view
        if op.get("zoom") is not None:
            view["zoom"] = _num(op.get("zoom"), "zoom", positive=True)
            changed = True
        if op.get("scroll") is not None:
            view["scroll"] = _num(op.get("scroll"), "scroll")
            changed = True
        if not changed:
            raise _invalid("set_view 需要 zoom 或 scroll")
        return

    raise _invalid(f"未知 op：{name}", op=name)


def apply_ops(st: Settings, pid: str, ep: int, ops: Any,
              base_version: Any = None) -> dict:
    """Apply ops atomically; any failing op rolls the whole write back (422)."""
    ep = parse_ep(ep)
    base = parse_base_version(base_version)
    if not isinstance(ops, list) or not ops:
        raise _invalid("ops 必须是非空数组")
    created: list[str] = []

    def mutator(doc: dict) -> dict:
        doc = normalize_doc(doc, ep)
        for i, op in enumerate(ops):
            if not isinstance(op, dict):
                raise _invalid(f"ops[{i}] 必须是对象")
            _apply_op(st, pid, doc, op, created)
        validate_doc(st, pid, doc)
        return doc

    res = creative_docs.update_doc(
        st, pid, "edit", scope_for_ep(ep), default_edit_doc(ep), mutator,
        base_version=base,
    )
    return {"doc": res["doc"], "version": res["version"], "created_ids": created}


__all__ = [
    "DEFAULT_SCROLL", "DEFAULT_TRACK_ID", "DEFAULT_TRACK_NAME", "DEFAULT_ZOOM", "EPS",
    "apply_ops", "default_edit_doc", "list_sources", "main_video_track",
    "normalize_doc", "parse_base_version", "parse_ep", "read_edit",
    "resolve_project_file", "resolve_source_for_add", "save_edit",
    "validate_doc",
]
