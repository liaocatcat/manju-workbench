"""M2 stage planning + execution: assets, keyframes, video.

Planning functions turn an API request into immutable job specs (plan snapshot,
prompt, refs, target paths).  Execution functions build the ComfyUI graph with
the adapters, upload local refs, run it and register artifacts/versions.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
import secrets
import shutil
from pathlib import Path
from typing import Any, Callable

from app.adapters.comfy import ComfyClient, build_graph, validate_graph
from app.adapters.comfy.graphs import (
    build_flux2_t2i, build_h3_image_edit, build_h3_image_t2i, build_h3_refmod_single,
    build_h3_single_video, build_moss_t2i, build_ph3_image_t2i, build_qwen_edit,
    build_qwen_t2i, build_zimage_draft,
)
from app.adapters.comfy.graphs.base import validate_image_refs, validate_picture_refs
from app.config import Settings
from app.core import continuity, deletion, hashing, store, text
from app.core import keyframe_cards as kcards
from app.core import workflow_import as wf_import
from app.core.ids import new_id, now_iso, seg_code, shot_code
from app.db.conn import connect, transaction
from app.errors import ManjuError, NotFoundError, ValidationError
from app.registry.loader import Registry

ASSET_TIMEOUT = 900.0
KEYFRAME_TIMEOUT = 900.0
VIDEO_TIMEOUT = 2400.0

IMAGE_ENGINES = {
    "h3img_t2i", "h3_image_t2i", "h3_image", "ph3_image_t2i", "ph3_t2i",
    "qwen_t2i", "qw_t2i", "moss_t2i", "zimage_draft", "zimage_t2i", "flux2_t2i",
}
EDIT_IMAGE_ENGINES = {"h3img_edit", "h3_image_edit", "qwen_edit", "qw_edit"}
ASSET_IMAGE_ENGINES = IMAGE_ENGINES | EDIT_IMAGE_ENGINES
H3_T2I_ENGINES = {"h3img_t2i", "h3_image_t2i", "h3_image"}
QWEN_T2I_ENGINES = {"qwen_t2i", "qw_t2i"}
_SAFE_RE = re.compile(r'[\\/:*?"<>|\s]+')


class JobCancelled(Exception):
    """Raised when a job's cancel_requested_at was set while it was running."""


def _err(code: str, message: str, fix: str = "", *, http: int = 422, details: dict | None = None):
    raise ManjuError(code, message, fix=fix, http_status=http, details=details or {})


def _safe(name: str) -> str:
    out = _SAFE_RE.sub("_", str(name or "item")).strip("._")
    return out[:60] or "item"


def _seed_for(*parts: Any) -> int:
    h = hashing.short_hash("|".join(str(p) for p in parts), 8)
    return int(h, 16) % 2_147_483_647 or 1


def _sha_file(path: str | Path) -> str | None:
    p = Path(path)
    if not p.is_file():
        return None
    return hashing.sha256_file(str(p))


def _project_root(settings: Settings, pid: str) -> Path:
    return settings.projects_dir / pid


def _prompt_for_asset(asset: dict, meta: dict, kind: str, role: str) -> str:
    for key in ("visual", "prompt", "desc", "description", "summary"):
        v = meta.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return f"{asset.get('name') or kind}，{role}，电影感设定图，干净背景，高质量。"


def _default_role(kind: str) -> str:
    return {"env": "landscape", "char": "portrait", "prop": "portrait"}.get(kind, "portrait")


# --------------------------------------------------------- keyframe refs/prompt
# Qwen/H3 image edit sometimes interprets a multi-event shot description (or a
# pile of unrelated character references) as a storyboard and returns a vertical
# triptych. Auto-derived keyframe prompts therefore get an explicit single-frame
# output spec; explicitly edited prompts are treated as FINAL and sent verbatim.
KEYFRAME_SINGLE_FRAME_MARKER = "【单帧输出】"
KEYFRAME_SINGLE_FRAME_PREFIX = "【单帧画面】只生成一张完整单幅画面，只表现一个镜头/一个瞬间；禁止分镜、多格、三联画、上下拼接、拼图、分屏。\n"
KEYFRAME_SINGLE_FRAME_GUARD = (
    "\n\n【单帧输出】只输出一张完整画面（single image, single frame, one continuous scene），只表现一个瞬间；"
    "禁止分镜、多格漫画、三格/三联画、上下拼接、拼图、分屏、多画面排版、时间序列、边框/分格线/黑边、文字、字幕、水印。"
    "即使描述中有连续动作（如“连斩三刀”），也只画一个代表性的定格瞬间，不要拆成多格；"
    "参考图只用于角色与场景一致性，不要排成设定集或拼图。"
    "No multi-panel, no split screen, no collage, no triptych, no storyboard, no comic panels, no grid, no border, no text, no watermark."
)
KEYFRAME_CLOSEUP_WORDS = (
    "特写", "近景", "面部", "眼神", "瞳孔", "眼睛", "遮面", "面具", "动物", "强锁", "半身", "头像",
    "close-up", "closeup", "portrait",
)
KEYFRAME_WIDE_WORDS = (
    "全景", "远景", "中景", "群像", "对峙", "背影", "并肩", "wide", "medium", "group",
)


def _append_keyframe_single_frame_guard(prompt: str) -> str:
    text = str(prompt or "").strip()
    if KEYFRAME_SINGLE_FRAME_MARKER in text:
        return text
    return f"{KEYFRAME_SINGLE_FRAME_PREFIX}{text}{KEYFRAME_SINGLE_FRAME_GUARD}"


def _keyframe_auto_base_prompt(segment: dict, seg: int) -> str:
    title = segment.get("title") or f"第{seg}段"
    notes = str(segment.get("notes") or "").strip().rstrip("。；; \t\r\n")
    return f"{title}。{notes + '。' if notes else ''}关键帧首帧画面，保持人物身份、服装与场景一致，电影感构图。"


def _keyframe_placeholder_style(engine: str, workflow: dict | None) -> str:
    """Which image-tag spelling the current image model expects.

    Qwen edit prompts use ``<imageN>``; H3 image edit uses ``<Picture N>``.
    Custom workflows are inferred from their graph classes (default H3 spelling).
    """
    eng = str(engine or "").lower()
    if eng in ("qwen_edit", "qw_edit"):
        return "qwen"
    if eng in ("h3img_edit", "h3_image_edit", "h3img_t2i", "h3_image_t2i"):
        return "h3"
    if workflow:
        graph = workflow.get("graph") or {}
        classes = " ".join(
            str((n or {}).get("class_type") or "") for n in graph.values() if isinstance(n, dict)
        )
        if "TextEncodeQwenImage21" in classes or "QwenImage" in classes:
            return "qwen"
        return "h3"
    return "h3" if "h3" in eng else "qwen"


def _keyframe_placeholder_token(style: str, order: int) -> str:
    return f"<image{order}>" if style == "qwen" else f"<Picture {order}>"


def _keyframe_auto_final_prompt(segment: dict, seg: int, *, engine: str, image_mode: str,
                                refs_assets: list[dict], workflow: dict | None,
                                workflow_images: list[dict]) -> str:
    """Final prompt for an un-edited (auto) keyframe.

    Edited/explicit prompts are treated as final and never passed through here.
    """
    prompt = _append_keyframe_single_frame_guard(_keyframe_auto_base_prompt(segment, seg))
    if image_mode != "i2i" or not refs_assets:
        return prompt
    low = prompt.lower()
    style = _keyframe_placeholder_style(engine, workflow)
    token1 = _keyframe_placeholder_token(style, 1)
    if workflow:
        if "<image" not in low and "<picture" not in low:
            prompt = f"{token1} 作为画面参考。" + prompt
    elif style == "h3":
        if "<picture" not in low:
            prompt = f"{token1} 作为被编辑底图。" + prompt
    else:
        if "<image1>" not in low and "<image 1>" not in low:
            prompt = f"{token1} 作为画面参考。" + prompt
    return prompt


def _validate_keyframe_final_prompt(prompt: str, *, engine: str, refs_count: int,
                                    workflow: dict | None, ep: int | None = None,
                                    seg: int | None = None) -> None:
    """Validate an explicitly edited (final) prompt against its refs/model tags."""
    if workflow or not prompt:
        return
    prefix = f"段 {ep}-{seg} 的 " if ep is not None else ""
    if engine in ("h3img_edit", "h3_image_edit"):
        pinfo = validate_picture_refs(prompt, refs_count)
        if 1 not in pinfo["tags"]:
            _err(
                "E_VALIDATION",
                f"{prefix}H3 关键帧提示词缺少 <Picture 1>",
                "在提示词编辑器的参考图列表点击「插入 <Picture 1>」，或在正文写明 <Picture 1>（被编辑底图）",
            )
    elif engine in ("qwen_edit", "qw_edit"):
        validate_image_refs(prompt, refs_count)


def _asset_name_matches(name: str, text: str, *, env: bool = False) -> bool:
    name = str(name or "").strip()
    if not name or not text:
        return False
    if name in text:
        return True
    # Environment assets often have a long formal name while the segment notes
    # use a shorter place name (e.g. "将作监废营" vs "废营").
    if env and len(name) >= 3:
        for i in range(len(name) - 1):
            token = name[i:i + 2]
            if token and token in text:
                return True
    return False


def _keyframe_match_text(segment: dict, prompt: str, meta: dict | None = None) -> str:
    """Visual text only: dialogue/speaker is voice-over and must not drag an
    off-screen character into the reference images (e.g. a mecha action shot)."""
    meta = meta if isinstance(meta, dict) else {}
    parts: list[str] = [
        str(segment.get("title") or ""),
        str(segment.get("notes") or ""),
        str(prompt or ""),
        str(meta.get("keyframe_prompt") or ""),
    ]
    return " ".join(p for p in parts if p)


def _keyframe_framing(text: str) -> tuple[bool, bool]:
    closeup = any(w in text for w in KEYFRAME_CLOSEUP_WORDS)
    wide = any(w in text for w in KEYFRAME_WIDE_WORDS)
    return closeup, wide


def _primary_closeup_char(text: str, chars: list[dict], meta: dict | None = None) -> dict | None:
    if not chars:
        return None
    meta = meta if isinstance(meta, dict) else {}
    speaker = str(meta.get("speaker") or meta.get("who") or "").strip()
    if speaker:
        for ch in chars:
            name = str(ch.get("name") or "")
            if name and (name in speaker or speaker in name):
                return ch
    positions = [text.find(w) for w in KEYFRAME_CLOSEUP_WORDS if w in text]
    kw_pos = min(positions) if positions else -1
    best: tuple[int, dict] | None = None
    for ch in chars:
        name = str(ch.get("name") or "")
        if not name:
            continue
        if kw_pos >= 0:
            before = text.rfind(name, 0, kw_pos)
            if before >= 0:
                distance = kw_pos - (before + len(name))
            else:
                after = text.find(name, kw_pos)
                distance = (after - kw_pos) if after >= 0 else 10 ** 6
        else:
            pos = text.find(name)
            distance = pos if pos >= 0 else 10 ** 6
        if best is None or distance < best[0]:
            best = (distance, ch)
    return best[1] if best else chars[0]


def _select_keyframe_refs(
    assets: list[dict],
    text: str,
    *,
    chars_max: int = 4,
    refs_max: int = 9,
    meta: dict | None = None,
) -> tuple[list[dict], str]:
    """Pick only the assets relevant to this shot and choose the base role.

    A whole-project asset dump (all characters even when absent from the shot)
    makes image-edit models compose multiple characters / panels. Restrict refs
    by names present in the shot text; keep env for wide/medium shots and one
    primary character for close-ups; cap chars at recipe ``chars_max``.
    """
    envs = [a for a in assets if str(a.get("kind") or "") == "env"]
    chars = [a for a in assets if str(a.get("kind") or "") == "char"]
    props = [a for a in assets if str(a.get("kind") or "") not in ("env", "char")]
    matched_env = [a for a in envs if _asset_name_matches(a.get("name") or "", text, env=True)]
    matched_chars = [a for a in chars if _asset_name_matches(a.get("name") or "", text)]
    matched_props = [a for a in props if _asset_name_matches(a.get("name") or "", text)]
    closeup, wide = _keyframe_framing(text)
    if not matched_env and envs and not closeup:
        # Non-closeup shots benefit from the selected environment board even
        # when the shot text does not spell out the asset's formal place name.
        matched_env = envs[:1]
    if closeup and not wide and matched_chars:
        primary = _primary_closeup_char(text, matched_chars, meta)
        ordered = ([primary] if primary else []) + matched_env[:1] + matched_props
        return _dedupe_refs(ordered, refs_max), "character_sheet"
    chars_order = matched_chars[:max(0, int(chars_max))]
    ordered = matched_env[:1] + chars_order + matched_props
    if not ordered:
        ordered = envs[:1] + chars[:1]
    base_role = (
        "scene_board" if (matched_env or envs)
        else ("character_sheet" if (matched_chars or chars) else "t2i_fallback")
    )
    return _dedupe_refs(ordered, refs_max), base_role


def _dedupe_refs(assets: list[dict], refs_max: int) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for a in assets:
        key = str(a.get("path") or a.get("id") or a.get("name") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(a)
        if len(out) >= max(1, int(refs_max)):
            break
    return out


def _base_role_for_refs(assets: list[dict]) -> str:
    if not assets:
        return "t2i_fallback"
    kind = str(assets[0].get("kind") or "")
    if kind == "env":
        return "scene_board"
    if kind == "char":
        return "character_sheet"
    return "scene_board"


def _resolve_explicit_keyframe_refs(all_assets: list[dict], ids: list[str], refs_max: int) -> list[dict]:
    by_id = {str(a.get("id") or ""): a for a in all_assets if a.get("id")}
    from_ids: list[dict] = []
    missing: list[str] = []
    for raw in ids:
        aid = str(raw).strip()
        if not aid:
            continue
        if aid in by_id:
            from_ids.append(by_id[aid])
        else:
            missing.append(aid)
    if missing:
        _err(
            "E_VALIDATION",
            f"关键帧参考图不可用：{', '.join(missing)}",
            "请先在资产页为对应资产生成/选定版本，或在「参考图」弹窗中取消勾选",
        )
    # Keep the user's selection order: the first asset is image_1/base.
    return _dedupe_refs(from_ids, refs_max)


def _size_for_role(image: dict, kind: str, role: str) -> list[int]:
    sizes = image.get("sizes") or {}
    candidates = [role]
    if kind == "env":
        candidates += ["horizontal", "landscape", "portrait"]
    elif kind in ("char", "prop"):
        candidates += ["portrait", "horizontal", "landscape"]
    for c in candidates:
        v = sizes.get(c)
        if isinstance(v, (list, tuple)) and len(v) == 2:
            return [int(v[0]), int(v[1])]
    base = image.get("size")
    if isinstance(base, (list, tuple)) and len(base) == 2:
        return [int(base[0]), int(base[1])]
    return [1088, 1920]


def _edit_engine_for_image(image: dict) -> str | None:
    """Pick an edit engine that shares the image recipe's base/CLIP/VAE."""
    engine = str(image.get("engine") or image.get("builder") or "")
    base = str(image.get("base") or "").lower()
    if engine in ("qwen_edit", "qw_edit"):
        return "qwen_edit"
    if engine in ("h3img_edit", "h3_image_edit"):
        return "h3img_edit"
    if engine in H3_T2I_ENGINES:
        # p-h3 is explicitly banned from the edit track (C23).
        if "p-h3" in base or "ph3" in base:
            return None
        return "h3img_edit"
    if engine in QWEN_T2I_ENGINES:
        return "qwen_edit"
    return None


def _image_key_num(key: Any) -> int:
    m = re.search(r"(\d+)$", str(key or ""))
    return int(m.group(1)) if m else 9999


def _workflow_image_bindings(workflow: dict) -> list[dict]:
    bindings = [
        b for b in (workflow.get("bindings") or [])
        if isinstance(b, dict) and str(b.get("key") or "").startswith("image_")
    ]
    bindings.sort(key=lambda b: _image_key_num(b.get("key")))
    return bindings


def _load_image_workflow(settings: Settings, workflow_id: str) -> dict:
    workflow = wf_import.get_workflow(settings.data_dir, workflow_id)
    kind = str(workflow.get("kind") or "")
    if kind != "image":
        _err("E_VALIDATION", f"工作流 {workflow.get('name') or workflow_id} 不是图片工作流（kind={kind or '?'}）",
             "只能为资产/关键帧选择图片工作流（kind=image）")
    return workflow


def _workflow_sha(workflow: dict) -> str:
    return hashing.short_hash(hashing.canonical({
        "id": workflow.get("id"),
        "graph": workflow.get("graph"),
        "bindings": workflow.get("bindings"),
    }), 16)


def _map_workflow_images(workflow: dict, sources: list[str],
                         explicit: dict[str, Any] | None = None) -> dict[str, str]:
    """Map local reference paths onto the workflow's image_1..N bindings."""
    bindings = _workflow_image_bindings(workflow)
    by_key = {str(b.get("key")): b for b in bindings}
    by_node = {str(b.get("node_id")): str(b.get("key")) for b in bindings}
    mapping: dict[str, str] = {}
    for raw_key, raw_value in (explicit or {}).items():
        key = by_node.get(str(raw_key), str(raw_key))
        if key in by_key and isinstance(raw_value, str) and raw_value.strip():
            mapping[key] = raw_value.strip()
    queue = [str(s) for s in sources if isinstance(s, str) and s.strip()]
    for b in bindings:
        key = str(b.get("key"))
        if key in mapping:
            continue
        if queue:
            mapping[key] = queue.pop(0)
    return mapping


def _validate_workflow_request(workflow: dict, prompt: str, images: dict[str, str],
                               params: dict[str, Any], settings: Settings) -> None:
    """Validate image/workflow bindings before the job is enqueued."""
    wf_import.prepare_run(workflow, {
        "prompt": prompt,
        "images": images,
        "params": params,
    }, home=settings.home)


def _resolve_local_path(settings: Settings, value: Any) -> str | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    p = Path(raw).expanduser()
    if not p.is_absolute():
        p = settings.home / p
    try:
        if p.is_file():
            return str(p.resolve())
    except OSError:
        pass
    return None


def _resolve_local_paths(settings: Settings, values: list[Any], label: str) -> list[str]:
    out: list[str] = []
    for value in values:
        if not isinstance(value, str) or not value.strip():
            continue
        resolved = _resolve_local_path(settings, value)
        if not resolved:
            _err("E_VALIDATION", f"{label}文件不存在：{value}", "请选择项目里已有的图片，或先生成/选定一张图")
        if resolved not in out:
            out.append(resolved)
    return out


def _asset_selected_image(conn, pid: str, asset_id: str) -> str | None:
    row = conn.execute(
        "SELECT av.image_path FROM assets a LEFT JOIN asset_versions av ON av.id=a.selected_version_id "
        "WHERE a.id=? AND a.project_id=?",
        (asset_id, pid),
    ).fetchone()
    if row and row["image_path"] and Path(row["image_path"]).is_file():
        return str(row["image_path"])
    return None


def _asset_source_inputs(settings: Settings, conn, pid: str, asset: dict,
                         target: dict | None, body: dict) -> tuple[list[str], dict[str, str]]:
    """Collect image-to-image sources for one asset.

    * explicit ``images`` mapping wins (workflow binding key → local path);
    * then target ``source_image`` / ``refs`` / body-level source fields;
    * finally the asset's currently selected version image.
    """
    t = target if isinstance(target, dict) else {}
    explicit_raw: dict[str, Any] = {}
    for raw in (t.get("images"), body.get("images")):
        if isinstance(raw, dict):
            for k, v in raw.items():
                if isinstance(v, str) and v.strip():
                    resolved = _resolve_local_path(settings, v)
                    if not resolved:
                        _err("E_VALIDATION", f"参考图文件不存在：{v}", "请选择项目里已有的图片")
                    explicit_raw[str(k)] = resolved
    refs_raw: list[Any] = []
    for key in ("refs", "source_images"):
        value = t.get(key)
        if isinstance(value, (list, tuple)):
            refs_raw.extend(value)
        elif isinstance(value, str):
            refs_raw.append(value)
    for key in ("source_image", "image_path", "ref_image"):
        value = t.get(key)
        if isinstance(value, str):
            refs_raw.append(value)
    if not refs_raw:
        for key in ("source_image", "image_path", "ref_image"):
            value = body.get(key)
            if isinstance(value, str):
                refs_raw.append(value)
    refs = _resolve_local_paths(settings, refs_raw, "参考图")
    if not refs and not explicit_raw:
        selected = _asset_selected_image(conn, pid, asset["id"])
        if selected:
            refs.append(selected)
    return refs, explicit_raw


def _resolve_asset(conn, pid: str, ref: Any) -> dict:
    row = None
    if isinstance(ref, str):
        row = conn.execute("SELECT * FROM assets WHERE project_id=? AND id=?", (pid, ref)).fetchone()
        if not row:
            row = conn.execute("SELECT * FROM assets WHERE project_id=? AND name=?", (pid, ref)).fetchone()
    elif isinstance(ref, dict):
        if ref.get("asset_id"):
            row = conn.execute("SELECT * FROM assets WHERE project_id=? AND id=?", (pid, ref["asset_id"])).fetchone()
        elif ref.get("name"):
            row = conn.execute(
                "SELECT * FROM assets WHERE project_id=? AND kind=? AND name=?",
                (pid, str(ref.get("kind") or "char"), str(ref["name"])),
            ).fetchone()
            if not row:
                row = conn.execute("SELECT * FROM assets WHERE project_id=? AND name=?", (pid, str(ref["name"]))).fetchone()
    if not row:
        raise NotFoundError("资产", str(ref))
    d = dict(row)
    d["meta"] = store._json(d.get("meta_json", "{}"), {})
    return d


def _segment_keys(conn, pid: str, body: dict) -> list[dict]:
    keys = store._all_segment_keys(conn, pid)
    ep = body.get("ep")
    if ep is not None:
        keys = [k for k in keys if k["ep"] == int(ep)]
    # explicit ids / codes / indexes (UI sends segment_ids + segments codes)
    ids = body.get("segment_ids")
    if ids:
        rows = conn.execute(
            "SELECT s.id, s.idx AS seg, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.project_id=?",
            (pid,),
        ).fetchall()
        wanted = {(int(r["ep"]), int(r["seg"])) for r in rows if r["id"] in set(str(x) for x in ids)}
        keys = [k for k in keys if (k["ep"], k["seg"]) in wanted]
    codes = body.get("segments")
    if codes:
        rows = conn.execute(
            "SELECT s.code, s.idx AS seg, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.project_id=?",
            (pid,),
        ).fetchall()
        by_code = {str(r["code"]): (int(r["ep"]), int(r["seg"])) for r in rows}
        wanted = set()
        for c in codes:
            if str(c) in by_code:
                wanted.add(by_code[str(c)])
            elif str(c).isdigit():
                wanted.add((int(ep or 1), int(c)))
        keys = [k for k in keys if (k["ep"], k["seg"]) in wanted]
    segs = body.get("segs")
    if segs:
        rows = conn.execute(
            "SELECT s.code, s.idx AS seg, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.project_id=?",
            (pid,),
        ).fetchall()
        by_code = {str(r["code"]): (int(r["ep"]), int(r["seg"])) for r in rows}
        wanted: set[tuple[int, int]] = set()
        for s in segs:
            if isinstance(s, dict):
                if s.get("code"):
                    wanted.add(by_code.get(str(s["code"]), (int(ep or 1), int(s.get("seg") or 1))))
                else:
                    wanted.add((int(s.get("ep") or ep or 1), int(s.get("seg") or s.get("idx") or 1)))
            elif isinstance(s, str) and s in by_code:
                wanted.add(by_code[s])
            else:
                wanted.add((int(ep or 1), int(s)))
        keys = [k for k in keys if (k["ep"], k["seg"]) in wanted]
    return keys


def _segment_media(conn, pid: str, segment: dict) -> dict:
    """Resolve selected keyframe + selected asset image paths for a segment."""
    kf_path = None
    kf_id = segment.get("selected_keyframe_id")
    if kf_id:
        row = conn.execute("SELECT image_path, sha256 FROM keyframes WHERE id=?", (kf_id,)).fetchone()
        if row and row["image_path"] and Path(row["image_path"]).is_file():
            kf_path = row["image_path"]
    rows = conn.execute(
        "SELECT a.id, a.kind, a.name, a.role, a.meta_json, av.image_path, av.sha256 FROM assets a "
        "LEFT JOIN asset_versions av ON av.id=a.selected_version_id "
        "WHERE a.project_id=? ORDER BY CASE a.kind WHEN 'env' THEN 0 WHEN 'char' THEN 1 ELSE 2 END, a.name",
        (pid,),
    ).fetchall()
    assets: list[dict] = []
    for r in rows:
        if r["image_path"] and Path(r["image_path"]).is_file():
            meta = store._json(r["meta_json"], {})
            meta = meta if isinstance(meta, dict) else {}
            visual = ""
            for key in ("visual", "desc", "description", "summary"):
                val = meta.get(key)
                if isinstance(val, str) and val.strip():
                    visual = val.strip()
                    break
            assets.append({"id": r["id"], "kind": r["kind"], "name": r["name"], "role": r["role"],
                           "path": r["image_path"], "sha256": r["sha256"], "visual": visual,
                           "meta": meta})
    asset_sha = hashing.short_hash("|".join(a["sha256"] or "" for a in assets), 16) if assets else ""
    return {"keyframe": kf_path, "keyframe_sha": _sha_file(kf_path) if kf_path else "",
            "assets": assets, "asset_sha": asset_sha}


# ------------------------------------------------------------ video refs
VIDEO_KEYFRAME_TOKEN = "__keyframe__"
VIDEO_REFS_MAX = 9


def _video_mode_of(seg_plan: dict) -> str:
    video = seg_plan.get("video") or {}
    mode = str(seg_plan.get("mode") or video.get("mode") or "ref2va").lower()
    return mode if mode in ("ref2va", "i2va", "fl2va") else "ref2va"


def _video_keyframe_item(conn, pid: str, segment: dict) -> dict | None:
    kf_id = segment.get("selected_keyframe_id")
    if not kf_id:
        return None
    row = conn.execute(
        "SELECT id, image_path, sha256, prompt_text FROM keyframes WHERE id=? AND project_id=?",
        (kf_id, pid),
    ).fetchone()
    if not row or not row["image_path"] or not Path(row["image_path"]).is_file():
        return None
    return {
        "token": VIDEO_KEYFRAME_TOKEN, "id": row["id"], "kind": "keyframe",
        "name": "首帧/关键帧", "role": "keyframe", "path": row["image_path"],
        "sha256": row["sha256"], "visual": str(row["prompt_text"] or "")[:200],
        "is_keyframe": True,
    }


def _video_auto_refs(media: dict, mode: str, keyframe: dict | None) -> list[dict]:
    """Auto video inputs: all selected assets (env → char → prop) for ref2va.

    This matches production prompts that reference every selected asset
    (e.g. Picture 6 = 5th character, Picture 7 = prop).  The owner can narrow
    or reorder the list via the per-segment video reference picker; props and
    extra characters are included by default so no referenced image is missing.
    """
    if mode in ("i2va", "fl2va"):
        return [keyframe] if keyframe else []
    refs = list(media["assets"])
    if not refs and keyframe:
        refs = [keyframe]
    return refs


def _video_effective_refs(conn, pid: str, segment: dict, seg_plan: dict) -> dict:
    """Resolve video reference inputs (auto or per-segment explicit order).

    ``meta.video_refs`` stores ordered tokens: asset ids and/or
    ``__keyframe__``.  Empty/absent means auto.  i2va/fl2va always use the
    selected keyframe as first/last frame (custom refs do not apply).
    """
    meta = store._json(segment.get("meta_json", "{}"), {})
    if not isinstance(meta, dict):
        meta = {}
    mode = _video_mode_of(seg_plan)
    media = _segment_media(conn, pid, segment)
    kf = _video_keyframe_item(conn, pid, segment)

    def _norm(item: dict) -> dict:
        return {**item, "token": item.get("token") or item.get("id") or VIDEO_KEYFRAME_TOKEN,
                "is_keyframe": bool(item.get("is_keyframe") or item.get("kind") == "keyframe")}

    auto = [_norm(x) for x in _video_auto_refs(media, mode, kf)]
    stored = [str(x).strip() for x in (meta.get("video_refs") or []) if isinstance(x, str) and str(x).strip()]
    warnings: list[str] = []
    effective = list(auto)
    explicit = False
    if mode != "ref2va":
        if stored:
            warnings.append(f"当前模式 {mode} 只使用首帧/尾帧；视频参考图自定义仅在 ref2va 生效")
    elif stored:
        by_id = {a["id"]: _norm(a) for a in media["assets"]}
        resolved: list[dict] = []
        seen: set[str] = set()
        for tok in stored:
            item = _norm(kf) if (kf and tok in ("keyframe", VIDEO_KEYFRAME_TOKEN)) else by_id.get(tok)
            if item is None:
                warnings.append(f"参考图不可用：{tok}")
                continue
            key = str(item.get("id") or item.get("token") or "")
            if key in seen:
                continue
            seen.add(key)
            resolved.append(item)
        if resolved:
            effective = resolved
            explicit = True
        else:
            warnings.append("已保存的视频参考图均不可用，已回退自动选择")
    refs_sha = hashing.short_hash(
        "|".join(str(r.get("sha256") or "") for r in effective), 16
    ) if effective else ""
    return {
        "mode": mode, "auto": auto, "stored": stored, "effective": effective,
        "explicit": explicit, "warnings": warnings, "media": media,
        "keyframe": kf, "refs_sha": refs_sha,
    }


def video_ref_options(reg: Registry, settings: Settings, sid: str) -> dict:
    """Picker payload for one segment's video reference inputs.

    Returns every selectable asset image + the selected keyframe, auto defaults,
    explicit saved order, effective order, and the ``<Picture N>`` placeholders
    that the current video prompt should reference.
    """
    conn = connect(settings.db_path)
    try:
        row = conn.execute(
            "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
            (sid,),
        ).fetchone()
        if not row:
            raise NotFoundError("段", sid)
        segment = dict(row)
        pid = str(segment["project_id"])
        ep = int(segment.get("ep_idx") or 1)
        seg = int(segment.get("idx") or 1)
        seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
        resolved = _video_effective_refs(conn, pid, segment, seg_plan)
        mode = resolved["mode"]
        effective = resolved["effective"]
        effective_keys = [str(r.get("id") or r.get("token") or "") for r in effective]
        auto_keys = [str(r.get("id") or r.get("token") or "") for r in resolved["auto"]]
        stored = resolved["stored"]
        cont_info = continuity.continuity_info(conn, segment, mode, settings=settings)
        cont_enabled = bool(cont_info.get("enabled") and cont_info.get("compatible"))
        cont_target = str(cont_info.get("target") or "") if cont_enabled else ""
        cont_prev_code = str(cont_info.get("prev_segment_code") or "")

        items: list[dict] = []
        for a in resolved["media"]["assets"]:
            key = str(a["id"])
            checked = key in effective_keys
            order = (effective_keys.index(key) + 1) if checked else None
            items.append({
                "id": a["id"], "token": a["id"], "kind": a["kind"], "name": a["name"],
                "role": a["role"] or "", "path": a["path"], "visual": a.get("visual") or "",
                "available": True, "selectable": mode == "ref2va", "is_keyframe": False,
                "checked": checked, "order": order,
                "placeholder": f"<Picture {order}>" if order else None,
            })
        kf = resolved["keyframe"]
        if kf is not None:
            key = VIDEO_KEYFRAME_TOKEN
            checked = key in effective_keys
            order = (effective_keys.index(key) + 1) if checked else None
            items.append({
                "id": kf["id"], "token": VIDEO_KEYFRAME_TOKEN, "kind": "keyframe",
                "name": "首帧/关键帧", "role": "first", "path": kf["path"],
                "visual": kf.get("visual") or "", "available": True,
                "selectable": mode == "ref2va", "is_keyframe": True,
                "checked": checked, "order": order,
                "placeholder": f"<Picture {order}>" if order else None,
            })
        placeholders: list[dict] = []
        for i, item in enumerate(effective):
            base = {
                "order": i + 1, "token": item.get("token"), "id": item.get("id"),
                "name": item.get("name"), "kind": item.get("kind"),
                "path": item.get("path"), "is_keyframe": bool(item.get("is_keyframe")),
                "placeholder": f"<Picture {i + 1}>",
            }
            placeholders.append(base)
            if mode == "fl2va" and i == 0:
                # fl2va uses the same keyframe as first + last frame in this pipeline.
                placeholders.append({**base, "order": 2, "placeholder": "<Picture 2>", "is_last": True})
        if cont_enabled:
            prev_label = f"上一段 {cont_prev_code} 尾帧" if cont_prev_code else "上一段尾帧"
            synthetic = {
                "order": 1, "token": "__prev_last_frame__", "id": None,
                "name": prev_label + ("（生成时提取）" if not cont_info.get("prev_ready") else ""),
                "kind": "prev_frame", "path": None, "is_keyframe": False,
                "placeholder": "<Picture 1>", "synthetic": True,
                "source_segment": cont_prev_code or None,
            }
            if cont_target == continuity.TARGET_FIRST_FRAME:
                if mode == "fl2va":
                    kf_item = resolved.get("keyframe") or (effective[0] if effective else None)
                    placeholders = [synthetic]
                    if kf_item is not None:
                        placeholders.append({
                            "order": 2, "token": kf_item.get("token"),
                            "id": kf_item.get("id"), "name": kf_item.get("name") or "首帧/关键帧",
                            "kind": kf_item.get("kind") or "keyframe", "path": kf_item.get("path"),
                            "is_keyframe": True, "placeholder": "<Picture 2>", "is_last": True,
                        })
                else:
                    placeholders = [synthetic]
            elif cont_target == continuity.TARGET_REFERENCE:
                rest = effective[1:] if effective else []
                placeholders = [synthetic]
                for i, item in enumerate(rest, start=2):
                    placeholders.append({
                        "order": i, "token": item.get("token"), "id": item.get("id"),
                        "name": item.get("name"), "kind": item.get("kind"),
                        "path": item.get("path"), "is_keyframe": bool(item.get("is_keyframe")),
                        "placeholder": f"<Picture {i}>",
                    })
        warnings = list(resolved["warnings"]) + (list(cont_info.get("warnings") or []) if cont_info.get("enabled") else [])
        return {
            "segment_id": sid, "project_id": pid, "mode": mode,
            "refs_mode": mode, "max_refs": VIDEO_REFS_MAX,
            "stored_refs": stored, "auto_refs": auto_keys, "effective_refs": effective_keys,
            "explicit": resolved["explicit"], "refs_sha": resolved["refs_sha"],
            "items": items, "placeholders": placeholders, "warnings": warnings,
            "continuity": cont_info,
        }
    finally:
        conn.close()


def save_video_refs(reg: Registry, settings: Settings, sid: str, body: dict, *, actor: str = "owner") -> dict:
    """Save/clear per-segment video reference selection + order."""
    body = body or {}
    conn = connect(settings.db_path, write=True)
    try:
        row = conn.execute(
            "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
            (sid,),
        ).fetchone()
        if not row:
            raise NotFoundError("段", sid)
        segment = dict(row)
        pid = str(segment["project_id"])
        ep = int(segment.get("ep_idx") or 1)
        seg = int(segment.get("idx") or 1)
        seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
        resolved = _video_effective_refs(conn, pid, segment, seg_plan)
        mode = resolved["mode"]
        if body.get("auto") or body.get("reset"):
            tokens: list[str] = []
        else:
            raw = body.get("refs")
            if raw is None:
                raw = body.get("video_refs")
            if raw is None:
                raw = body.get("tokens")
            if raw is None:
                raise ValidationError("缺少 refs（资产 id / __keyframe__ 数组；传空数组或 auto:true 恢复自动）",
                                      errors=[{"code": "E_VALIDATION", "message": "refs 必填"}])
            if not isinstance(raw, list) or any(not isinstance(x, str) for x in raw):
                raise ValidationError("video refs 必须是字符串数组",
                                      errors=[{"code": "E_VALIDATION", "message": "refs 非法"}])
            tokens = []
            for x in raw:
                x = str(x).strip()
                if x and x not in tokens:
                    tokens.append(x)
        if len(tokens) > VIDEO_REFS_MAX:
            raise ValidationError(f"视频参考图最多 {VIDEO_REFS_MAX} 张",
                                  errors=[{"code": "E_VALIDATION", "message": "参考图过多"}])
        if mode != "ref2va":
            if tokens and tokens != [VIDEO_KEYFRAME_TOKEN]:
                raise ValidationError(
                    f"当前视频模式为 {mode}，只使用首帧/尾帧；请到关键帧卡片更换首帧，参考图自定义仅在 ref2va 生效",
                    errors=[{"code": "E_VALIDATION", "message": "该模式不支持自定义参考图"}])
            # i2va/fl2va always resolve from the selected keyframe; no override needed.
            tokens = []
        available = {str(a["id"]) for a in resolved["media"]["assets"]}
        if resolved["keyframe"] is not None:
            available.add(VIDEO_KEYFRAME_TOKEN)
        bad = [t for t in tokens if t not in available and t != "keyframe"]
        if bad:
            raise ValidationError(f"参考图不存在或尚未生成选中版本：{', '.join(bad[:3])}",
                                  errors=[{"code": "E_VALIDATION", "message": "参考图不可用"}],
                                  fix="先在资产页生成并选中版本，或从列表重新勾选")
        tokens = [VIDEO_KEYFRAME_TOKEN if t == "keyframe" else t for t in tokens]
        meta = store._json(segment.get("meta_json", "{}"), {})
        if not isinstance(meta, dict):
            meta = {}
        with transaction(conn):
            if tokens:
                meta["video_refs"] = tokens
            else:
                meta.pop("video_refs", None)
            conn.execute("UPDATE segments SET meta_json=? WHERE id=?", (store._dump(meta), sid))
            deletion.bump_project(conn, pid)
            if segment.get("selected_clip_id"):
                store.mark_segment_stale(conn, sid, ["video", "finish"], reason="video refs changed")
            store._event(conn, pid, "video.refs_updated", actor=actor,
                         payload={"segment_id": sid, "refs": tokens,
                                  "mode": mode, "explicit": bool(tokens)})
        return video_ref_options(reg, settings, sid)
    finally:
        conn.close()


def _continuity_segment_row(conn, sid: str) -> dict:
    row = conn.execute(
        "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
        (sid,),
    ).fetchone()
    if not row:
        raise NotFoundError("段", sid)
    return dict(row)


def save_video_continuity(reg: Registry, settings: Settings, sid: str, body: dict, *,
                          actor: str = "owner") -> dict:
    """Save/clear one segment's "接上一段尾帧" setting (as first frame / Picture 1)."""
    body = body or {}
    conn = connect(settings.db_path, write=True)
    try:
        segment = _continuity_segment_row(conn, sid)
        pid = str(segment["project_id"])
        ep = int(segment.get("ep_idx") or 1)
        seg = int(segment.get("idx") or 1)
        seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
        mode = _video_mode_of(seg_plan)
        enabled, target = continuity.parse_update_body(body, mode)
        check = continuity.validate_setting_for_save(
            conn, segment, mode, enabled=enabled, target=target, settings=settings,
        )
        old_setting = continuity.segment_setting(segment)
        changed = not (
            bool(old_setting["enabled"]) == enabled
            and (not enabled or str(old_setting["target"]) == target)
        )
        if changed:
            meta = store._json(segment.get("meta_json", "{}"), {})
            if not isinstance(meta, dict):
                meta = {}
            continuity.write_setting(meta, enabled=enabled, target=target)
            with transaction(conn):
                conn.execute("UPDATE segments SET meta_json=? WHERE id=?", (store._dump(meta), sid))
                deletion.bump_project(conn, pid)
                if segment.get("selected_clip_id"):
                    stale_stages = ["video"]
                    if conn.execute("SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1",
                                    (pid,)).fetchone():
                        stale_stages.append("finish")
                    store.mark_segment_stale(conn, sid, stale_stages,
                                             reason="video continuity changed")
                store._event(conn, pid, "video.continuity_updated", actor=actor,
                             payload={"segment_id": sid, "enabled": enabled,
                                      "target": target, "mode": mode})
        out = video_ref_options(reg, settings, sid)
        out["changed"] = changed
        out["saved"] = {"enabled": enabled, "target": target}
        merged_warnings: list[str] = []
        for warning in list(out.get("warnings") or []) + list(check.get("warnings") or []):
            if warning and warning not in merged_warnings:
                merged_warnings.append(warning)
        out["warnings"] = merged_warnings
        return out
    finally:
        conn.close()


def batch_video_continuity(reg: Registry, settings: Settings, pid: str, body: dict, *,
                           actor: str = "owner") -> dict:
    """Apply one continuity setting to many segments (auto target resolves per mode)."""
    body = body if isinstance(body, dict) else {}
    raw_ids = body.get("segment_ids") or body.get("ids")
    if not isinstance(raw_ids, list) or not raw_ids:
        raise ValidationError(
            "缺少 segment_ids（要批量设置接上段尾帧的段 id 列表）",
            errors=[{"code": "E_VALIDATION", "message": "segment_ids 必填"}],
            fix="先在视频页勾选段，再批量设置接上段尾帧",
        )
    ids = [str(x).strip() for x in raw_ids if str(x).strip()]
    if not ids:
        raise ValidationError("segment_ids 不能为空")
    raw_target = None
    for key in ("target", "target_mode", "mode", "value"):
        if key in body and body[key] is not None:
            raw_target = body[key]
            break
    if body.get("enabled") is not False and continuity.normalize_target(raw_target) not in ("", "auto", *continuity.TARGETS):
        raise ValidationError(
            f"不支持的接上段尾帧目标：{raw_target!r}",
            errors=[{"code": "E_VALIDATION", "message": "target 必须是 first_frame / reference / auto / off"}],
            fix="first_frame=作为本段首帧（i2va/fl2va）；reference=作为最优先参考图（ref2va）；auto=按各段视频模式自动选择；off=关闭",
        )
    conn = connect(settings.db_path, write=True)
    try:
        store.get_project(conn, pid)
        updated: list[dict] = []
        skipped: list[dict] = []
        failed: list[dict] = []
        seen: set[str] = set()
        for sid in ids:
            if sid in seen:
                continue
            seen.add(sid)
            code = ""
            try:
                row = conn.execute(
                    "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id "
                    "WHERE s.id=? AND s.project_id=?", (sid, pid),
                ).fetchone()
                if not row:
                    skipped.append({"segment_id": sid, "reason": "段不存在或不属于该项目"})
                    continue
                segment = dict(row)
                code = str(segment.get("code") or "")
                ep = int(segment.get("ep_idx") or 1)
                seg = int(segment.get("idx") or 1)
                seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
                mode = _video_mode_of(seg_plan)
                enabled, target = continuity.parse_update_body(body, mode)
                check = continuity.validate_setting_for_save(
                    conn, segment, mode, enabled=enabled, target=target, settings=settings,
                )
                old_setting = continuity.segment_setting(segment)
                changed = not (
                    bool(old_setting["enabled"]) == enabled
                    and (not enabled or str(old_setting["target"]) == target)
                )
                if changed:
                    meta = store._json(segment.get("meta_json", "{}"), {})
                    if not isinstance(meta, dict):
                        meta = {}
                    continuity.write_setting(meta, enabled=enabled, target=target)
                    with transaction(conn):
                        conn.execute("UPDATE segments SET meta_json=? WHERE id=?", (store._dump(meta), sid))
                        deletion.bump_project(conn, pid)
                        if segment.get("selected_clip_id"):
                            stale_stages = ["video"]
                            if conn.execute("SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1",
                                            (pid,)).fetchone():
                                stale_stages.append("finish")
                            store.mark_segment_stale(conn, sid, stale_stages,
                                                     reason="video continuity changed")
                        store._event(conn, pid, "video.continuity_updated", actor=actor,
                                     payload={"segment_id": sid, "enabled": enabled,
                                              "target": target, "mode": mode, "batch": True})
                updated.append({
                    "segment_id": sid, "code": code, "mode": mode,
                    "enabled": enabled, "target": target,
                    "changed": changed, "warnings": list(check.get("warnings") or []),
                })
            except ValidationError as exc:
                skipped.append({"segment_id": sid, "code": code, "reason": exc.message, "fix": exc.fix})
            except Exception as exc:  # noqa: BLE001 - batch reports per-item failures
                failed.append({"segment_id": sid, "code": code, "error": str(exc)})
        return {"updated": updated, "skipped": skipped, "failed": failed, "total": len(seen)}
    finally:
        conn.close()


def _latest_keyframe_prompt(conn, segment: dict) -> tuple[str, dict]:
    """Latest selected/linked keyframe's final prompt + params (for editor prefill)."""
    row = None
    kf_id = segment.get("selected_keyframe_id")
    if kf_id:
        row = conn.execute(
            "SELECT prompt_text, params_json FROM keyframes WHERE id=? AND project_id=?",
            (kf_id, segment.get("project_id")),
        ).fetchone()
    if not row:
        row = conn.execute(
            "SELECT k.prompt_text, k.params_json FROM keyframes k "
            "JOIN keyframe_links kl ON kl.keyframe_id=k.id "
            "WHERE kl.segment_id=? ORDER BY k.created_at DESC, k.version DESC LIMIT 1",
            (segment["id"],),
        ).fetchone()
    if not row:
        return "", {}
    params = store._json(row["params_json"] or "{}", {})
    prompt = str(row["prompt_text"] or "").strip() or str(params.get("prompt") or "").strip()
    return prompt, params


def keyframe_ref_options(reg: Registry, settings: Settings, sid: str, *,
                         mode: str = "auto", workflow_id: str = "", prompt: str = "") -> dict:
    """Picker payload for one segment's keyframe reference inputs.

    Returns all project assets (available or not), the auto-selected defaults,
    any explicitly saved selection, and the effective order (first = image_1 /
    base). The user can override the automatic shot matching per segment.
    ``mode``/``workflow_id`` mirror the current generation settings so the
    "自动默认" shown in the picker matches what a regenerate would actually use.
    """
    conn = connect(settings.db_path)
    try:
        row = conn.execute(
            "SELECT s.*, e.idx AS ep_idx FROM segments s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?",
            (sid,),
        ).fetchone()
        if not row:
            raise NotFoundError("段", sid)
        segment = dict(row)
        pid = str(segment["project_id"])
        ep = int(segment.get("ep_idx") or 1)
        seg = int(segment.get("idx") or 1)
        seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
        kf_recipe = reg.recipe(seg_plan.get("keyframe_recipe")) or {}
        kf = seg_plan.get("keyframe") or {}
        kf_cfg = kf_recipe.get("keyframe") if isinstance(kf_recipe.get("keyframe"), dict) else {}
        engine = str(kf.get("engine") or kf_cfg.get("engine") or "")
        chars_max = int(kf.get("chars_max") or kf_cfg.get("chars_max") or 4)
        refs_max = max(1, int(kf.get("refs_max") or kf_cfg.get("refs_max") or 9))
        media = _segment_media(conn, pid, segment)
        meta = store._json(segment.get("meta_json", "{}"), {})
        auto_base_prompt = _keyframe_auto_base_prompt(segment, seg)
        stored_prompt = str(meta.get("keyframe_prompt") or "").strip()
        base_prompt = str(prompt or "").strip() or stored_prompt or auto_base_prompt
        match_text = _keyframe_match_text(segment, base_prompt, meta)
        mode_raw = str(mode or "auto").strip().lower()
        if mode_raw not in ("auto", "i2i", "t2i"):
            _err("E_VALIDATION", f"不支持的生成方式 {mode_raw!r}", "用 auto / t2i（文生图）/ i2i（图生图）")
        workflow = _load_image_workflow(settings, workflow_id) if str(workflow_id or "").strip() else None
        workflow_images = _workflow_image_bindings(workflow) if workflow else []
        workflow_ref_cap = min(refs_max, len(workflow_images)) if workflow else refs_max
        effective_engine = "workflow" if workflow else engine
        # Mirror plan_keyframe_jobs:
        # - no workflow: shot-matched refs for auto/i2i, none for t2i;
        # - workflow: selected assets in project order, capped to its image_*
        #   slots, only when the mode actually sends references.
        if workflow:
            auto_assets = list(media["assets"][:workflow_ref_cap]) if (workflow_images and mode_raw != "t2i") else []
            auto_role = _base_role_for_refs(auto_assets)
        elif mode_raw != "t2i":
            auto_assets, auto_role = _select_keyframe_refs(
                media["assets"], match_text, chars_max=chars_max, refs_max=refs_max, meta=meta,
            )
        else:
            auto_assets, auto_role = [], "t2i_fallback"
        stored_ids = [str(x).strip() for x in (meta.get("keyframe_refs") or []) if isinstance(x, str) and str(x).strip()]
        effective_assets = list(auto_assets)
        effective_role = auto_role
        warnings: list[str] = []
        if stored_ids:
            # When the current workflow consumes refs, show only the prefix that
            # actually reaches its image_* slots. In t2i mode keep the full saved
            # list so the user can still edit/clear the override.
            explicit_cap = workflow_ref_cap if (workflow and workflow_images and mode_raw != "t2i") else refs_max
            try:
                effective_assets = _resolve_explicit_keyframe_refs(media["assets"], stored_ids, explicit_cap)
                effective_role = _base_role_for_refs(effective_assets)
            except ManjuError as exc:
                warnings.append(f"已保存的参考图不可用，当前显示自动选择：{exc.message}")
        auto_ids = [a["id"] for a in auto_assets]
        effective_ids = [a["id"] for a in effective_assets]
        rows = conn.execute(
            "SELECT a.id, a.kind, a.name, a.role, av.image_path, av.version AS selected_version "
            "FROM assets a LEFT JOIN asset_versions av ON av.id=a.selected_version_id "
            "WHERE a.project_id=? ORDER BY CASE a.kind WHEN 'env' THEN 0 WHEN 'char' THEN 1 ELSE 2 END, a.name",
            (pid,),
        ).fetchall()
        items: list[dict] = []
        for r in rows:
            image_path = r["image_path"]
            available = bool(image_path and Path(image_path).is_file())
            item_id = str(r["id"])
            checked = item_id in effective_ids
            order = (effective_ids.index(item_id) + 1) if checked else None
            items.append({
                "id": item_id,
                "kind": r["kind"],
                "name": r["name"],
                "role": r["role"] or _default_role(r["kind"]),
                "path": image_path if available else None,
                "available": available,
                "selected_version": r["selected_version"],
                "checked": checked,
                "order": order,
                "is_base": order == 1,
            })
        if mode_raw == "t2i":
            refs_mode = "t2i"
        elif workflow:
            refs_mode = "i2i" if workflow_images else "t2i"
        else:
            refs_mode = "i2i" if effective_assets else "t2i"
        refs_for_prompt = effective_assets if (refs_mode == "i2i" and (not workflow or workflow_images)) else []
        refs_sha = (
            hashing.short_hash("|".join(str(a.get("sha256") or "") for a in refs_for_prompt), 16)
            if refs_for_prompt else ""
        )
        placeholder_style = _keyframe_placeholder_style(effective_engine, workflow)
        placeholders = [
            {
                "order": i + 1,
                "asset_id": a["id"],
                "name": a["name"],
                "kind": a["kind"],
                "path": a.get("path"),
                "token": _keyframe_placeholder_token(placeholder_style, i + 1),
            }
            for i, a in enumerate(refs_for_prompt)
        ]
        latest_prompt, latest_params = _latest_keyframe_prompt(conn, segment)
        latest_matches = bool(latest_prompt) and (
            str(latest_params.get("mode") or "") == refs_mode
            and str(latest_params.get("engine") or "") == effective_engine
            and str(latest_params.get("refs_sha") or "") == refs_sha
            and (not workflow or str(latest_params.get("workflow_id") or "") == str(workflow_id or ""))
        )
        unified_prompt = str(prompt or "").strip()
        if unified_prompt:
            prompt_text = unified_prompt
            prompt_source = "unified"
        elif stored_prompt:
            prompt_text = stored_prompt
            prompt_source = "stored"
        elif latest_matches:
            prompt_text = latest_prompt
            prompt_source = "keyframe"
        else:
            prompt_text = _keyframe_auto_final_prompt(
                segment, seg, engine=effective_engine, image_mode=refs_mode,
                refs_assets=refs_for_prompt, workflow=workflow, workflow_images=workflow_images,
            )
            prompt_source = "auto"
        return {
            "segment_id": sid,
            "project_id": pid,
            "stored_refs": stored_ids,
            "auto_refs": auto_ids,
            "effective_refs": effective_ids,
            "base_role": effective_role if effective_ids else "t2i_fallback",
            "auto_base_role": auto_role,
            "mode": mode_raw,
            "refs_mode": refs_mode,
            "engine": effective_engine,
            "placeholder_style": placeholder_style,
            "placeholders": placeholders,
            "prompt": prompt_text,
            "prompt_source": prompt_source,
            "prompt_is_final": True,
            "workflow_id": str(workflow_id or "").strip() or None,
            "workflow_image_slots": len(workflow_images) if workflow else 0,
            "chars_max": chars_max,
            "refs_max": refs_max,
            "items": items,
            "warnings": warnings,
        }
    finally:
        conn.close()


def _check_plan_ready(reg: Registry, plan: dict, pid: str, project: dict) -> None:
    val = plan.get("validation") or {}
    errors = val.get("errors") or []
    if errors:
        raise ValidationError("有效计划校验未通过，无法生成", errors=errors, warns=val.get("warns") or [])
    if str(plan.get("content_rating") or "sfw") in ("adult", "mixed") and not project.get("adult_consent_at"):
        _err("E_CONFIRM_REQUIRED", "18+ 内容需要确认 18+", "传入 adult_consent:{confirmed:true}",
             http=409, details={"reason": "adult_consent"})


# --------------------------------------------------------------------- planning
def plan_asset_jobs(reg: Registry, settings: Settings, pid: str, body: dict) -> tuple[list[dict], dict]:
    body = body or {}
    conn = connect(settings.db_path)
    try:
        project = store.get_project(conn, pid)
        plan = store.resolve_project_plan(reg, conn, pid)
        _check_plan_ready(reg, plan, pid, project)
        image = plan.get("image") or {}
        engine = str(image.get("engine") or image.get("builder") or "")
        if engine not in ASSET_IMAGE_ENGINES:
            _err("E_VALIDATION", f"图片引擎 {engine!r} 不受支持", "换用 H3 Image / Qwen / Moss / ZImage / Flux2 recipe")
        if not image.get("base"):
            _err("E_VALIDATION", "image recipe 缺少 base", "检查 registry recipe")

        workflow_id = str(body.get("workflow_id") or body.get("workflow") or "").strip()
        workflow = _load_image_workflow(settings, workflow_id) if workflow_id else None
        workflow_images = _workflow_image_bindings(workflow) if workflow else []
        required_workflow_images = [b for b in workflow_images if b.get("required")]
        workflow_sha = _workflow_sha(workflow) if workflow else ""

        mode_raw = str(body.get("mode") or "").strip().lower()
        if mode_raw in ("", "auto"):
            if engine in EDIT_IMAGE_ENGINES:
                mode = "i2i"
            elif workflow:
                mode = "i2i" if workflow_images else "t2i"
            else:
                mode = "t2i"
        elif mode_raw in ("t2i", "i2i"):
            mode = mode_raw
        else:
            _err("E_VALIDATION", f"不支持的生成方式 {mode_raw!r}", "用 t2i（文生图）/ i2i（图生图）/ auto")
        if workflow:
            if mode == "t2i" and required_workflow_images:
                _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」需要参考图",
                     "将生成方式切换为图生图（i2i）后再提交")
            if mode == "i2i" and not workflow_images:
                _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」不接受参考图",
                     "将生成方式切换为文生图（t2i）后再提交")
        elif engine in EDIT_IMAGE_ENGINES and mode != "i2i":
            _err("E_VALIDATION", f"图片 recipe 是编辑轨（{engine}），不能文生图", "使用图生图（i2i）或换用文生图 recipe")
        edit_engine = ""
        if mode == "i2i":
            if not workflow:
                edit_engine = _edit_engine_for_image(image) or ""
                if not edit_engine:
                    _err("E_VALIDATION", f"当前图片 recipe（{engine}）不支持图生图",
                         "改用 Qwen/H3 图片 recipe，或在生成设置里选择一个图片工作流")

        targets = body.get("targets")
        specs_in: list[dict] = []
        if targets:
            for t in targets:
                asset = _resolve_asset(conn, pid, t)
                meta = asset["meta"]
                role = str((t.get("role") if isinstance(t, dict) else None) or asset.get("role") or _default_role(asset["kind"]))
                prompt = str((t.get("prompt") if isinstance(t, dict) else None) or body.get("prompt") or "")
                prompt = prompt or _prompt_for_asset(asset, meta, asset["kind"], role)
                seed = (t.get("seed") if isinstance(t, dict) else None)
                seed = int(seed) if seed is not None else (int(body["seed"]) if body.get("seed") is not None else _seed_for(pid, asset["id"], role, plan.get("plan_hash")))
                refs: list[str] = []
                explicit: dict[str, str] = {}
                if mode == "i2i":
                    refs_in, explicit = _asset_source_inputs(settings, conn, pid, asset, t, body)
                    refs = refs_in or list(explicit.values())
                    if not refs:
                        _err("E_VALIDATION", f"资产「{asset.get('name') or asset['kind']}」没有可用的图生图底图",
                             "先生成/选定该资产的一张图，或在 targets 中提供 source_image")
                workflow_map = _map_workflow_images(workflow, refs, explicit) if (workflow and mode == "i2i") else {}
                specs_in.append({"asset": asset, "role": role, "prompt": prompt, "seed": seed,
                                 "refs": refs, "workflow_images": workflow_map})
        else:
            rows = conn.execute(
                "SELECT * FROM assets WHERE project_id=? ORDER BY CASE kind WHEN 'char' THEN 0 WHEN 'env' THEN 1 ELSE 2 END, name",
                (pid,),
            ).fetchall()
            for r in rows:
                asset = dict(r)
                asset["meta"] = store._json(asset.get("meta_json", "{}"), {})
                role = str(asset.get("role") or _default_role(asset["kind"]))
                prompt = str(body.get("prompt") or "") or _prompt_for_asset(asset, asset["meta"], asset["kind"], role)
                seed = int(body["seed"]) if body.get("seed") is not None else _seed_for(pid, asset["id"], role, plan.get("plan_hash"))
                refs: list[str] = []
                explicit: dict[str, str] = {}
                if mode == "i2i":
                    refs_in, explicit = _asset_source_inputs(settings, conn, pid, asset, None, body)
                    refs = refs_in or list(explicit.values())
                    if not refs:
                        continue
                elif asset.get("selected_version_id") and not body.get("force"):
                    continue
                workflow_map = _map_workflow_images(workflow, refs, explicit) if (workflow and mode == "i2i") else {}
                specs_in.append({"asset": asset, "role": role, "prompt": prompt, "seed": seed,
                                 "refs": refs, "workflow_images": workflow_map})
        if not specs_in:
            _err("E_VALIDATION", "没有待生成的资产", "先创建/导入资产，或在 targets 中指定；图生图需要已有选中版本")
        if len(specs_in) > 3 and not body.get("confirm"):
            _err("E_CONFIRM_REQUIRED", f"本次将生成 {len(specs_in)} 个资产（>3），需要确认",
                 "带 confirm:true 重新提交", http=409,
                 details={"count": len(specs_in), "targets": [s["asset"]["id"] for s in specs_in]})
    finally:
        conn.close()

    force = bool(body.get("force"))
    exec_image = copy.deepcopy(image)
    if workflow:
        exec_image["engine"] = "workflow"
        exec_image["workflow_sha"] = workflow_sha
        exec_image["mode"] = mode
    elif mode == "i2i":
        exec_image["engine"] = edit_engine
        exec_image["mode"] = "i2i"
    combo = hashing.combo_hash(exec_image)
    specs: list[dict] = []
    for s in specs_in:
        asset = s["asset"]
        role = s["role"]
        size = _size_for_role(image, asset["kind"], role)
        workflow_params: dict[str, Any] = {}
        wf_images: dict[str, str] = s.get("workflow_images") or {}
        if workflow:
            workflow_params = {"seed": s["seed"], "width": size[0], "height": size[1]}
            _validate_workflow_request(workflow, s["prompt"], wf_images, workflow_params, settings)
            if mode == "i2i" and not wf_images:
                _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」没有匹配到任何参考图槽位",
                     "检查工作流的 image_* 绑定或换一个工作流")
            if required_workflow_images:
                missing = [str(b.get("key")) for b in required_workflow_images if not wf_images.get(str(b.get("key")))]
                if missing:
                    _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」缺少参考图：{'、'.join(missing)}",
                         "该工作流需要更多参考图；资产页当前按每个资产提供 1 张底图")
        source_paths = list(wf_images.values()) if workflow else list(s.get("refs") or [])
        source_sha = ""
        if mode == "i2i" and source_paths:
            source_sha = hashing.short_hash("|".join(_sha_file(p) or "" for p in source_paths), 16)
        prompt_hash = hashing.short_hash(s["prompt"], 16)
        mode_key = "image" if mode == "t2i" else "i2i"
        idem = None if force else hashing.content_key(
            stage="asset", target=f"{asset['id']}:{role}", project=pid, ep=None, seg=None,
            combo=combo, prompt_hash=prompt_hash, seed=s["seed"], mode=mode_key,
            asset_sha=source_sha, deps_hash=str(plan.get("plan_hash") or ""),
        )
        exec_engine = "workflow" if workflow else (edit_engine if mode == "i2i" else engine)
        specs.append({
            "stage": "assets", "target_type": "asset", "target_id": asset["id"],
            "engine": exec_engine, "recipe_id": f"wf:{workflow_id}" if workflow else plan.get("image_recipe"),
            "combo_hash": combo, "idempotency_key": idem, "priority": 40,
            "params": {
                "asset_id": asset["id"], "asset_kind": asset["kind"], "asset_name": asset["name"],
                "role": role, "prompt": s["prompt"], "seed": s["seed"],
                "size": None if (mode == "i2i" and not workflow) else size,
                "plan_hash": plan.get("plan_hash"), "stage_plan_hash": (plan.get("stage_plan_hashes") or {}).get("assets"),
                "image": image, "recipe_id": f"wf:{workflow_id}" if workflow else plan.get("image_recipe"),
                "engine": exec_engine, "mode": mode, "refs": source_paths,
                "source_sha": source_sha,
                "workflow_id": workflow_id or None, "workflow_name": (workflow or {}).get("name"),
                "workflow_sha": workflow_sha or None, "workflow_images": wf_images,
                "workflow_params": workflow_params,
                "content_rating": plan.get("content_rating"), "style": plan.get("style"),
                "force": force, "target_dir": f"01_assets/{asset['kind']}", "target_stem": _safe(asset["name"]),
            },
        })
    return specs, plan


def plan_keyframe_jobs(reg: Registry, settings: Settings, pid: str, body: dict) -> tuple[list[dict], dict]:
    body = body or {}
    conn = connect(settings.db_path)
    try:
        project = store.get_project(conn, pid)
        card_ids_in = [str(x).strip() for x in (body.get("card_ids") or []) if str(x).strip()]
        targets: list[dict] = []
        if card_ids_in:
            for cid in card_ids_in:
                card = conn.execute(
                    "SELECT * FROM keyframe_cards WHERE id=? AND project_id=?", (cid, pid)
                ).fetchone()
                if not card:
                    _err("E_NOT_FOUND", f"关键帧卡片不存在：{cid}", http=404)
                if not card["segment_id"]:
                    _err("E_VALIDATION", f"卡片 {cid[-8:]} 未关联到段，无法生成图片",
                         "先给卡片选择所属段")
                row = conn.execute(
                    "SELECT s.*, e.idx AS ep FROM segments s JOIN episodes e ON e.id=s.episode_id "
                    "WHERE s.id=? AND s.project_id=?", (card["segment_id"], pid),
                ).fetchone()
                if not row:
                    _err("E_NOT_FOUND", f"卡片关联的段不存在：{card['segment_id']}", http=404)
                targets.append({"card": dict(card), "segment": dict(row),
                                "ep": int(row["ep"]), "seg": int(row["idx"])})
        else:
            keys = _segment_keys(conn, pid, body)
            if not keys:
                _err("E_VALIDATION", "没有可生成关键帧的段", "先创建/导入段表")
            for k in keys:
                seg_row = store._segment_row(conn, pid, k["ep"], k["seg"])
                card = kcards.ensure_default_card(conn, settings, pid, seg_row["id"])
                targets.append({"card": dict(card), "segment": dict(seg_row),
                                "ep": k["ep"], "seg": k["seg"]})
        if not targets:
            _err("E_VALIDATION", "没有可生成关键帧的卡片/段", "先创建/导入段表或添加关键帧卡片")
        if len(targets) > 3 and not body.get("confirm"):
            _err("E_CONFIRM_REQUIRED", f"本次将生成 {len(targets)} 张关键帧（>3），需要确认",
                 "带 confirm:true 重新提交", http=409,
                 details={"count": len(targets),
                          "segments": [{"ep": t["ep"], "seg": t["seg"]} for t in targets],
                          "card_ids": [t["card"]["id"] for t in targets]})
        plan = store.resolve_project_plan(reg, conn, pid)
        _check_plan_ready(reg, plan, pid, project)

        workflow_id = str(body.get("workflow_id") or body.get("workflow") or "").strip()
        workflow = _load_image_workflow(settings, workflow_id) if workflow_id else None
        workflow_images = _workflow_image_bindings(workflow) if workflow else []
        required_workflow_images = [b for b in workflow_images if b.get("required")]
        workflow_sha = _workflow_sha(workflow) if workflow else ""
        mode_raw = str(body.get("mode") or "auto").strip().lower()
        if mode_raw not in ("auto", "i2i", "t2i"):
            _err("E_VALIDATION", f"不支持的生成方式 {mode_raw!r}", "用 auto / t2i（文生图）/ i2i（图生图）")

        specs_in: list[dict] = []
        for target in targets:
            ep, seg = target["ep"], target["seg"]
            card = target["card"]
            card_id = str(card["id"])
            # A card without an image must always enqueue (deleting its image and
            # regenerating must not reuse the old succeeded job via idempotency).
            card_has_image = conn.execute(
                "SELECT 1 FROM keyframes WHERE card_id=? LIMIT 1", (card_id,)
            ).fetchone() is not None
            seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
            _check_plan_ready(reg, seg_plan, pid, project)
            segment = target["segment"]
            kf_recipe = reg.recipe(seg_plan.get("keyframe_recipe")) or {}
            kf = seg_plan.get("keyframe") or {}
            engine = str(kf.get("engine") or kf_recipe.get("keyframe", {}).get("engine") or "")
            if engine not in ("qwen_edit", "h3img_edit"):
                _err("E_VALIDATION", f"关键帧引擎 {engine!r} 不在 C23 白名单（qwen_edit / h3img_edit）",
                     "换用 R-KF-COMPOSE-QWEN 或 R-KF-COMPOSE-H3")
            media = _segment_media(conn, pid, segment)
            meta = store._json(segment.get("meta_json", "{}"), {})
            if not isinstance(meta, dict):
                meta = {}
            # A card's refs are part of its material: explicit asset ids stored
            # on the card override the segment's default ref selection.  Ignore
            # ids that do not exist in this project (e.g. legacy path values).
            card_refs = card.get("refs")
            if card_refs is None and card.get("refs_json"):
                card_refs = store._json(card.get("refs_json"), [])
            if isinstance(card_refs, list) and card_refs:
                known_ids = {str(a.get("id") or "") for a in media["assets"] if a.get("id")}
                wanted_refs = [str(x) for x in card_refs if str(x).strip() in known_ids]
                if wanted_refs:
                    meta = {**meta, "keyframe_refs": wanted_refs}
            prompt_map = body.get("prompts") if isinstance(body.get("prompts"), dict) else {}
            prompt_override = str(prompt_map.get(segment["id"]) or prompt_map.get(segment["code"]) or "").strip()
            stored_prompt = str(meta.get("keyframe_prompt") or "").strip()
            body_prompt = str(body.get("prompt") or "").strip()
            card_prompt = str(card.get("prompt_text") or "").strip()
            # An edited/explicit prompt is the FINAL prompt: it is sent verbatim.
            # Explicit per-segment / request overrides win; otherwise the card's
            # material prompt; otherwise the stored segment prompt; only the
            # un-edited auto prompt gets the single-frame guard.
            explicit_prompt = prompt_override or body_prompt or card_prompt or stored_prompt
            base_prompt = explicit_prompt or _keyframe_auto_base_prompt(segment, seg)
            kf_cfg = kf_recipe.get("keyframe") if isinstance(kf_recipe.get("keyframe"), dict) else {}
            chars_max = int(kf.get("chars_max") or kf_cfg.get("chars_max") or 4)
            refs_max = max(1, int(kf.get("refs_max") or kf_cfg.get("refs_max") or 9))
            all_assets = media["assets"]
            selected_assets, chosen_base_role = _select_keyframe_refs(
                all_assets,
                _keyframe_match_text(segment, base_prompt, meta),
                chars_max=chars_max,
                refs_max=refs_max,
                meta=meta,
            )
            explicit_ids = [str(x).strip() for x in (meta.get("keyframe_refs") or []) if isinstance(x, str) and str(x).strip()]
            explicit_assets: list[dict] = []
            # A workflow only consumes as many refs as it has image_* slots;
            # never claim/upload trailing asset images it will ignore.
            wf_ref_cap = (min(refs_max, len(workflow_images)) if workflow else refs_max)
            if explicit_ids and wf_ref_cap > 0:
                explicit_assets = _resolve_explicit_keyframe_refs(all_assets, explicit_ids, wf_ref_cap)
                chosen_base_role = _base_role_for_refs(explicit_assets)
            refs_assets = list(all_assets[:wf_ref_cap]) if workflow else list(selected_assets)
            if explicit_assets:
                refs_assets = list(explicit_assets)
            elif workflow:
                chosen_base_role = _base_role_for_refs(refs_assets)
            refs = [a["path"] for a in refs_assets]
            if workflow:
                if mode_raw == "auto":
                    image_mode = "i2i" if workflow_images else "t2i"
                else:
                    image_mode = mode_raw
                if image_mode == "t2i" and required_workflow_images:
                    _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」需要参考图",
                         "将生成方式切换为图生图（i2i）后再提交")
                if image_mode == "i2i" and not workflow_images:
                    _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」不接受参考图",
                         "将生成方式切换为文生图（t2i）后再提交")
                if image_mode == "i2i" and not refs:
                    _err("E_VALIDATION", f"段 {ep}-{seg} 没有已选资产参考图，无法图生图",
                         "先在资产页生成/选定资产，或改用文生图")
                wf_images = _map_workflow_images(workflow, refs) if image_mode == "i2i" else {}
                if image_mode == "t2i":
                    refs = []
                    refs_assets = []
            else:
                if mode_raw == "auto":
                    image_mode = "i2i" if refs else "t2i"
                else:
                    image_mode = mode_raw
                if image_mode == "i2i" and not refs:
                    _err("E_VALIDATION", f"段 {ep}-{seg} 没有已选资产参考图，无法图生图",
                         "先在资产页生成/选定资产，或改用文生图")
                if image_mode == "t2i":
                    refs = []
                    refs_assets = []
                wf_images = {}
            if explicit_prompt:
                prompt = explicit_prompt
                prompt_source = "explicit"
                if image_mode == "i2i":
                    _validate_keyframe_final_prompt(
                        prompt, engine=engine, refs_count=len(refs_assets),
                        workflow=workflow, ep=ep, seg=seg,
                    )
            else:
                prompt = _keyframe_auto_final_prompt(
                    segment, seg, engine=("workflow" if workflow else engine), image_mode=image_mode,
                    refs_assets=refs_assets, workflow=workflow, workflow_images=workflow_images,
                )
                prompt_source = "auto"
            fallback = bool(image_mode == "t2i" and not workflow)
            refs_sha = (
                hashing.short_hash("|".join(str(a.get("sha256") or "") for a in refs_assets), 16)
                if refs_assets else ""
            )
            prompt_hash = hashing.short_hash(prompt, 16)
            if body.get("seed") is not None:
                seed = int(body["seed"])
            elif body.get("force"):
                # Manual 「重抽」 must not reuse the previous deterministic seed;
                # otherwise a bad image is regenerated bit-for-bit from the same
                # prompt/reference combination.
                seed = secrets.randbelow(2_147_483_646) + 1
            else:
                seed = _seed_for(seg_plan.get("plan_hash"), ep, seg, "keyframe", refs_sha, prompt_hash)
            size = list(kf.get("size") or [1088, 1920])
            workflow_params: dict[str, Any] = {}
            if workflow:
                workflow_params = {"seed": seed, "width": size[0], "height": size[1]}
                _validate_workflow_request(workflow, prompt, wf_images, workflow_params, settings)
                if image_mode == "i2i" and not wf_images:
                    _err("E_VALIDATION", f"工作流「{workflow.get('name') or workflow_id}」没有匹配到任何参考图槽位",
                         "检查工作流的 image_* 绑定或换一个工作流")
            kf_exec = copy.deepcopy(kf)
            if workflow:
                kf_exec["engine"] = "workflow"
                kf_exec["workflow_sha"] = workflow_sha
                kf_exec["mode"] = image_mode
            combo = hashing.combo_hash(kf_exec)
            if image_mode == "t2i":
                idem_asset_sha = ""
            elif workflow:
                idem_asset_sha = hashing.short_hash("|".join(_sha_file(p) or "" for p in wf_images.values()), 16)
            else:
                idem_asset_sha = refs_sha
            idem = None if (body.get("force") or not card_has_image) else hashing.content_key(
                stage="keyframe", target=f"card:{card_id}", project=pid, ep=ep, seg=seg,
                combo=combo, prompt_hash=prompt_hash, keyframe_sha=media["keyframe_sha"],
                asset_sha=idem_asset_sha, seed=seed, mode=str(seg_plan.get("mode") or ""),
                deps_hash=str(seg_plan.get("plan_hash") or ""),
            )
            base_role = "t2i_fallback" if image_mode == "t2i" else chosen_base_role
            specs_in.append({
                "stage": "keyframes", "target_type": "segment", "target_id": segment["id"],
                "engine": "workflow" if workflow else engine,
                "recipe_id": f"wf:{workflow_id}" if workflow else seg_plan.get("keyframe_recipe"),
                "combo_hash": combo, "idempotency_key": idem, "priority": 45,
                "params": {
                    "segment_id": segment["id"], "ep": ep, "seg": seg,
                    "segment_code": segment["code"], "shot_id": segment.get("shot_id"),
                    "card_id": card_id,
                    "prompt": prompt, "seed": seed, "refs": refs, "fallback": fallback,
                    "prompt_source": prompt_source, "prompt_is_final": True,
                    "refs_sha": refs_sha,
                    "keyframe": kf_exec if workflow else kf,
                    "engine": "workflow" if workflow else engine,
                    "recipe_id": f"wf:{workflow_id}" if workflow else seg_plan.get("keyframe_recipe"),
                    "mode": image_mode,
                    "workflow_id": workflow_id or None, "workflow_name": (workflow or {}).get("name"),
                    "workflow_sha": workflow_sha or None, "workflow_images": wf_images,
                    "workflow_params": workflow_params,
                    "base_role": base_role,
                    "plan_hash": seg_plan.get("plan_hash"),
                    "stage_plan_hash": (seg_plan.get("stage_plan_hashes") or {}).get("keyframes"),
                    "content_rating": seg_plan.get("content_rating"), "style": seg_plan.get("style"),
                    "size": size,
                    "force": bool(body.get("force")),
                },
            })
    finally:
        conn.close()
    return specs_in, plan


def plan_video_jobs(reg: Registry, settings: Settings, pid: str, body: dict) -> tuple[list[dict], dict]:
    body = body or {}
    conn = connect(settings.db_path)
    try:
        project = store.get_project(conn, pid)
        keys = _segment_keys(conn, pid, body)
        if not keys:
            _err("E_VALIDATION", "没有可生成视频的段", "先创建/导入段表")
        if len(keys) > 3 and not body.get("confirm"):
            _err("E_CONFIRM_REQUIRED", f"本次将生成 {len(keys)} 段视频（>3），需要确认",
                 "带 confirm:true 重新提交", http=409,
                 details={"count": len(keys), "segments": keys})
        plan = store.resolve_project_plan(reg, conn, pid)
        _check_plan_ready(reg, plan, pid, project)
        target_keys = {(int(k["ep"]), int(k["seg"])) for k in keys}
        specs_in: list[dict] = []
        for k in keys:
            ep, seg = k["ep"], k["seg"]
            seg_plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
            _check_plan_ready(reg, seg_plan, pid, project)
            segment = store._segment_row(conn, pid, ep, seg)
            if str(seg_plan.get("toolchain") or "comfy") != "comfy":
                _err("E_TOOLCHAIN", f"toolchain={seg_plan.get('toolchain')} 当前未启用",
                     "改用 ComfyUI recipe", http=422)
            video = seg_plan.get("video") or {}
            recipe = reg.recipe(seg_plan.get("video_recipe")) or {}
            pv = None
            if segment.get("selected_prompt_version"):
                pv = conn.execute("SELECT * FROM prompt_versions WHERE segment_id=? AND version=?",
                                  (segment["id"], segment["selected_prompt_version"])).fetchone()
            if not pv:
                pv = conn.execute("SELECT * FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1",
                                  (segment["id"],)).fetchone()
            prompt = str(body.get("prompt") or (pv["prompt_text"] if pv else "") or "").strip()
            if not prompt:
                _err("E_VALIDATION", f"段 {ep}-{seg} 缺少提示词版本", "先在剧本/提示词阶段编译提示词，或导入旧项目")
            media = _segment_media(conn, pid, segment)
            mode_in = str(body.get("mode") or "").lower()
            if mode_in in ("", "auto", "continue"):
                mode = str(seg_plan.get("mode") or video.get("mode") or "ref2va").lower()
            else:
                mode = mode_in
            if mode not in ("ref2va", "i2va", "fl2va"):
                _err("E_VALIDATION", f"不支持的视频模式 {mode!r}", "用 ref2va / i2va / fl2va（或 continue/auto 跟随计划）")
            resolved_refs = _video_effective_refs(conn, pid, segment, seg_plan)
            cont_info = continuity.validate_for_plan(
                conn, segment, mode, target_keys=target_keys, settings=settings,
            )
            cont_enabled = bool(cont_info.get("enabled"))
            cont_sig = continuity.continuity_signature(cont_info) if cont_enabled else ""
            refs: list[str] = []
            first_frame = last_frame = None
            if mode in ("i2va", "fl2va"):
                kf_item = resolved_refs["keyframe"]
                if not kf_item:
                    _err("E_VALIDATION", f"段 {ep}-{seg} 为 {mode}，但还没有选中的关键帧",
                         "先生成/选择关键帧（keyframes/generate）")
                first_frame = kf_item["path"]
                if mode == "fl2va":
                    last_frame = first_frame
            else:
                refs = [r["path"] for r in resolved_refs["effective"]]
                if not refs and not (cont_enabled and cont_info.get("target") == continuity.TARGET_REFERENCE):
                    _err("E_VALIDATION", f"段 {ep}-{seg} 为 ref2va，但没有任何参考图/关键帧",
                         "先生成资产或关键帧，或在视频参考图里选择入参")
            refs_sha = str(resolved_refs.get("refs_sha") or "")
            asset_sha = refs_sha
            if cont_enabled:
                # Include the previous clip identity in seed/idempotency: a new
                # previous video means a new first frame / Picture 1.
                asset_sha = hashing.short_hash(f"{refs_sha}|{cont_sig}", 16)
            refmods = list(seg_plan.get("refmods") or [])
            refmod_on = str(video.get("refmod") or "").lower() in ("true", "auto", "on") and bool(refmods)
            if refmod_on:
                engine = "h3_refmod"
            elif str(video.get("accelerator_kind") or "").lower() == "pika" or any(
                    "pika" in str(l.get("name") if isinstance(l, dict) else l).lower() for l in (video.get("loras") or [])):
                engine = "h3_pika"
            else:
                engine = "h3_single_video"
            duration = float(segment.get("duration_sec") or seg_plan.get("segment_seconds") or 8.0)
            seed = int(body["seed"]) if body.get("seed") is not None else _seed_for(
                seg_plan.get("plan_hash"), ep, seg, "video", media["keyframe_sha"], asset_sha)
            combo = hashing.combo_hash(video)
            prompt_hash = hashing.short_hash(prompt, 16)
            idem = None if body.get("force") else hashing.content_key(
                stage="video", target=f"seg:{ep}:{seg}", project=pid, ep=ep, seg=seg,
                combo=combo, prompt_hash=prompt_hash, keyframe_sha=media["keyframe_sha"],
                asset_sha=asset_sha, seed=seed, mode=mode,
                deps_hash=str(seg_plan.get("plan_hash") or ""),
            )
            if cont_enabled and not cont_info.get("prev_ready"):
                # Prev video is produced earlier in this same batch; its clip
                # id/sha isn't known at plan time, so never reuse an old job.
                idem = None
            cont_param = {
                "enabled": cont_enabled,
                "target": cont_info.get("target") if cont_enabled else "",
                "target_label": cont_info.get("target_label") if cont_enabled else "",
                "mode": mode,
                "prev_segment_id": cont_info.get("prev_segment_id"),
                "prev_segment_code": cont_info.get("prev_segment_code"),
                "prev_segment_idx": cont_info.get("prev_segment_idx"),
                "prev_segment_ep": cont_info.get("prev_segment_ep"),
                "prev_clip_id": cont_info.get("prev_clip_id"),
                "prev_clip_version": cont_info.get("prev_clip_version"),
                "prev_clip_sha256": cont_info.get("prev_clip_sha256"),
                "prev_ready": bool(cont_info.get("prev_ready")),
                "signature": cont_sig,
                "warnings": list(cont_info.get("warnings") or []),
            }
            specs_in.append({
                "stage": "video", "target_type": "segment", "target_id": segment["id"],
                "engine": engine, "recipe_id": seg_plan.get("video_recipe"), "combo_hash": combo,
                "idempotency_key": idem, "priority": 50,
                "params": {
                    "project_id": pid,
                    "segment_id": segment["id"], "ep": ep, "seg": seg,
                    "segment_code": segment["code"], "prompt": prompt,
                    "prompt_version": pv["version"] if pv else None,
                    "prompt_hash": prompt_hash, "seed": seed, "mode": mode,
                    "refs": refs, "first_frame": first_frame, "last_frame": last_frame,
                    "refs_sha": refs_sha,
                    "video_continuity": cont_param,
                    "video_refs_tokens": [r.get("token") for r in resolved_refs["effective"]],
                    "video_refs_explicit": bool(resolved_refs.get("explicit")),
                    "video_refs_warnings": list(resolved_refs.get("warnings") or []) + list(cont_info.get("warnings") or []),
                    "refmods": refmods, "refmod_on": refmod_on,
                    "video": video, "engine": engine, "recipe_id": seg_plan.get("video_recipe"),
                    "duration_sec": duration, "fps": int(seg_plan.get("fps") or 24),
                    "size": list(video.get("size") or [1152, 640]),
                    "plan_hash": seg_plan.get("plan_hash"),
                    "stage_plan_hash": (seg_plan.get("stage_plan_hashes") or {}).get("video"),
                    "content_rating": seg_plan.get("content_rating"), "style": seg_plan.get("style"),
                    "keyframe_sha": media["keyframe_sha"], "asset_sha": asset_sha,
                    "force": bool(body.get("force")),
                },
            })
    finally:
        conn.close()
    return specs_in, plan


# --------------------------------------------------------------------- graph building
def _upload_local(client: ComfyClient, paths: list[str], subfolder: str = "manju") -> dict[str, str]:
    mapping: dict[str, str] = {}
    for p in paths:
        if not p:
            continue
        if Path(p).is_file():
            up = client.upload(p, subfolder=subfolder, overwrite=True)
            mapping[p] = up["comfy_name"]
        else:
            mapping[p] = p
    return mapping


def _build_asset_graph(params: dict, client: ComfyClient) -> tuple[dict, dict]:
    image = params["image"]
    engine = str(params.get("engine") or image.get("engine") or image.get("builder") or "")
    prompt = params["prompt"]
    seed = int(params["seed"])
    raw_size = params.get("size")
    size = tuple(int(x) for x in raw_size) if raw_size else None
    kind = params["asset_kind"]
    role = params["role"]
    base = image.get("base")
    clip = image.get("clip")
    vae = image.get("vae")
    loras = image.get("loras") or []
    steps = image.get("steps")
    cfg = image.get("cfg")
    sampler = image.get("sampler") or "euler"
    scheduler = image.get("scheduler") or "simple"
    negative = image.get("negative")
    negative = negative if isinstance(negative, str) and not negative.lower().startswith("none") else ""
    clip_type = image.get("clip_type") or ""
    qp = image.get("quality_profile") or "production"
    mode = str(params.get("mode") or "t2i").lower()
    refs = [str(p) for p in (params.get("refs") or []) if p]

    if mode == "i2i":
        if not refs:
            _err("E_VALIDATION", "图生图缺少参考图", "选择已生成/已选定的资产版本，或改用文生图")
        if engine in ("h3img_edit", "h3_image_edit"):
            edit_prompt = prompt
            if "<picture 1>" not in edit_prompt.lower():
                edit_prompt = "<Picture 1> 为待编辑底图，保持主体身份、服装与构图不变。" + edit_prompt
            up = _upload_local(client, refs, subfolder="manju/asset")
            refs_up = [up.get(r, r) for r in refs]
            edit_kind = role if role in ("portrait", "landscape", "fourview", "keyframe") else (
                "landscape" if kind == "env" else "portrait"
            )
            graph, meta = build_h3_image_edit(
                edit_prompt, refs=refs_up, seed=seed, size=size, asset_kind=edit_kind,
                base=base, clip=clip, clip_type=clip_type or "minimax", vae=vae, loras=loras,
                steps=int(steps or 6), cfg=1.0, sampler="euler", scheduler="simple",
                negative=negative, pe=False, allowed_steps=None, engine="h3img_edit",
            )
            meta["prompt_used"] = edit_prompt
            return graph, meta
        if engine in ("qwen_edit", "qw_edit"):
            edit_prompt = prompt
            if "<image1>" not in edit_prompt.lower() and "<image 1>" not in edit_prompt.lower():
                edit_prompt = "<image1> 为待编辑底图，保持人物身份、服装与场景一致。" + edit_prompt
            up = _upload_local(client, refs, subfolder="manju/asset")
            refs_up = [up.get(r, r) for r in refs]
            graph, meta = build_qwen_edit(
                edit_prompt, refs=refs_up, seed=seed, size=size, base=base, clip=clip,
                clip_type=clip_type or "qwen_image", vae=vae, loras=loras,
                steps=int(steps or 18), cfg=float(cfg if cfg is not None else 1.0),
                sampler=sampler, scheduler=scheduler, negative=negative,
                allowed_steps=None, allowed_cfgs=None, engine="qwen_edit",
            )
            meta["prompt_used"] = edit_prompt
            return graph, meta
        _err("E_VALIDATION", f"图片引擎 {engine!r} 不支持图生图",
             "改用 Qwen/H3 图片 recipe，或选择一个图片工作流")

    if engine in ("h3img_t2i", "h3_image_t2i", "h3_image"):
        return build_h3_image_t2i(
            prompt, seed=seed, size=size, asset_kind=role, sizes=image.get("sizes"),
            min_mp_map=image.get("min_mp"), base=base, clip=clip, clip_type=clip_type or "minimax",
            vae=vae, loras=loras, steps=int(steps or 6), cfg=float(cfg if cfg is not None else 1.0),
            sampler=sampler, scheduler=scheduler, negative=negative, pe=bool(image.get("pe", False)),
            quality_profile=qp, allowed_steps=None, engine=engine,
        )
    if engine in ("ph3_image_t2i", "ph3_t2i"):
        return build_ph3_image_t2i(
            prompt, seed=seed, size=size, asset_kind=role, sizes=image.get("sizes"),
            min_mp_map=image.get("min_mp"), base=base, clip=clip, clip_type=clip_type or "minimax",
            vae=vae, loras=loras, steps=int(steps or 8), sampler=sampler, scheduler=scheduler,
            negative=negative, quality_profile=qp, allowed_steps=None, engine=engine,
        )
    if engine in ("qwen_t2i", "qw_t2i"):
        return build_qwen_t2i(
            prompt, seed=seed, size=size, base=base, clip=clip,
            clip_type=clip_type or "qwen_image", vae=vae, loras=loras,
            steps=int(steps or 18), cfg=float(cfg if cfg is not None else 1.0),
            sampler=sampler, scheduler=scheduler, negative=negative, min_mp=None,
            allowed_steps=None, allowed_cfgs=None, quality_profile=qp, engine=engine,
        )
    if engine == "moss_t2i":
        return build_moss_t2i(
            prompt, seed=seed, size=size, negative=negative, base=base, clip=clip,
            clip_type=clip_type or "moss_image", vae=vae, loras=loras,
            steps=int(steps or 15), cfg=float(cfg if cfg is not None else 2.5),
            sampler=sampler if sampler in ("er_sde", "euler", "res_multistep") else "er_sde",
            scheduler=scheduler, allowed_steps=None, quality_profile=qp, engine=engine,
        )
    if engine in ("zimage_draft", "zimage_t2i"):
        return build_zimage_draft(
            prompt, seed=seed, size=size, negative=negative, base=base, clip=clip,
            clip_type=clip_type or "lumina2", vae=vae, loras=loras,
            steps=int(steps or 4), cfg=float(cfg if cfg is not None else 1.0),
            sampler=sampler, scheduler=scheduler, allowed_steps=None, quality_profile=qp, engine=engine,
        )
    if engine == "flux2_t2i":
        return build_flux2_t2i(
            prompt, seed=seed, size=size, negative=negative, base=base, clip=clip,
            clip_type=clip_type or "flux2", vae=vae, loras=loras,
            steps=int(steps or 4), cfg=float(cfg if cfg is not None else 1.0),
            sampler=sampler, scheduler=scheduler, allowed_steps=None, quality_profile=qp, engine=engine,
        )
    _err("E_VALIDATION", f"图片引擎 {engine!r} 不受支持", "换用已支持的 recipe")


def _build_keyframe_graph(params: dict, client: ComfyClient) -> tuple[dict, dict, dict]:
    kf = params["keyframe"]
    engine = str(params.get("engine") or kf.get("engine") or "")
    refs = list(params.get("refs") or [])
    prompt = params["prompt"]
    if not params.get("prompt_is_final", False):
        # Compatibility for jobs planned before prompts became final.
        prompt = _append_keyframe_single_frame_guard(prompt)
        if refs and engine == "h3img_edit" and "<picture" not in prompt.lower():
            prompt = "<Picture 1> 作为被编辑底图。" + prompt
        elif refs and "<image" not in prompt.lower() and "<picture" not in prompt.lower():
            prompt = f"<image1> 作为画面参考。" + prompt
    up = _upload_local(client, refs, subfolder=f"manju/kf/{params['ep']}_{params['seg']}")
    refs_up = [up.get(r, r) for r in refs]
    seed = int(params["seed"])
    size = tuple(int(x) for x in (params.get("size") or kf.get("size") or [1088, 1920]))
    base = kf.get("base")
    clip = kf.get("clip")
    vae = kf.get("vae")
    loras = kf.get("loras") or []
    steps = int(kf.get("steps") or 14)
    cfg = float(kf.get("cfg") if kf.get("cfg") is not None else 1.0)
    sampler = kf.get("sampler") or "euler"
    scheduler = kf.get("scheduler") or "simple"
    negative = kf.get("negative")
    negative = negative if isinstance(negative, str) and not negative.lower().startswith("none") else ""
    clip_type = kf.get("clip_type") or "qwen_image"

    fallback = bool(params.get("fallback"))
    if engine == "h3img_edit" and refs_up and not fallback:
        graph, meta = build_h3_image_edit(
            prompt, refs=refs_up, seed=seed, size=size, asset_kind="keyframe",
            base=base, clip=clip, clip_type=kf.get("clip_type") or "minimax", vae=vae,
            loras=loras, steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
            negative=negative, pe=bool(kf.get("pe", False)), allowed_steps=None,
            base_role=params.get("base_role"), engine="h3img_edit",
        )
        meta["keyframe_engine"] = "h3img_edit"
        return graph, meta, {"fallback": False, "refs": refs_up, "prompt": prompt, "engine": "h3img_edit"}
    if engine == "qwen_edit" and refs_up and not fallback:
        graph, meta = build_qwen_edit(
            prompt, refs=refs_up, seed=seed, size=size, base=base, clip=clip, clip_type=clip_type,
            vae=vae, loras=loras, steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
            negative=negative, allowed_steps=None, allowed_cfgs=None, engine="qwen_edit",
        )
        meta["keyframe_engine"] = "qwen_edit"
        return graph, meta, {"fallback": False, "refs": refs_up, "prompt": prompt, "engine": "qwen_edit"}
    # t2i fallback (explicitly recorded): qwen base -> qwen_t2i; h3 image -> h3img_t2i
    is_h3 = "minimax_h3_image" in str(base or "").lower() or "p-h3" in str(base or "").lower()
    if is_h3:
        graph, meta = build_h3_image_t2i(
            prompt, seed=seed, size=size, asset_kind="keyframe", base=base, clip=clip,
            clip_type=kf.get("clip_type") or "minimax", vae=vae, loras=loras, steps=steps,
            cfg=cfg, sampler=sampler, scheduler=scheduler, negative=negative,
            allowed_steps=None, engine="h3img_t2i",
        )
        meta["keyframe_engine"] = "h3img_t2i"
    else:
        graph, meta = build_qwen_t2i(
            prompt, seed=seed, size=size, base=base, clip=clip, clip_type=clip_type,
            vae=vae, loras=loras, steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
            negative=negative, allowed_steps=None, allowed_cfgs=None, engine="qw_t2i",
        )
        meta["keyframe_engine"] = "qw_t2i"
    meta["t2i_fallback"] = True
    return graph, meta, {"fallback": True, "refs": [], "prompt": prompt,
                         "engine": meta.get("keyframe_engine")}


def _build_video_graph(params: dict, client: ComfyClient, *,
                       settings: Settings | None = None) -> tuple[dict, dict, dict]:
    video = params["video"]
    prompt = params["prompt"]
    seed = int(params["seed"])
    mode = params["mode"]
    duration = float(params["duration_sec"])
    fps = int(params.get("fps") or 24)
    size = tuple(int(x) for x in params["size"])
    base = video.get("base")
    clip = video.get("clip")
    clip_type = video.get("clip_type") or "minimax"
    vae = video.get("vae")
    audio_vae = video.get("audio_vae")
    loras = video.get("loras") or []
    steps = video.get("steps")
    cfg = float(video.get("cfg") if video.get("cfg") is not None else 1.0)
    sampler = video.get("sampler")
    scheduler = video.get("scheduler")
    shift = video.get("shift") or [12.0, 3.0]
    acc_kind = video.get("accelerator_kind") or "none"
    acc_mode = video.get("accelerator_mode")
    qp = video.get("quality_profile") or "production"
    corrector = video.get("corrector")
    if isinstance(corrector, dict) and not corrector.get("file"):
        corrector = None

    refs_in = list(params.get("refs") or [])
    first_in = params.get("first_frame")
    last_in = params.get("last_frame")
    cont_payload: dict | None = None
    cont_cfg = params.get("video_continuity") if isinstance(params.get("video_continuity"), dict) else {}
    if cont_cfg.get("enabled"):
        pid = str(params.get("project_id") or "")
        if settings is None or not pid:
            raise ManjuError(
                "E_CONTINUITY_FRAME",
                "接上段尾帧：缺少 project_id 或运行环境，无法读取上一段视频",
                fix="重新提交生成任务",
                http_status=422,
            )
        conn = connect(settings.db_path)
        try:
            applied = continuity.apply_at_execution(settings, pid, params, conn=conn)
        finally:
            conn.close()
        refs_in = list(applied["refs"])
        first_in = applied["first_frame"]
        last_in = applied["last_frame"]
        cont_payload = applied["continuity"]

    paths = list(refs_in)
    if first_in:
        paths.append(first_in)
    if last_in:
        paths.append(last_in)
    up = _upload_local(client, paths, subfolder=f"manju/vid/{params['ep']}_{params['seg']}")
    refs = [up.get(p, p) for p in refs_in]
    first_frame = up.get(first_in or "", first_in)
    last_frame = up.get(last_in or "", last_in)
    refmods = [up.get(r, r) for r in (params.get("refmods") or [])]
    info: dict[str, Any] = {"refs": refs, "first_frame": first_frame, "last_frame": last_frame,
                            "refmods": refmods, "refs_local": refs_in,
                            "first_frame_local": first_in, "last_frame_local": last_in}
    if cont_payload:
        cont_payload = dict(cont_payload)
        cont_payload.update({
            "uploaded_refs": refs,
            "uploaded_first_frame": first_frame,
            "uploaded_last_frame": last_frame,
            "effective_refs_local": refs_in,
            "effective_first_frame_local": first_in,
            "effective_last_frame_local": last_in,
        })
        info["continuity"] = cont_payload
    if params.get("refmod_on") and refmods:
        graph, meta = build_h3_refmod_single(
            prompt, mode=mode, refs=refs or None, first_frame=first_frame, last_frame=last_frame,
            refmods=refmods, seed=seed, size=size, duration_sec=duration, fps=fps,
            base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
            loras=loras, steps=int(steps) if steps is not None else None, cfg=cfg,
            sampler=sampler or "euler", scheduler=scheduler or "simple", shift=shift,
            accelerator_kind=acc_kind, quality_profile=qp, allowed_steps=None,
            engine="h3_refmod",
        )
    else:
        graph, meta = build_h3_single_video(
            prompt, mode=mode, refs=refs or None, first_frame=first_frame, last_frame=last_frame,
            size=size, frames=None, duration_sec=duration, fps=fps, seed=seed,
            base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
            loras=loras, steps=int(steps) if steps is not None else None, cfg=cfg,
            sampler=sampler, scheduler=scheduler, shift=shift,
            accelerator_kind=acc_kind, accelerator_mode=acc_mode, quality_profile=qp,
            corrector=corrector, allowed_steps=None, allowed_samplers=None,
            engine="h3_pika" if params.get("engine") == "h3_pika" else "h3_single_video",
        )
    if cont_payload:
        meta = dict(meta) if isinstance(meta, dict) else {}
        meta["continuity"] = cont_payload
    return graph, meta, info


# --------------------------------------------------------------------- execution
def _pick_output(files: list[str], *, image: bool) -> str:
    exts = (".png", ".jpg", ".jpeg", ".webp") if image else (".mp4", ".webm", ".mov")
    for f in files:
        if Path(f).suffix.lower() in exts:
            return f
    if files:
        return files[0]
    raise ManjuError("E_OUTPUT_MISSING", "ComfyUI 未返回可下载的产物", http_status=500)


def _run_comfy(client: ComfyClient, graph: dict, *, kind: str, tmp_dir: Path, timeout: float,
               should_cancel: Callable[[], bool] | None, on_prompt: Callable[[str], None] | None,
               on_heartbeat: Callable[[int], None] | None) -> dict:
    """Submit + poll (with cancel/heartbeat) + download outputs."""
    if should_cancel and should_cancel():
        raise JobCancelled()
    # Every submission first asks ComfyUI to unload models / free VRAM (only if
    # its queue is idle, so an external job is never disrupted).
    try:
        client.free_if_idle(unload_models=True, free_memory=True, timeout=10.0)
    except Exception:  # noqa: BLE001 - cleanup is best-effort; never block the job
        pass
    if should_cancel and should_cancel():
        raise JobCancelled()
    submitted = client.prompt(graph)
    prompt_id = submitted["prompt_id"]
    if on_prompt:
        on_prompt(prompt_id)
    if should_cancel and should_cancel():
        raise JobCancelled()

    def _poll(polls: int, _entry: Any) -> None:
        if on_heartbeat:
            on_heartbeat(polls)
        if should_cancel and should_cancel():
            raise JobCancelled()

    result = client.wait(prompt_id, timeout=timeout, poll=client.poll_interval, on_poll=_poll)
    if should_cancel and should_cancel():
        raise JobCancelled()
    downloaded = client.download_outputs(result["entry"], tmp_dir, kinds=None)
    if should_cancel and should_cancel():
        # Cancellation arrived while downloading: discard the outputs and let
        # the worker stop/settle the job as cancelled instead of registering it.
        raise JobCancelled()
    files = [d["path"] for d in downloaded]
    if not files:
        raise ManjuError("E_OUTPUT_MISSING", f"ComfyUI 任务 {prompt_id} 完成但没有产物", http_status=500)
    return {"prompt_id": prompt_id, "elapsed": result.get("elapsed"), "polls": result.get("polls"),
            "downloaded": downloaded, "files": files, "entry": result.get("entry")}


def _seg_stage_update(conn, seg_id: str, *, stage: str, plan_hash: str | None,
                      stage_hash: str | None, add_stale: list[dict] | None = None) -> None:
    """Record the plan hash a stage's output was built with and clear its stale marker.

    This keeps ``segment_view``/video/finish pages from flagging a freshly
    generated stage as "待重跑" while still marking downstream stages stale.
    """
    row = conn.execute("SELECT meta_json, stale_json FROM segments WHERE id=?", (seg_id,)).fetchone()
    if not row:
        return
    meta = store._json(row["meta_json"], {})
    stale = store._json(row["stale_json"], [])
    hashes = meta.get("stage_plan_hashes") if isinstance(meta.get("stage_plan_hashes"), dict) else {}
    if stage_hash:
        hashes[stage] = stage_hash
    meta["stage_plan_hashes"] = hashes
    if plan_hash:
        meta["plan_hash"] = plan_hash
    stale = [s for s in stale if s.get("stage") != stage]
    seen = {s.get("stage") for s in stale}
    for item in add_stale or []:
        if item.get("stage") and item["stage"] not in seen:
            stale.append(item)
            seen.add(item["stage"])
    conn.execute("UPDATE segments SET meta_json=?, stale_json=? WHERE id=?",
                 (store._dump(meta), store._dump(stale), seg_id))


def _artifact(conn, *, pid: str, job: dict, kind: str, role: str, path: str, sha: str | None,
              meta: dict) -> str:
    aid = new_id("art")
    conn.execute(
        "INSERT INTO artifacts(id,project_id,job_id,run_id,kind,role,path,sha256,size_bytes,mime,meta_json,created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (aid, pid, job.get("id"), job.get("run_id"), kind, role, path, sha,
         Path(path).stat().st_size if Path(path).is_file() else None,
         "image/png" if kind in ("asset", "keyframe") else "video/mp4",
         store._dump(meta), now_iso()),
    )
    return aid


def _build_workflow_image_graph(settings: Settings, stage: str, params: dict,
                                client: ComfyClient) -> tuple[dict, dict, dict]:
    """Build an image graph from a user-selected ComfyUI API workflow."""
    workflow_id = str(params.get("workflow_id") or "")
    workflow = _load_image_workflow(settings, workflow_id)
    source_images = dict(params.get("workflow_images") or {})
    wf_params = dict(params.get("workflow_params") or {})
    request = wf_import.prepare_run(workflow, {
        "prompt": params.get("prompt"),
        "images": source_images,
        "params": wf_params,
    }, home=settings.home)
    comfy_images: dict[str, str] = {}
    uploaded: list[dict] = []
    for item in request.get("image_uploads") or []:
        local = str(item["path"])
        up = client.upload(local, subfolder=f"manju/{stage}", overwrite=True)
        comfy_name = str(up["comfy_name"])
        comfy_images[str(item["binding_key"])] = comfy_name
        uploaded.append({"binding_key": str(item["binding_key"]), "path": local,
                         "comfy_name": comfy_name})
    graph, applied = wf_import.apply_bindings(
        workflow.get("graph") or {},
        workflow.get("bindings") or [],
        prompt=request.get("prompt"),
        negative_prompt=request.get("negative_prompt"),
        images=comfy_images,
        params=request.get("params") or {},
        use_overrides=True,
    )
    effective_prompt = next(
        (a.get("value") for a in applied if a.get("key") == "prompt"),
        request.get("prompt") or params.get("prompt") or "",
    )
    meta = {
        "builder": "workflow",
        "engine": "workflow",
        "workflow_id": workflow_id,
        "workflow_name": workflow.get("name"),
        "workflow_sha": params.get("workflow_sha"),
        "workflow_kind": workflow.get("kind"),
        "workflow_params": request.get("params") or {},
        "applied": applied,
        "image_uploads": uploaded,
        "prompt_used": effective_prompt,
    }
    info = {
        "fallback": False,
        "refs": list(source_images.values()),
        "prompt": effective_prompt,
        "engine": "workflow",
        "workflow_id": workflow_id,
    }
    return graph, meta, info


def execute_job(reg: Registry, settings: Settings, job: dict, client: ComfyClient, *,
                should_cancel: Callable[[], bool] | None = None,
                on_prompt: Callable[[str], None] | None = None,
                on_heartbeat: Callable[[int], None] | None = None) -> dict:
    """Execute one claimed job; returns a result dict.  Caller owns status updates."""
    if should_cancel and should_cancel():
        raise JobCancelled()
    params = job.get("params") if isinstance(job.get("params"), dict) else store._json(job.get("params_json", "{}"), {})
    pid = job["project_id"]
    stage = job["stage"]
    root = _project_root(settings, pid)
    tmp_dir = root / "runs" / job["id"] / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    graph: dict | None = None
    meta: dict = {}
    info: dict = {}

    if stage == "assets":
        if params.get("workflow_id"):
            graph, meta, info = _build_workflow_image_graph(settings, stage, params, client)
            timeout = float(meta.get("watchdog_seconds") or ASSET_TIMEOUT)
        else:
            graph, meta = _build_asset_graph(params, client)
            timeout = float(meta.get("watchdog_seconds") or ASSET_TIMEOUT)
    elif stage == "keyframes":
        if params.get("workflow_id"):
            graph, meta, info = _build_workflow_image_graph(settings, stage, params, client)
            timeout = float(meta.get("watchdog_seconds") or KEYFRAME_TIMEOUT)
        else:
            graph, meta, info = _build_keyframe_graph(params, client)
            timeout = float(meta.get("watchdog_seconds") or KEYFRAME_TIMEOUT)
            if meta.get("watchdog_seconds"):
                timeout = min(KEYFRAME_TIMEOUT, timeout)
    elif stage == "video":
        graph, meta, info = _build_video_graph(params, client, settings=settings)
        timeout = VIDEO_TIMEOUT
    elif stage == "music":
        # ACE-Step 1.5 BGM: same single worker / GPU lock as image/video jobs.
        from app.core import music as music_mod

        graph, meta = music_mod.build_job_graph(params)
        timeout = music_mod.MUSIC_TIMEOUT
    else:
        raise ManjuError("E_VALIDATION", f"未知 job stage：{stage}")

    if should_cancel and should_cancel():
        raise JobCancelled()

    # persist graph for audit before submitting
    run_dir = root / "runs" / job["id"]
    (run_dir / "graph.json").write_text(json.dumps(graph, ensure_ascii=False, indent=1), encoding="utf-8")

    try:
        run_kind = "audio" if stage == "music" else (
            "image" if stage in ("assets", "keyframes") else "video"
        )
        res = _run_comfy(client, graph, kind=run_kind,
                         tmp_dir=tmp_dir, timeout=timeout, should_cancel=should_cancel,
                         on_prompt=on_prompt, on_heartbeat=on_heartbeat)
    except JobCancelled:
        raise
    except Exception as exc:
        # save failure evidence
        try:
            (run_dir / "error.json").write_text(json.dumps({"error": type(exc).__name__, "message": str(exc)},
                                                           ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass
        raise

    if stage == "music":
        from app.core import music as music_mod

        out_file = Path(music_mod.pick_output(res["files"]))
    else:
        out_file = Path(_pick_output(res["files"], image=stage in ("assets", "keyframes")))
    sha = _sha_file(out_file)
    conn = connect(settings.db_path)
    try:
        if stage == "assets":
            result = _register_asset(conn, settings, pid, job, params, out_file, sha, meta, res, info)
        elif stage == "keyframes":
            result = _register_keyframe(conn, settings, pid, job, params, out_file, sha, meta, res, info)
        elif stage == "video":
            result = _register_video(conn, settings, pid, job, params, out_file, sha, meta, res, info)
        else:
            from app.core import music as music_mod

            result = music_mod.register_music(conn, settings, pid, job, params, out_file, sha, meta, res, info)
    finally:
        conn.close()
    # keep graph/response next to the run for audit
    try:
        (run_dir / "response.json").write_text(
            json.dumps({"prompt_id": res["prompt_id"], "files": res["files"], "meta": meta},
                       ensure_ascii=False, indent=1), encoding="utf-8")
    except Exception:
        pass
    return result


def _register_asset(conn, settings: Settings, pid: str, job: dict, params: dict, out_file: Path,
                    sha: str | None, meta: dict, res: dict, info: dict) -> dict:
    root = _project_root(settings, pid)
    asset_id = params["asset_id"]
    asset = conn.execute("SELECT * FROM assets WHERE id=? AND project_id=?", (asset_id, pid)).fetchone()
    if not asset:
        raise ManjuError("E_NOT_FOUND", f"资产不存在：{asset_id}", http_status=404)
    with transaction(conn):
        ver = conn.execute("SELECT COALESCE(MAX(version),0)+1 AS v FROM asset_versions WHERE asset_id=?",
                           (asset_id,)).fetchone()["v"]
        dest_dir = root / params.get("target_dir", f"01_assets/{asset['kind']}")
        dest_dir.mkdir(parents=True, exist_ok=True)
        ext = out_file.suffix or ".png"
        dest = dest_dir / f"{params.get('target_stem') or _safe(asset['name'])}_v{ver}{ext}"
        shutil.copy2(out_file, dest)
        av_id = new_id("av")
        now = now_iso()
        image = params.get("image") or {}
        p = {k: image.get(k) for k in ("base", "clip", "vae", "loras", "steps", "cfg", "sampler",
                                       "scheduler", "size", "engine", "sizes", "min_mp", "negative", "pe")
             if image.get(k) is not None}
        p.update({"prompt": params["prompt"], "seed": params["seed"], "role": params["role"],
                  "prompt_used": meta.get("prompt_used") or params["prompt"],
                  "mode": params.get("mode"), "workflow_id": params.get("workflow_id"),
                  "workflow_name": params.get("workflow_name"), "workflow_sha": params.get("workflow_sha"),
                  "workflow_images": params.get("workflow_images") or {},
                  "plan_hash": params.get("plan_hash"), "graph_meta": meta,
                  "prompt_id": res["prompt_id"], "recipe_id": params.get("recipe_id")})
        conn.execute(
            "INSERT INTO asset_versions(id,asset_id,version,recipe_id,engine,combo_hash,role,ward,lang,"
            "params_json,prompt_text,image_path,sha256,status,seed,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (av_id, asset_id, ver, params.get("recipe_id"), params.get("engine"),
             job.get("combo_hash") or hashing.combo_hash(image), params["role"], "", "", store._dump(p),
             meta.get("prompt_used") or params["prompt"],
             str(dest), sha, "candidate", params["seed"], now),
        )
        select = False
        if not asset["selected_version_id"]:
            conn.execute("UPDATE assets SET selected_version_id=?, updated_at=? WHERE id=?", (av_id, now, asset_id))
            select = True
        conn.execute("UPDATE asset_versions SET status=? WHERE id=?", ("selected" if select else "candidate", av_id))
        _artifact(conn, pid=pid, job=job, kind="asset", role=params["role"], path=str(dest),
                  sha=sha, meta={"version": ver, "asset_id": asset_id, "asset_name": asset["name"],
                                 "engine": params.get("engine"), "recipe_id": params.get("recipe_id"),
                                 "mode": params.get("mode"), "workflow_id": params.get("workflow_id"),
                                 "workflow_name": params.get("workflow_name"),
                                 "plan_hash": params.get("plan_hash"), "prompt_id": res["prompt_id"],
                                 "graph_meta": meta})
        store._event(conn, pid, "asset.generated", actor="system",
                     payload={"asset_id": asset_id, "name": asset["name"], "version": ver,
                              "version_id": av_id, "selected": select, "path": str(dest),
                              "job_id": job.get("id")})
    return {"kind": "asset", "asset_id": asset_id, "version": ver, "version_id": av_id,
            "path": str(dest), "sha256": sha, "selected": select, "prompt_id": res["prompt_id"],
            "meta": meta}


def _register_keyframe(conn, settings: Settings, pid: str, job: dict, params: dict, out_file: Path,
                       sha: str | None, meta: dict, res: dict, info: dict) -> dict:
    """Register a generated keyframe into its material card (one image per card).

    Re-running a card replaces its existing image row in place (old file moved
    to ``02_keyframes/_superseded``), so the visible keyframe count never grows
    from re-generations.  New cards/images are appended only when explicitly
    added by the owner.
    """
    root = _project_root(settings, pid)
    seg_id = params["segment_id"]
    seg = conn.execute("SELECT * FROM segments WHERE id=? AND project_id=?", (seg_id, pid)).fetchone()
    if not seg:
        raise ManjuError("E_NOT_FOUND", f"段不存在：{seg_id}", http_status=404)
    card_id = str(params.get("card_id") or "").strip()
    card = conn.execute("SELECT * FROM keyframe_cards WHERE id=? AND project_id=?", (card_id, pid)).fetchone() if card_id else None
    if card is None:
        card = kcards.ensure_default_card(conn, settings, pid, seg_id)
        card_id = card["id"]
    card = dict(card)
    removed_paths: list[Path] = []
    overwritten = False
    removed_duplicates = 0
    archived_path: str | None = None
    existing = conn.execute("SELECT * FROM keyframes WHERE card_id=?", (card_id,)).fetchone()
    with transaction(conn):
        shot_id = params.get("shot_id") or seg["shot_id"]
        if not shot_id:
            existing_shot = conn.execute("SELECT id FROM shots WHERE episode_id=? AND idx=?",
                                         (seg["episode_id"], seg["idx"])).fetchone()
            if existing_shot:
                shot_id = existing_shot["id"]
            else:
                shot_id = new_id("h")
                conn.execute("INSERT INTO shots(id,episode_id,idx,code,spec_json) VALUES (?,?,?,?,?)",
                             (shot_id, seg["episode_id"], seg["idx"], shot_code(seg["idx"]),
                              store._dump({"auto": True, "from": "keyframe", "seg": seg["idx"]})))
            conn.execute("UPDATE segments SET shot_id=? WHERE id=?", (shot_id, seg_id))
        role = "first"
        linked = conn.execute(
            "SELECT DISTINCT k.* FROM keyframes k LEFT JOIN keyframe_links kl ON kl.keyframe_id=k.id "
            "WHERE k.project_id=? AND (kl.segment_id=? OR k.segment_id=?) "
            "ORDER BY k.version DESC, k.created_at DESC",
            (pid, seg_id, seg_id),
        ).fetchall()
        # Legacy imported placeholders are not real candidates: remove the ones
        # that are not the card's current image (that one is overwritten below).
        legacy_rows = [
            r for r in linked
            if (str(r["engine"] or "") == "legacy" or str(r["status"] or "") == "legacy_missing")
            and (existing is None or r["id"] != existing["id"])
        ]
        if legacy_rows:
            legacy_ids = {r["id"] for r in legacy_rows}
            for row in legacy_rows:
                conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (row["id"],))
                other_links = conn.execute("SELECT COUNT(*) c FROM keyframe_links WHERE keyframe_id=?",
                                           (row["id"],)).fetchone()["c"]
                other_selected = conn.execute("SELECT COUNT(*) c FROM segments WHERE selected_keyframe_id=? AND id<>?",
                                              (row["id"], seg_id)).fetchone()["c"]
                if other_links == 0 and other_selected == 0:
                    conn.execute("DELETE FROM artifacts WHERE project_id=? AND path=?", (pid, str(row["image_path"] or "")))
                    conn.execute("DELETE FROM keyframes WHERE id=?", (row["id"],))
                    old_path = deletion.safe_project_path(settings, pid, row["image_path"]) if row["image_path"] else None
                    if old_path is not None:
                        removed_paths.append(old_path)
                    removed_duplicates += 1
            linked = [r for r in linked if r["id"] not in legacy_ids]
        kf = params.get("keyframe") or {}
        prompt_text = str(info.get("prompt") or params["prompt"])
        p = {k: kf.get(k) for k in ("engine", "base", "clip", "vae", "loras", "steps", "cfg",
                                    "sampler", "scheduler", "size", "negative") if kf.get(k) is not None}
        p.update({"prompt": prompt_text, "seed": params["seed"], "refs": info.get("refs") or [],
                  "mode": params.get("mode"),
                  "prompt_source": params.get("prompt_source"),
                  "prompt_is_final": bool(params.get("prompt_is_final")),
                  "refs_sha": params.get("refs_sha"),
                  "workflow_id": params.get("workflow_id"), "workflow_name": params.get("workflow_name"),
                  "workflow_sha": params.get("workflow_sha"),
                  "workflow_images": params.get("workflow_images") or {},
                  "base_role": params.get("base_role"), "t2i_fallback": bool(info.get("fallback")),
                  "plan_hash": params.get("plan_hash"), "graph_meta": meta, "prompt_id": res["prompt_id"],
                  "recipe_id": params.get("recipe_id"), "card_id": card_id})
        engine_val = info.get("engine") or meta.get("keyframe_engine") or params.get("engine")
        combo = job.get("combo_hash") or hashing.combo_hash(kf)
        refs_json = store._dump([{"path": r, "role": "ref"} for r in (info.get("refs") or [])])
        now = now_iso()
        dest_dir = root / "02_keyframes"
        dest_dir.mkdir(parents=True, exist_ok=True)
        ext = out_file.suffix or ".png"

        if existing is not None:
            overwritten = True
            old_id = existing["id"]
            is_legacy_existing = (str(existing["engine"] or "") == "legacy"
                                  or str(existing["status"] or "") == "legacy_missing")
            # A legacy placeholder is replaced by the first real keyframe and
            # keeps version 1 (it was never a real generated version).
            old_version = 0 if is_legacy_existing else int(existing["version"] or 0)
            ver = conn.execute(
                "SELECT COALESCE(MAX(version),0)+1 AS v FROM keyframes WHERE shot_id=? AND role=? AND id<>?",
                (shot_id, role, old_id),
            ).fetchone()["v"]
            if linked:
                ver = max(ver, max((int(r["version"] or 0) for r in linked if r["id"] != old_id), default=0) + 1)
            ver = max(ver, old_version + 1)
            while True:
                dest = dest_dir / f"{seg['code']}_v{ver}{ext}"
                if not dest.exists():
                    break
                ver += 1
            # Archive the replaced image (recoverable) and drop its artifact row.
            archived_path = kcards.archive_keyframe_file(conn, settings, pid, existing)
            if existing["image_path"]:
                conn.execute("DELETE FROM artifacts WHERE project_id=? AND path=?", (pid, str(existing["image_path"])))
            shutil.copy2(out_file, dest)
            conn.execute(
                "UPDATE keyframes SET shot_id=?, segment_id=NULL, card_id=?, role=?, idx=0, version=?, "
                "recipe_id=?, combo_hash=?, engine=?, params_json=?, prompt_text=?, source_refs_json=?, "
                "base_role=?, image_path=?, sha256=?, status='selected', seed=?, created_at=? WHERE id=?",
                (shot_id, card_id, role, ver, params.get("recipe_id"), combo, engine_val, store._dump(p),
                 prompt_text, refs_json, params.get("base_role"), str(dest), sha, params["seed"], now, old_id),
            )
            kf_id = old_id
        else:
            ver = conn.execute("SELECT COALESCE(MAX(version),0)+1 AS v FROM keyframes WHERE shot_id=? AND role=?",
                               (shot_id, role)).fetchone()["v"]
            if linked:
                ver = max(ver, max(int(r["version"] or 0) for r in linked) + 1)
            while True:
                dest = dest_dir / f"{seg['code']}_v{ver}{ext}"
                if not dest.exists():
                    break
                ver += 1
            shutil.copy2(out_file, dest)
            kf_id = new_id("k")
            conn.execute(
                "INSERT INTO keyframes(id,project_id,shot_id,segment_id,role,idx,version,ward,recipe_id,combo_hash,"
                "engine,params_json,prompt_text,source_refs_json,base_role,image_path,sha256,status,seed,created_at,card_id) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (kf_id, pid, shot_id, None, role, 0, ver, "", params.get("recipe_id"), combo,
                 engine_val, store._dump(p), prompt_text, refs_json,
                 params.get("base_role"), str(dest), sha, "selected", params["seed"], now, card_id),
            )
        conn.execute("DELETE FROM keyframe_links WHERE keyframe_id=?", (kf_id,))
        conn.execute("INSERT OR IGNORE INTO keyframe_links(keyframe_id,segment_id,ord,role) VALUES (?,?,?,?)",
                     (kf_id, seg_id, 0, role))
        conn.execute("UPDATE keyframe_cards SET segment_id=?, updated_at=? WHERE id=?", (seg_id, now, card_id))

        old_selected = seg["selected_keyframe_id"]
        if old_selected and old_selected != kf_id:
            other_sel = conn.execute("SELECT COUNT(*) c FROM segments WHERE selected_keyframe_id=? AND id<>?",
                                     (old_selected, seg_id)).fetchone()["c"]
            if other_sel == 0:
                conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (old_selected,))
        conn.execute("UPDATE segments SET selected_keyframe_id=? WHERE id=?", (kf_id, seg_id))
        for old in linked:
            if old["id"] == kf_id:
                continue
            other_sel = conn.execute("SELECT COUNT(*) c FROM segments WHERE selected_keyframe_id=? AND id<>?",
                                     (old["id"], seg_id)).fetchone()["c"]
            if other_sel == 0 and str(old["status"] or "") == "selected":
                conn.execute("UPDATE keyframes SET status='candidate' WHERE id=?", (old["id"],))
        conn.execute("UPDATE keyframes SET status='selected' WHERE id=?", (kf_id,))
        down_stale = []
        if seg["selected_clip_id"]:
            down_stale = [{"stage": "video", "reasons": ["keyframe regenerated"]},
                          {"stage": "finish", "reasons": ["keyframe regenerated"]}]
        _seg_stage_update(conn, seg_id, stage="keyframes", plan_hash=params.get("plan_hash"),
                          stage_hash=params.get("stage_plan_hash"), add_stale=down_stale)
        _artifact(conn, pid=pid, job=job, kind="keyframe", role="first", path=str(dest), sha=sha,
                  meta={"keyframe_id": kf_id, "card_id": card_id, "segment_id": seg_id, "version": ver,
                        "overwritten": overwritten, "removed_duplicates": removed_duplicates,
                        "archived_path": archived_path,
                        "fallback": bool(info.get("fallback")), "engine": info.get("engine"),
                        "mode": params.get("mode"), "workflow_id": params.get("workflow_id"),
                        "workflow_name": params.get("workflow_name"),
                        "plan_hash": params.get("plan_hash"), "prompt_id": res["prompt_id"],
                        "graph_meta": meta})
        store._event(conn, pid, "keyframe.generated", actor="system",
                     payload={"keyframe_id": kf_id, "card_id": card_id, "segment_id": seg_id, "ep": params["ep"],
                              "seg": params["seg"], "version": ver, "selected": True,
                              "overwritten": overwritten, "removed_duplicates": removed_duplicates,
                              "archived_path": archived_path,
                              "fallback": bool(info.get("fallback")), "path": str(dest),
                              "job_id": job.get("id")})
    removed = deletion.remove_many(removed_paths)
    return {"kind": "keyframe", "keyframe_id": kf_id, "card_id": card_id, "segment_id": seg_id, "version": ver,
            "path": str(dest), "sha256": sha, "selected": True, "overwritten": overwritten,
            "removed_duplicates": removed_duplicates, "archived_path": archived_path,
            "fallback": bool(info.get("fallback")), "prompt_id": res["prompt_id"],
            "meta": meta, "removed": removed}


def _register_video(conn, settings: Settings, pid: str, job: dict, params: dict, out_file: Path,
                    sha: str | None, meta: dict, res: dict, info: dict) -> dict:
    root = _project_root(settings, pid)
    seg_id = params["segment_id"]
    seg = conn.execute("SELECT * FROM segments WHERE id=? AND project_id=?", (seg_id, pid)).fetchone()
    if not seg:
        raise ManjuError("E_NOT_FOUND", f"段不存在：{seg_id}", http_status=404)
    with transaction(conn):
        ver = conn.execute("SELECT COALESCE(MAX(version),0)+1 AS v FROM clips WHERE segment_id=?",
                           (seg_id,)).fetchone()["v"]
        dest_dir = root / "04_clips"
        dest_dir.mkdir(parents=True, exist_ok=True)
        ext = out_file.suffix or ".mp4"
        dest = dest_dir / f"{seg['code']}_v{ver}{ext}"
        shutil.copy2(out_file, dest)
        cid = new_id("c")
        now = now_iso()
        video = params.get("video") or {}
        p = {k: video.get(k) for k in ("base", "clip", "clip_type", "vae", "audio_vae", "loras", "steps",
                                       "cfg", "sampler", "scheduler", "shift", "size", "accelerator_kind",
                                       "accelerator_mode", "quality_profile", "corrector", "refmod")
             if video.get(k) is not None}
        p.update({"prompt": params["prompt"], "prompt_version": params.get("prompt_version"),
                  "seed": params["seed"], "mode": params["mode"], "refs": info.get("refs") or [],
                  "first_frame": info.get("first_frame"), "last_frame": info.get("last_frame"),
                  "duration_sec": params["duration_sec"], "plan_hash": params.get("plan_hash"),
                  "graph_meta": meta, "prompt_id": res["prompt_id"], "recipe_id": params.get("recipe_id")})
        if params.get("video_continuity"):
            p["video_continuity"] = params.get("video_continuity")
        if info.get("continuity"):
            p["continuity"] = info.get("continuity")
        frames = meta if isinstance(meta, dict) else {}
        frames_n = frames.get("snapped_frames") or frames.get("requested_frames")
        conn.execute(
            "INSERT INTO clips(id,project_id,segment_id,branch_id,kind,version,recipe_id,combo_hash,plan_hash,"
            "stage_plan_hash,mode,params_json,video_path,sha256,duration_sec,frames,fps,width,height,prompt_hash,"
            "keyframe_sha,asset_sha,refs_json,deps_json,run_id,job_id,seed,status,qc_json,created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (cid, pid, seg_id, job.get("branch_id"), "single", ver, params.get("recipe_id"),
             hashing.combo_hash(video), params.get("plan_hash"), params.get("stage_plan_hash"),
             params["mode"], store._dump(p), str(dest), sha, params["duration_sec"],
             frames_n, params.get("fps"), (params.get("size") or [None, None])[0],
             (params.get("size") or [None, None])[1], params.get("prompt_hash"),
             params.get("keyframe_sha"), params.get("asset_sha"),
             store._dump([{"path": r} for r in (info.get("refs") or [])]),
             store._dump({"plan_hash": params.get("plan_hash"), "graph_meta": meta}),
             job.get("run_id"), job.get("id"), params["seed"], "candidate", "{}", now),
        )
        select = not bool(seg["selected_clip_id"])
        if select:
            conn.execute("UPDATE segments SET selected_clip_id=?, status=? WHERE id=?",
                         (cid, "video_ready", seg_id))
            conn.execute("UPDATE clips SET status='selected' WHERE id=?", (cid,))
            # A new selected video changes the tail frame consumed by the next
            # segment when that segment has "接上一段尾帧" enabled.
            continuity.mark_dependents_stale(conn, seg_id, reason="上一段视频已生成（接上段尾帧）")
        finish_stale = []
        if conn.execute("SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1", (pid,)).fetchone():
            finish_stale = [{"stage": "finish", "reasons": ["video updated"]}]
        _seg_stage_update(conn, seg_id, stage="video", plan_hash=params.get("plan_hash"),
                          stage_hash=params.get("stage_plan_hash"), add_stale=finish_stale)
        _artifact(conn, pid=pid, job=job, kind="clip", role="video", path=str(dest), sha=sha,
                  meta={"clip_id": cid, "segment_id": seg_id, "version": ver,
                        "engine": params.get("engine"), "recipe_id": params.get("recipe_id"),
                        "plan_hash": params.get("plan_hash"), "prompt_id": res["prompt_id"],
                        "graph_meta": meta})
        store._event(conn, pid, "video.generated", actor="system",
                     payload={"clip_id": cid, "segment_id": seg_id, "ep": params["ep"],
                              "seg": params["seg"], "version": ver, "selected": select,
                              "path": str(dest), "job_id": job.get("id")})
    return {"kind": "clip", "clip_id": cid, "segment_id": seg_id, "version": ver,
            "path": str(dest), "sha256": sha, "selected": select,
            "prompt_id": res["prompt_id"], "meta": meta}


__all__ = [
    "JobCancelled", "plan_asset_jobs", "plan_keyframe_jobs", "plan_video_jobs", "execute_job",
]
