"""Per-segment video continuity: use the previous segment's last video frame.

When enabled on a segment, the worker extracts the last frame of the previous
segment's *selected* video at execution time and uses it as:

* ``first_frame`` — this segment's first frame (i2va / fl2va), or
* ``reference``   — this segment's highest-priority reference, Picture 1 (ref2va).

The setting lives in ``segments.meta_json["video_continuity"]``:

    {"enabled": true, "target": "first_frame" | "reference", "updated_at": "..."}

Execution-time resolution is deliberate: a batch/continue run generates
segments in ascending order, so seg002 can use the video seg001 produced earlier
in the same run.
"""
from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any

from app.core import hashing
from app.core.ids import now_iso
from app.errors import ManjuError, ValidationError

META_KEY = "video_continuity"
TARGET_FIRST_FRAME = "first_frame"
TARGET_REFERENCE = "reference"
TARGETS = (TARGET_FIRST_FRAME, TARGET_REFERENCE)
TARGET_LABELS = {
    TARGET_FIRST_FRAME: "本段首帧",
    TARGET_REFERENCE: "最优先参考图（<Picture 1>）",
}
_FRAME_TIMEOUT = 90.0


def _json(value: Any, default: Any) -> Any:
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value or "")
    except (TypeError, ValueError):
        return default


def _segment_meta(segment: dict) -> dict:
    meta = segment.get("meta")
    if isinstance(meta, dict):
        return meta
    meta = _json(segment.get("meta_json"), {})
    return meta if isinstance(meta, dict) else {}


def normalize_target(value: Any) -> str:
    raw = str(value or "").strip().lower()
    if raw in ("", "off", "none", "false", "0", "关闭"):
        return ""
    if raw in ("auto", "自动"):
        return "auto"
    if raw in (TARGET_FIRST_FRAME, "first", "首帧", "firstframe"):
        return TARGET_FIRST_FRAME
    if raw in (TARGET_REFERENCE, "ref", "reference_first", "ref_first", "最优先参考图", "参考图"):
        return TARGET_REFERENCE
    return raw


def target_label(target: str) -> str:
    return TARGET_LABELS.get(str(target or ""), str(target or ""))


def target_compatible(target: str, mode: str) -> bool:
    mode = str(mode or "ref2va").lower()
    if mode == "ref2va":
        return target == TARGET_REFERENCE
    if mode in ("i2va", "fl2va"):
        return target == TARGET_FIRST_FRAME
    return False


def resolve_target_for_mode(raw_target: Any, mode: str) -> tuple[bool, str]:
    """Parse an update payload → (enabled, explicit target resolved for mode)."""
    mode = str(mode or "ref2va").lower()
    target = normalize_target(raw_target)
    if target == "auto":
        target = TARGET_REFERENCE if mode == "ref2va" else TARGET_FIRST_FRAME
    if target == "":
        return False, ""
    if target not in TARGETS:
        raise ValidationError(
            f"不支持的接上段尾帧目标：{raw_target!r}",
            errors=[{"code": "E_VALIDATION", "message": "target 必须是 first_frame / reference / off"}],
            fix="first_frame=作为本段首帧（i2va/fl2va）；reference=作为最优先参考图（ref2va）；off=关闭",
        )
    return True, target


def parse_update_body(body: dict, mode: str) -> tuple[bool, str]:
    """Parse a PUT/batch update payload into (enabled, resolved target)."""
    body = body if isinstance(body, dict) else {}
    raw_target = None
    target_present = False
    for key in ("target", "target_mode", "mode", "value"):
        if key in body and body[key] is not None:
            raw_target = body[key]
            target_present = True
            break
    enabled_in = body.get("enabled") if "enabled" in body else None
    target_norm = normalize_target(raw_target)
    if target_present and target_norm == "":
        # Explicit off/关闭 wins over enabled:true.
        return False, ""
    enabled = bool(enabled_in) if enabled_in is not None else target_norm not in ("",)
    if not enabled:
        return False, ""
    if target_norm == "auto" or target_norm == "":
        target = TARGET_REFERENCE if str(mode or "").lower() == "ref2va" else TARGET_FIRST_FRAME
    elif target_norm in TARGETS:
        target = target_norm
    else:
        raise ValidationError(
            f"不支持的接上段尾帧目标：{raw_target!r}",
            errors=[{"code": "E_VALIDATION", "message": "target 必须是 first_frame / reference / auto / off"}],
            fix="first_frame=作为本段首帧（i2va/fl2va）；reference=作为最优先参考图（ref2va）；off=关闭",
        )
    return True, target


def mode_for_segment(conn, segment: dict, seg_plan: dict | None = None) -> str:
    if isinstance(seg_plan, dict):
        video = seg_plan.get("video") or {}
        mode = str(seg_plan.get("mode") or video.get("mode") or "").lower()
        if mode in ("ref2va", "i2va", "fl2va"):
            return mode
    mode = str(segment.get("mode") or "ref2va").lower()
    return mode if mode in ("ref2va", "i2va", "fl2va") else "ref2va"


def segment_setting(segment: dict) -> dict:
    """Read the persisted setting from a segment row/dict."""
    meta = _segment_meta(segment)
    raw = meta.get(META_KEY)
    if isinstance(raw, str):
        enabled, target = resolve_target_for_mode(raw, str(segment.get("mode") or "ref2va"))
        return {"enabled": enabled, "target": target, "updated_at": None}
    if not isinstance(raw, dict):
        return {"enabled": False, "target": "", "updated_at": None}
    enabled_in = raw.get("enabled")
    target_raw = raw.get("target") or raw.get("mode") or raw.get("target_mode") or ""
    target_norm = normalize_target(target_raw)
    enabled = bool(enabled_in) if enabled_in is not None else target_norm not in ("", "off", "auto")
    if target_norm == "auto":
        # Legacy "auto" is resolved against the segment's own mode.
        target_norm = TARGET_REFERENCE if str(segment.get("mode") or "ref2va").lower() == "ref2va" else TARGET_FIRST_FRAME
    if not enabled or target_norm not in TARGETS:
        return {"enabled": False, "target": "", "updated_at": raw.get("updated_at")}
    return {"enabled": True, "target": target_norm, "updated_at": raw.get("updated_at")}


def previous_segment(conn, segment: dict) -> dict | None:
    """Nearest existing segment with a smaller idx in the same episode."""
    ep_id = segment.get("episode_id")
    idx = segment.get("idx")
    if not ep_id or idx is None:
        return None
    row = conn.execute(
        "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id "
        "WHERE s.episode_id=? AND s.idx<? ORDER BY s.idx DESC LIMIT 1",
        (ep_id, int(idx)),
    ).fetchone()
    return dict(row) if row else None


def previous_clip(conn, prev_segment: dict | None) -> dict | None:
    if not prev_segment:
        return None
    cid = prev_segment.get("selected_clip_id")
    if not cid:
        return None
    row = conn.execute(
        "SELECT * FROM clips WHERE id=? AND project_id=?",
        (cid, prev_segment.get("project_id")),
    ).fetchone()
    return dict(row) if row else None


def clip_video_path(settings, clip: dict | None) -> Path | None:
    if not clip:
        return None
    raw = str(clip.get("video_path") or "").strip()
    if not raw:
        return None
    path = Path(raw)
    if not path.is_absolute() and settings is not None:
        path = Path(settings.projects_dir) / str(clip.get("project_id") or "") / path
    return path


def continuity_info(conn, segment: dict, mode: str | None = None, *,
                    settings=None, target_keys: set[tuple[int, int]] | None = None) -> dict:
    """Describe the segment's continuity setting + previous-video readiness."""
    mode = str(mode or mode_for_segment(conn, segment)).lower()
    setting = segment_setting(segment)
    enabled = bool(setting["enabled"])
    target = str(setting["target"] or "")
    prev = previous_segment(conn, segment)
    pclip = previous_clip(conn, prev)
    ppath = clip_video_path(settings, pclip) if pclip else None
    ready = bool(ppath is not None and ppath.is_file())
    warnings: list[str] = []
    compatible = True if not enabled else target_compatible(target, mode)
    if enabled:
        if not compatible:
            warnings.append(
                f"当前模式 {mode} 不支持把上一段尾帧作为{target_label(target)}；"
                f"请改为{'最优先参考图' if mode == 'ref2va' else '首帧'}或关闭"
            )
        if prev is None:
            warnings.append("本段是第一段，没有上一段视频")
        elif pclip is None:
            warnings.append(f"上一段 {prev.get('code')} 还没有选中的视频")
        elif not ready:
            warnings.append(f"上一段 {prev.get('code')} 的选中视频文件不存在")
        if prev is not None and pclip is None and target_keys:
            prev_ep = int(prev.get("ep_idx") or segment.get("ep_idx") or 0)
            pkey = (prev_ep, int(prev.get("idx") or 0))
            if pkey in target_keys:
                warnings.append(f"上一段 {prev.get('code')} 将在本批次先生成，生成本段时自动取其尾帧")
    return {
        "enabled": enabled,
        "target": target if enabled else "",
        "target_label": target_label(target) if enabled else "",
        "mode": mode,
        "compatible": compatible,
        "prev_segment_id": prev.get("id") if prev else None,
        "prev_segment_code": prev.get("code") if prev else None,
        "prev_segment_idx": prev.get("idx") if prev else None,
        "prev_segment_ep": int(prev.get("ep_idx") or segment.get("ep_idx") or 0) if prev else None,
        "prev_clip_id": pclip.get("id") if pclip else None,
        "prev_clip_version": pclip.get("version") if pclip else None,
        "prev_clip_sha256": pclip.get("sha256") if pclip else None,
        "prev_video_path": str(ppath) if ppath is not None else None,
        "prev_ready": ready,
        "warnings": warnings,
    }


def validate_setting_for_save(conn, segment: dict, mode: str, *, enabled: bool,
                              target: str, settings=None) -> dict:
    """Validate a user setting change (saving before prev exists is allowed)."""
    if not enabled:
        return {"enabled": False, "target": "", "warnings": []}
    if target not in TARGETS:
        raise ValidationError(
            f"不支持的接上段尾帧目标：{target!r}",
            errors=[{"code": "E_VALIDATION", "message": "target 非法"}],
            fix="first_frame=作为本段首帧；reference=作为最优先参考图；off=关闭",
        )
    if not target_compatible(target, mode):
        fix = (
            "当前模式 ref2va 没有首帧，请选择『最优先参考图』"
            if mode == "ref2va"
            else f"当前模式 {mode} 只使用首帧/尾帧，请选择『作为首帧』"
        )
        raise ValidationError(
            f"当前视频模式 {mode} 不支持把上一段尾帧作为{target_label(target)}",
            errors=[{"code": "E_VALIDATION", "message": "接上段尾帧目标与视频模式不兼容"}],
            fix=fix,
        )
    prev = previous_segment(conn, segment)
    if prev is None:
        raise ValidationError(
            "本段是第一段，没有上一段视频可以接尾帧",
            errors=[{"code": "E_VALIDATION", "message": "第一段不能开启接上段尾帧"}],
            fix="关闭该选项；从第二段开始才可接上一段尾帧",
        )
    pclip = previous_clip(conn, prev)
    ppath = clip_video_path(settings, pclip) if pclip else None
    warnings: list[str] = []
    if pclip is None:
        warnings.append(f"上一段 {prev.get('code')} 还没有选中的视频；生成前需先完成上一段（或同批一起生成）")
    elif ppath is None or not ppath.is_file():
        warnings.append(f"上一段 {prev.get('code')} 的选中视频文件不存在，生成前需重新生成/选择")
    return {"enabled": True, "target": target, "warnings": warnings}


def write_setting(meta: dict, *, enabled: bool, target: str) -> dict:
    """Mutate a segment meta dict in place; returns the removed/old raw value."""
    old = meta.get(META_KEY)
    if enabled:
        meta[META_KEY] = {"enabled": True, "target": target, "updated_at": now_iso()}
    else:
        meta.pop(META_KEY, None)
    return {"old": old, "new": meta.get(META_KEY)}


def settings_equal(a: Any, b: Any) -> bool:
    """Compare two stored continuity settings ignoring updated_at."""
    def _norm(raw: Any) -> tuple:
        if not isinstance(raw, dict):
            if isinstance(raw, str) and raw.strip():
                return (True, normalize_target(raw))
            return (False, "")
        enabled = raw.get("enabled")
        target = normalize_target(raw.get("target") or raw.get("mode") or "")
        if enabled is False or target in ("", "off"):
            return (False, "")
        return (True, target)
    return _norm(a) == _norm(b)


def validate_for_plan(conn, segment: dict, mode: str, *,
                      target_keys: set[tuple[int, int]] | None = None,
                      settings=None) -> dict:
    """Validate continuity before enqueuing video jobs; raises clear 422s."""
    info = continuity_info(conn, segment, mode, settings=settings, target_keys=target_keys)
    if not info["enabled"]:
        return info
    target = info["target"]
    label = target_label(target)
    if not info["compatible"]:
        fix = (
            "当前模式 ref2va 没有首帧，请把该段接上段尾帧目标改为『最优先参考图』，或改用 i2va/fl2va"
            if mode == "ref2va"
            else f"当前模式 {mode} 只使用首帧/尾帧，请把接上段尾帧目标改为『作为首帧』，或改用 ref2va"
        )
        raise ValidationError(
            f"段 {segment.get('code') or segment.get('idx')} 接上段尾帧目标为{label}，与当前视频模式 {mode} 不兼容",
            errors=[{"code": "E_VALIDATION", "message": "接上段尾帧与视频模式不兼容"}],
            fix=fix,
        )
    if info["prev_segment_code"] is None:
        raise ValidationError(
            f"段 {segment.get('code') or segment.get('idx')} 是第一段，没有上一段视频可以接尾帧",
            errors=[{"code": "E_VALIDATION", "message": "第一段不能开启接上段尾帧"}],
            fix="关闭该段的接上段尾帧选项",
        )
    if not info["prev_ready"]:
        prev_idx = info.get("prev_segment_idx")
        prev_code = info.get("prev_segment_code")
        prev_ep = info.get("prev_segment_ep")
        in_batch = bool(
            target_keys and prev_ep is not None
            and (int(prev_ep), int(prev_idx or 0)) in target_keys
        )
        if not in_batch:
            raise ValidationError(
                f"段 {segment.get('code') or segment.get('idx')} 开启了接上段尾帧，但上一段 {prev_code} 还没有可用的选中视频",
                errors=[{"code": "E_VALIDATION", "message": "上一段视频未就绪"}],
                fix="先生成/选中上一段视频，或在同一批里同时选择上一段和本段",
            )
        info["warnings"] = list(info.get("warnings") or []) + [
            f"上一段 {prev_code} 将在本批次先生成，生成本段时自动取其尾帧"
        ]
    return info


def continuity_signature(info: dict) -> str:
    """Stable short hash of the continuity dependency (for seed/idempotency)."""
    if not info or not info.get("enabled"):
        return ""
    raw = {
        "target": info.get("target"),
        "prev_segment_id": info.get("prev_segment_id"),
        "prev_segment_code": info.get("prev_segment_code"),
        "prev_clip_id": info.get("prev_clip_id"),
        "prev_clip_sha256": info.get("prev_clip_sha256"),
        "mode": info.get("mode"),
    }
    return hashing.short_hash(json.dumps(raw, sort_keys=True, ensure_ascii=False), 16)


def extract_last_frame(settings, video_path: str | Path, dest_path: str | Path) -> dict:
    """Extract the last frame of ``video_path`` to a PNG at ``dest_path``."""
    src = Path(video_path)
    dest = Path(dest_path)
    if not src.is_file():
        raise ManjuError(
            "E_CONTINUITY_FRAME",
            f"上一段视频文件不存在：{src}",
            fix="重新生成/选择上一段视频后再重试",
            http_status=422,
        )
    dest.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = str(getattr(settings, "ffmpeg", "") or "ffmpeg")
    tmp = dest.with_name(f".{dest.stem}.{time.time_ns()}.tmp.png")
    attempts = [
        # Fast path: decode the final 0.5s; -update 1 keeps overwriting the
        # output image so the file ends up as the last decoded frame.
        [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-sseof", "-0.5",
         "-i", str(src), "-update", "1", "-q:v", "2", str(tmp)],
        # Fallback: decode the whole (short) clip and keep the final frame.
        [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
         "-i", str(src), "-update", "1", "-q:v", "2", str(tmp)],
    ]
    last_err = ""
    for cmd in attempts:
        try:
            proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True,
                                  timeout=_FRAME_TIMEOUT)
            stderr = (proc.stderr or b"").decode("utf-8", "replace").strip()
            if proc.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
                os.replace(tmp, dest)
                sha = hashing.sha256_file(str(dest))
                return {"frame_path": str(dest), "frame_sha256": sha,
                        "source_video_path": str(src), "warning": None}
            last_err = stderr or f"ffmpeg rc={proc.returncode}"
        except (OSError, subprocess.SubprocessError) as exc:
            last_err = f"{type(exc).__name__}: {exc}"
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
    raise ManjuError(
        "E_CONTINUITY_FRAME",
        f"提取上一段视频尾帧失败：{src.name}（{last_err[:240]}）",
        fix="确认 ffmpeg 可用且上一段视频能正常解码；或关闭接上段尾帧后重试",
        http_status=422,
    )


def apply_at_execution(settings, pid: str, params: dict, *, conn) -> dict:
    """Resolve continuity for one video job and return updated inputs + audit info."""
    refs_in = [str(p) for p in (params.get("refs") or []) if p]
    first_in = params.get("first_frame") or None
    last_in = params.get("last_frame") or None
    result = {
        "refs": refs_in,
        "first_frame": first_in,
        "last_frame": last_in,
        "continuity": {"enabled": False},
        "warnings": [],
    }
    seg_id = str(params.get("segment_id") or "")
    if not seg_id:
        return result
    row = conn.execute("SELECT * FROM segments WHERE id=? AND project_id=?", (seg_id, pid)).fetchone()
    if not row:
        return result
    segment = dict(row)
    mode = str(params.get("mode") or mode_for_segment(conn, segment)).lower()
    if mode not in ("ref2va", "i2va", "fl2va"):
        mode = mode_for_segment(conn, segment)
    info = continuity_info(conn, segment, mode, settings=settings)
    if not info["enabled"]:
        return result
    if not info["compatible"]:
        raise ValidationError(
            f"段 {segment.get('code') or segment.get('idx')} 接上段尾帧目标为{target_label(info['target'])}，"
            f"与视频模式 {mode} 不兼容",
            errors=[{"code": "E_VALIDATION", "message": "接上段尾帧与视频模式不兼容"}],
            fix="调整接上段尾帧目标或视频模式后重跑",
        )
    prev = previous_segment(conn, segment)
    pclip = previous_clip(conn, prev)
    ppath = clip_video_path(settings, pclip) if pclip else None
    if prev is None or pclip is None or ppath is None or not ppath.is_file():
        prev_code = prev.get("code") if prev else "（无）"
        raise ValidationError(
            f"段 {segment.get('code') or segment.get('idx')} 开启了接上段尾帧，但上一段 {prev_code} 没有可用的选中视频",
            errors=[{"code": "E_VALIDATION", "message": "上一段视频未就绪"}],
            fix="先生成/选中上一段视频，或关闭接上段尾帧后重跑",
        )
    root = Path(settings.projects_dir) / pid
    prev_code = str(prev.get("code") or f"seg{prev.get('idx')}")
    clip_tag = str(pclip.get("id") or "clip")[-8:]
    frame_dest = root / "04_clips" / "_continuity" / f"{prev_code}_{clip_tag}_last.png"
    frame = extract_last_frame(settings, ppath, frame_dest)
    target = info["target"]
    continuity = {
        "enabled": True,
        "target": target,
        "target_label": target_label(target),
        "mode": mode,
        "prev_segment_id": prev.get("id"),
        "prev_segment_code": prev_code,
        "prev_segment_idx": prev.get("idx"),
        "prev_segment_ep": prev.get("ep_idx") or segment.get("ep_idx"),
        "prev_clip_id": pclip.get("id"),
        "prev_clip_version": pclip.get("version"),
        "prev_clip_sha256": pclip.get("sha256") or "",
        "prev_video_path": str(ppath),
        "frame_path": frame["frame_path"],
        "frame_sha256": frame["frame_sha256"],
        "applied": True,
        "replaced": target,
    }
    warnings = list(info.get("warnings") or [])
    refs_out = list(refs_in)
    first_out = first_in
    last_out = last_in
    if target == TARGET_FIRST_FRAME:
        if mode not in ("i2va", "fl2va"):
            raise ValidationError("i2va/fl2va 才能将上一段尾帧作为首帧",
                                  errors=[{"code": "E_VALIDATION", "message": "模式不兼容"}])
        orig_first = first_in
        first_out = str(frame_dest)
        if mode == "fl2va":
            # Keep this segment's keyframe as the closing frame: previous end → current keyframe.
            last_out = orig_first or last_in or first_out
            continuity["kept_last_frame"] = last_out
        else:
            last_out = None
        continuity["note"] = (
            "上一段尾帧替换本段首帧" + ("；本段尾帧仍为本段关键帧" if mode == "fl2va" else "")
        )
    else:  # TARGET_REFERENCE
        if mode != "ref2va":
            raise ValidationError("ref2va 才能将上一段尾帧作为最优先参考图",
                                  errors=[{"code": "E_VALIDATION", "message": "模式不兼容"}])
        if refs_out:
            refs_out[0] = str(frame_dest)
        else:
            refs_out = [str(frame_dest)]
        continuity["note"] = "上一段尾帧替换本段第 1 张参考图（<Picture 1>）"
    result.update({
        "refs": refs_out,
        "first_frame": first_out,
        "last_frame": last_out,
        "continuity": continuity,
        "warnings": warnings,
    })
    return result


def mark_dependents_stale(conn, segment_id: str, *, reason: str = "上一段视频变更（接上段尾帧）") -> list[str]:
    """When a segment's selected video changes, mark the next continuity segment stale."""
    row = conn.execute("SELECT * FROM segments WHERE id=?", (segment_id,)).fetchone()
    if not row:
        return []
    seg = dict(row)
    nxt = conn.execute(
        "SELECT * FROM segments WHERE episode_id=? AND idx>? ORDER BY idx ASC LIMIT 1",
        (seg.get("episode_id"), int(seg.get("idx") or 0)),
    ).fetchone()
    if not nxt:
        return []
    nxt_d = dict(nxt)
    setting = segment_setting(nxt_d)
    if not setting["enabled"]:
        return []
    # Only the immediate previous segment's video is the continuity source.
    prev = previous_segment(conn, nxt_d)
    if prev is None or prev.get("id") != seg.get("id"):
        return []
    from app.core import store  # lazy import to avoid store <-> continuity cycle

    stages = ["video"]
    if conn.execute("SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1",
                    (seg.get("project_id"),)).fetchone():
        stages.append("finish")
    store.mark_segment_stale(conn, nxt_d["id"], stages, reason=reason)
    return [nxt_d["id"]]
