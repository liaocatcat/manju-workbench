"""Import, analyse, bind and run ComfyUI **API-format** workflows.

Scope
-----
The workbench lets a user drop in a ComfyUI workflow exported with
``Save (API Format)`` / 「导出 (API)」 — a flat mapping::

    {"3": {"class_type": "KSampler", "inputs": {...}}, ...}

or the same mapping wrapped in ``{"prompt": {...}}``.  The canvas (UI) format
(``{"nodes": [...], "links": [...]}``) is *rejected* with a clear Chinese hint
because it cannot be submitted to ``POST /prompt``.

What this module does
---------------------
* :func:`parse_api_workflow` — validate + normalise the graph (never mutates
  the caller's object).
* :func:`analyze_and_bind` / :func:`analyze_graph` — detect kind (image/video),
  node list, missing custom nodes (best-effort ``/object_info`` probe, never
  fails offline), prompt / negative prompt candidates, LoadImage inputs,
  seed/steps/cfg/width/height, models, LoRAs, output nodes and output prefix;
  build editable *bindings*.
* :func:`apply_bindings` — apply bindings / run overrides onto a deep copy of
  the graph (scalars, linked fields, image upload names, output prefix).
* JSON persistence under ``<data_dir>/workflows.json`` and
  ``<data_dir>/workflow_runs.json`` (thread lock + atomic replace).
* :func:`start_run` — validate the request synchronously, persist a queued run
  and execute it in a **dedicated background thread** (never the main Worker
  queue, never blocking the HTTP request).  Only the local ComfyUI (8188 by
  default) is supported; if it is offline the run is marked ``failed`` with a
  clear ``E_COMFY_OFFLINE`` error instead of hanging.

The module is deliberately independent from the project DB / main Worker: a
workflow run is a standalone GPU job whose outputs live under
``<exports_dir>/workflows/<workflow_id>/<run_id>/`` and are served by the
workflow media route (the existing ``/api/media`` route only serves
``projects/``, so a separate route is provided).
"""
from __future__ import annotations

import copy
import json
import math
import os
import re
import shutil
import socket
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import quote, urlparse

import httpx

from app.adapters.comfy.client import (
    ComfyCancelled,
    ComfyClient,
    ComfyError,
    ComfyOffline,
    ComfyOutputMissing,
    extract_output_refs,
)
from app.core.ids import new_id, now_iso
from app.errors import ConflictError, ManjuError, NotFoundError, ValidationError

TZ = timezone(timedelta(hours=8))

SCHEMA_VERSION = 1
WORKFLOWS_FILE = "workflows.json"
RUNS_FILE = "workflow_runs.json"
RUNS_DIR_NAME = "workflows"

#: Default wait budget for one run (seconds); video jobs can be slow.
DEFAULT_RUN_TIMEOUT = 1800.0
#: Poll interval used by the run worker (seconds).
RUN_POLL_INTERVAL = 0.25

_UNSET = object()

# --------------------------------------------------------------------------- constants

IMAGE_SAVE_CLASSES = {
    "SaveImage", "SaveImageAdvanced", "PreviewImage", "SaveAnimatedGIF",
    "SaveAnimatedPNG", "ImageSave",
}
VIDEO_SAVE_CLASSES = {
    "SaveVideo", "VHS_VideoCombine", "SaveAnimatedWEBP", "SaveWEBM",
}
SAVE_OUTPUT_CLASSES = IMAGE_SAVE_CLASSES | VIDEO_SAVE_CLASSES

_VIDEO_HINT_CLASSES = VIDEO_SAVE_CLASSES | {"CreateVideo", "MiniMaxH3Unified", "MiniMaxH3TurboSampler"}
_IMAGE_ONLY_H3_CLASSES = {
    "MiniMaxH3ImageConditioning", "PH3ImageConditioning", "MiniMaxH3SigmaShift",
    "MiniMaxH3TurboLoRA", "MiniMaxH3ImageToVideoTail",
}

#: Nodes that *compute* a value instead of holding a literal — never bind them
#: as a primitive target; bind the consumer field and override the link.
_COMPUTE_CLASSES = {
    "ResolutionSelector", "YL_Resolution", "ComfyMathExpression", "TextGenerate",
    "PreviewAny", "ComfySwitchNode", "ManualSigmas", "SplitSigmas",
    "ConditioningZeroOut", "ConditioningCombine", "ConditioningConcat",
}

#: Nodes that are considered "literal carriers" for text prompts.
_TEXT_PRIMITIVE_CLASSES = {
    "YL_Prompt", "PrimitiveString", "PrimitiveStringMultiline", "String Literal",
    "String Literal (Multiline)", "Text String", "String",
}
#: Classes we never treat as a primitive carrier (they consume / transform).
_NON_PRIMITIVE_TOKENS = (
    "Encode", "Sampler", "Save", "Loader", "Preview", "Switch", "Generate",
    "Feed", "Condition", "Guide", "Director", "Upscal", "Cache", "Latent",
)

_BINDING_KEYS = ("prompt", "negative_prompt", "seed", "steps", "cfg", "width", "height", "output_prefix")
_PARAM_KEYS = ("seed", "steps", "cfg", "width", "height", "output_prefix")

#: kind_hint accepted values.
_KIND_HINTS = ("auto", "image", "video")

#: Serialises reads/writes of both JSON stores and the active-run registry.
_STORE_LOCK = threading.RLock()

#: run_id -> {"cancel": Event, "client": ComfyClient|None, "prompt_id": str|None,
#:            "polls": int, "started": float, "thread": Thread|None}
_ACTIVE_RUNS: dict[str, dict[str, Any]] = {}


# ===========================================================================
# Small helpers
# ===========================================================================
def _iso_now() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def _nid_key(nid: Any) -> tuple[int, int, str]:
    """Natural-ish ordering for node ids: numeric ids first, then strings."""
    s = str(nid)
    if s.isdigit():
        return (0, int(s), "")
    return (1, 0, s)


def _is_link(value: Any) -> bool:
    """True for ComfyUI link refs like ``["12", 0]``."""
    return (
        isinstance(value, (list, tuple))
        and len(value) == 2
        and isinstance(value[0], (str, int))
        and not isinstance(value[0], bool)
        and isinstance(value[1], int)
        and not isinstance(value[1], bool)
    )


def _is_scalar(value: Any) -> bool:
    return isinstance(value, (str, int, float, bool)) and not isinstance(value, list)


def _link_pair(link: Any) -> tuple[str, int] | None:
    if not _is_link(link):
        return None
    return str(link[0]), int(link[1])


def _node_of(graph: dict, nid: Any) -> dict | None:
    node = graph.get(str(nid))
    return node if isinstance(node, dict) else None


def _class_of(graph: dict, nid: Any) -> str:
    node = _node_of(graph, nid)
    return str((node or {}).get("class_type") or "")


def _inputs_of(graph: dict, nid: Any) -> dict:
    node = _node_of(graph, nid)
    inputs = (node or {}).get("inputs")
    return inputs if isinstance(inputs, dict) else {}


def _title_of(graph: dict, nid: Any) -> str:
    node = _node_of(graph, nid) or {}
    meta = node.get("_meta")
    if isinstance(meta, dict) and meta.get("title"):
        return str(meta["title"])
    return str(node.get("class_type") or nid)


def _node_ids(graph: dict) -> list[str]:
    return sorted((str(k) for k in graph.keys()), key=_nid_key)


def _as_str(value: Any, default: str = "") -> str:
    if value is None:
        return default
    return str(value)


# ===========================================================================
# 1. Parse / validate ComfyUI API JSON
# ===========================================================================
def _looks_like_node_map(obj: Any) -> bool:
    return (
        isinstance(obj, dict)
        and bool(obj)
        and all(isinstance(v, dict) and isinstance(v.get("class_type"), str) and v.get("class_type") for v in obj.values())
    )


_UI_FORMAT_FIX = (
    "请在 ComfyUI 里使用「工作流 → 导出 (API)」或旧版菜单「Save (API Format)」导出 API JSON；"
    "画布 UI 格式（带 nodes/links）不能直接提交给 /prompt。"
)


def parse_api_workflow(raw: Any) -> tuple[dict, bool]:
    """Validate and normalise a ComfyUI API workflow.

    Returns ``(graph, wrapped)`` where ``wrapped`` is True when the input used
    the ``{"prompt": {...}}`` envelope.  Raises :class:`ValidationError` with a
    Chinese message + fix hint for UI-format or malformed input.
    """
    wrapped = False
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            raise ValidationError(
                "工作流 JSON 为空",
                fix=_UI_FORMAT_FIX,
            )
        try:
            raw = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValidationError(
                "JSON 解析失败：%s（第 %s 行第 %s 列）" % (exc.msg, exc.lineno, exc.colno),
                fix="检查 JSON 是否完整、引号/逗号是否成对；建议直接粘贴 ComfyUI 导出的原始文件内容。",
            ) from exc

    if isinstance(raw, list):
        raise ValidationError(
            "工作流顶层是数组，不是 ComfyUI API 格式",
            fix=_UI_FORMAT_FIX,
        )
    if not isinstance(raw, dict):
        raise ValidationError(
            "工作流必须是 JSON 对象（node_id → {class_type, inputs}）",
            fix=_UI_FORMAT_FIX,
        )
    if not raw:
        raise ValidationError("工作流是空对象，没有任何节点", fix=_UI_FORMAT_FIX)

    # {"prompt": {...}, "client_id": ...} envelope — only when the outer object
    # itself is not a node map (a node could theoretically be named "prompt").
    if not _looks_like_node_map(raw) and isinstance(raw.get("prompt"), dict):
        inner = raw["prompt"]
        if isinstance(inner.get("nodes"), list) and isinstance(inner.get("links"), list):
            raise ValidationError("这是 ComfyUI 画布（UI）格式，不是 API 格式：nodes/links 数组不能提交运行", fix=_UI_FORMAT_FIX)
        if inner:
            raw = inner
            wrapped = True

    # Canvas / UI format: top-level nodes[] + links[].
    if isinstance(raw.get("nodes"), list) and isinstance(raw.get("links"), list):
        raise ValidationError(
            "这是 ComfyUI 画布（UI）格式，不是 API 格式：顶层包含 nodes/links 数组",
            fix=_UI_FORMAT_FIX,
        )
    if isinstance(raw.get("nodes"), list) and not _looks_like_node_map(raw):
        raise ValidationError(
            "这是 ComfyUI 画布（UI）格式（顶层有 nodes 数组），不是 API 格式",
            fix=_UI_FORMAT_FIX,
        )

    errors: list[str] = []
    clean: dict[str, dict] = {}
    for raw_id, node in raw.items():
        nid = str(raw_id)
        if not isinstance(node, dict):
            errors.append("节点 %s 不是对象（应为 {class_type, inputs}）" % nid)
            continue
        cls = node.get("class_type")
        if not isinstance(cls, str) or not cls.strip():
            errors.append("节点 %s 缺少 class_type" % nid)
            continue
        inputs = node.get("inputs", {})
        if inputs is None:
            inputs = {}
        if not isinstance(inputs, dict):
            errors.append("节点 %s 的 inputs 必须是对象" % nid)
            continue
        out: dict[str, Any] = {"class_type": cls.strip(), "inputs": dict(inputs)}
        meta = node.get("_meta")
        if isinstance(meta, dict) and meta:
            out["_meta"] = dict(meta)
        # Preserve unknown extra node keys (future ComfyUI additions) except
        # the two normalised above.
        for k, v in node.items():
            if k not in ("class_type", "inputs", "_meta"):
                out[k] = v
        clean[nid] = out

    if errors:
        raise ValidationError(
            "工作流结构不合法：" + "；".join(errors[:5]),
            errors=[{"code": "E_VALIDATION", "message": m} for m in errors],
            fix=_UI_FORMAT_FIX,
        )
    if not clean:
        raise ValidationError("工作流没有任何有效节点", fix=_UI_FORMAT_FIX)

    # A valid API graph must have at least one node with class_type (already
    # guaranteed).  A UI-format file with a single node would have failed above.
    return clean, wrapped


# ===========================================================================
# 2. Best-effort /object_info probe (never fails offline)
# ===========================================================================
def probe_object_info(comfy_url: str | None, *, timeout: float = 2.0, tcp_timeout: float = 0.35) -> set[str] | None:
    """Return the set of node classes known to ComfyUI, or ``None`` if offline.

    A short TCP pre-check avoids Windows' slow connect timeout on closed
    loopback ports.  Never raises; callers treat ``None`` as "not checked".
    """
    if not comfy_url:
        return None
    try:
        parsed = urlparse(str(comfy_url))
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        with socket.create_connection((host, port), timeout=tcp_timeout):
            pass
    except OSError:
        return None
    try:
        with httpx.Client(timeout=timeout, trust_env=False, verify=False) as client:
            resp = client.get(str(comfy_url).rstrip("/") + "/object_info")
        if resp.status_code != 200:
            return None
        data = resp.json()
        if isinstance(data, dict) and data:
            return {str(k) for k in data.keys()}
    except Exception:  # noqa: BLE001 - probe must never break import
        return None
    return None


# ===========================================================================
# 3. Value resolution helpers
# ===========================================================================
def _primitive_field_for(graph: dict, src_id: str, incoming_field: str, kind: str) -> str | None:
    """Return the literal field on ``src_id`` that can carry a primitive value.

    ``kind`` is one of ``text`` / ``int`` / ``float`` / ``prefix``.  Compute
    nodes (ResolutionSelector, ComfySwitchNode, …) return ``None``.
    """
    node = _node_of(graph, src_id)
    if not node:
        return None
    cls = str(node.get("class_type") or "")
    inp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    if cls in _COMPUTE_CLASSES:
        return None
    if any(tok in cls for tok in _NON_PRIMITIVE_TOKENS):
        return None

    if kind == "text":
        if cls == "YL_Prompt" and "prompt" in inp:
            return "prompt"
        if cls in _TEXT_PRIMITIVE_CLASSES:
            for f in ("value", "text", "prompt", "string"):
                if f in inp and _is_scalar(inp[f]):
                    return f
            return None
        for f in ("value", "text", "prompt", "string"):
            if f in inp and isinstance(inp[f], str):
                return f
        return None

    if kind in ("int", "float", "seed", "steps", "cfg"):
        for f in (incoming_field, "seed", "noise_seed", "steps", "cfg", "value", "int", "float", "number"):
            if f in inp and not _is_link(inp[f]) and isinstance(inp[f], (int, float)) and not isinstance(inp[f], bool):
                return f
        return None

    if kind == "prefix":
        for f in (incoming_field, "value", "text", "string", "filename_prefix"):
            if f in inp and isinstance(inp[f], str):
                return f
        return None
    return None


def _primitive_target(
    graph: dict, consumer_id: str, field: str, kind: str
) -> dict | None:
    """If ``consumer.field`` links (directly, or via PreviewAny without a
    switch) to a literal primitive node, return that primitive as target."""
    raw = _inputs_of(graph, consumer_id).get(field)
    if not _is_link(raw):
        return None
    src, _slot = _link_pair(raw) or ("", 0)
    node = _node_of(graph, src)
    if not node:
        return None
    cls = str(node.get("class_type") or "")
    f = _primitive_field_for(graph, src, field, kind)
    if f is not None:
        val = (node.get("inputs") or {}).get(f)
        if not _is_link(val):
            return {"node_id": src, "field": f, "current": val, "class_type": cls}
    if cls == "PreviewAny":
        # Follow a pure pass-through chain (no switch / compute in between).
        cur = (node.get("inputs") or {}).get("source")
        hops = 0
        while _is_link(cur) and hops < 8:
            hops += 1
            nxt, _ = _link_pair(cur) or ("", 0)
            n2 = _node_of(graph, nxt)
            if not n2:
                return None
            c2 = str(n2.get("class_type") or "")
            if c2 in _COMPUTE_CLASSES:
                return None
            f2 = _primitive_field_for(graph, nxt, field, kind)
            if f2 is not None:
                val = (n2.get("inputs") or {}).get(f2)
                if not _is_link(val):
                    return {"node_id": nxt, "field": f2, "current": val, "class_type": c2}
            if c2 == "PreviewAny":
                cur = (n2.get("inputs") or {}).get("source")
                continue
            return None
    return None


def _resolve_scalar(graph: dict, node_id: str, field: str, *, _seen: set[str] | None = None) -> tuple[Any, dict]:
    """Resolve a field to a scalar literal by following links.

    Returns ``(value_or_None, info)`` with ``info`` describing the chain
    (``linked``, ``source_node_id``, ``source_field``).  Compute nodes stop the
    chain with ``None``.
    """
    seen = set(_seen or ())
    if node_id in seen:
        return None, {"linked": True, "source_node_id": None, "source_field": None, "cycle": True}
    seen.add(node_id)
    inp = _inputs_of(graph, node_id)
    raw = inp.get(field)
    if not _is_link(raw):
        return raw, {"linked": False, "source_node_id": None, "source_field": None}
    cur = raw
    chain: list[str] = []
    hops = 0
    while _is_link(cur) and hops < 16:
        hops += 1
        pair = _link_pair(cur)
        if not pair:
            break
        src, _slot = pair
        if src in seen:
            return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain, "cycle": True}
        seen.add(src)
        chain.append(src)
        node = _node_of(graph, src)
        if not node:
            return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}
        cls = str(node.get("class_type") or "")
        ninp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        if cls == "PreviewAny":
            nxt = ninp.get("source")
            if _is_link(nxt):
                cur = nxt
                continue
            return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}
        if cls == "ComfySwitchNode":
            # Resolve the switch flag without treating the switch node itself as a cycle.
            sw, _info = _resolve_scalar(graph, src, "switch", _seen=seen - {src})
            branch = "on_true" if sw is True else "on_false"
            nxt = ninp.get(branch)
            if _is_link(nxt):
                cur = nxt
                continue
            if _is_scalar(nxt):
                return nxt, {"linked": True, "source_node_id": src, "source_field": branch, "chain": chain}
            return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}
        if cls == "PrimitiveBoolean" and isinstance(ninp.get("value"), bool):
            return ninp["value"], {"linked": True, "source_node_id": src, "source_field": "value", "chain": chain}
        if cls in _COMPUTE_CLASSES:
            return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}
        # generic primitive carrier
        kind = "text" if field in ("prompt", "negative_prompt", "text") else (
            "prefix" if field == "filename_prefix" else "int"
        )
        f = _primitive_field_for(graph, src, field, kind)
        if f is not None:
            val = ninp.get(f)
            if _is_link(val):
                cur = val
                continue
            return val, {"linked": True, "source_node_id": src, "source_field": f, "chain": chain}
        # Unknown producer (custom node output): stop.
        return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}
    return None, {"linked": True, "source_node_id": None, "source_field": None, "chain": chain}


# ===========================================================================
# 4. Kind / category / outputs / models
# ===========================================================================
def detect_kind(graph: dict, kind_hint: str = "auto") -> tuple[str, list[str]]:
    """Return ``(kind, reasons)``; ``kind`` is ``image`` or ``video``."""
    classes = [str((node or {}).get("class_type") or "") for node in graph.values()]
    hint = (kind_hint or "auto").strip().lower()
    if hint in ("image", "video"):
        return hint, ["按导入时指定的 kind_hint=%s" % hint]
    video_out = sorted({c for c in classes if c in VIDEO_SAVE_CLASSES})
    image_out = sorted({c for c in classes if c in IMAGE_SAVE_CLASSES})
    if video_out:
        return "video", ["输出节点：%s" % "、".join(video_out)]
    if image_out:
        return "image", ["输出节点：%s" % "、".join(image_out)]
    video_any = sorted({c for c in classes if c in _VIDEO_HINT_CLASSES})
    if video_any:
        return "video", ["视频类节点：%s" % "、".join(video_any)]
    h3_video = sorted({c for c in classes if c.startswith("MiniMaxH3") and c not in _IMAGE_ONLY_H3_CLASSES})
    if h3_video:
        return "video", ["H3 视频类节点：%s" % "、".join(h3_video)]
    return "image", ["未发现明确输出节点，默认按 image 处理"]


def _category(cls: str) -> str:
    if cls in SAVE_OUTPUT_CLASSES:
        return "output"
    if cls in ("LoadImage", "LoadImageMask", "LoadVideo", "LoadAudio", "LoadLatent") or cls.startswith("LoadImage"):
        return "input"
    if "Lora" in cls:
        return "lora"
    if cls in ("UNETLoader", "CheckpointLoaderSimple", "CLIPLoader", "VAELoader", "DualCLIPLoader",
               "CLIPVisionLoader", "ModelPatchLoader", "LoadH3Corrector", "MiniMaxH3TurboLoRA"):
        return "model"
    if "TextEncode" in cls or cls in ("CLIPTextEncode", "YL_Prompt"):
        return "encode"
    if any(t in cls for t in ("Sampler", "Scheduler", "RandomNoise", "BasicGuider", "ManualSigmas", "SplitSigmas")):
        return "sampler"
    if cls in ("VAEDecode", "VAEDecodeTiled", "VAEDecodeAudio", "VAEEncode"):
        return "decode"
    if cls in ("CreateVideo", "GetVideoComponents", "LTXVConcatAVLatent", "LTXVSeparateAVLatent"):
        return "video"
    return "other"


def _detect_outputs(graph: dict) -> list[dict]:
    out: list[dict] = []
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        if cls not in SAVE_OUTPUT_CLASSES:
            continue
        inp = _inputs_of(graph, nid)
        prefix: Any = None
        if "filename_prefix" in inp:
            prefix, _ = _resolve_scalar(graph, nid, "filename_prefix")
        out.append({
            "node_id": nid,
            "class_type": cls,
            "kind": "video" if cls in VIDEO_SAVE_CLASSES else "image",
            "filename_prefix": prefix if isinstance(prefix, str) else None,
            "title": _title_of(graph, nid),
        })
    return out


def _detect_models(graph: dict) -> dict:
    models: dict[str, list[str]] = {"unet": [], "checkpoint": [], "clip": [], "vae": [], "other": []}
    loras: list[dict] = []
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        inp = _inputs_of(graph, nid)
        for field, value in inp.items():
            if _is_link(value):
                continue
            if not isinstance(value, str) or not value.strip():
                continue
            v = value.strip()
            if field == "unet_name":
                models["unet"].append(v)
            elif field == "ckpt_name":
                models["checkpoint"].append(v)
            elif field in ("clip_name", "clip_name1", "clip_name2", "clip_name3"):
                models["clip"].append(v)
            elif field == "vae_name":
                models["vae"].append(v)
            elif field in ("model_name", "control_net_name", "patch_name", "upscale_model_name"):
                models["other"].append(v)
        if "lora_name" in inp:
            lora_name, _ = _resolve_scalar(graph, nid, "lora_name")
            if isinstance(lora_name, str) and lora_name.strip():
                sm, _ = _resolve_scalar(graph, nid, "strength_model")
                if not isinstance(sm, (int, float)):
                    # MiniMaxH3TurboLoRA uses "strength" instead of "strength_model".
                    sm, _ = _resolve_scalar(graph, nid, "strength")
                sc, _ = _resolve_scalar(graph, nid, "strength_clip")
                loras.append({
                    "node_id": nid,
                    "class_type": cls,
                    "lora_name": lora_name.strip(),
                    "strength_model": sm if isinstance(sm, (int, float)) else None,
                    "strength_clip": sc if isinstance(sc, (int, float)) else None,
                })
    for k in models:
        models[k] = list(dict.fromkeys(models[k]))
    return {"models": models, "loras": loras}


def _detect_images(graph: dict) -> list[dict]:
    out: list[dict] = []
    idx = 0
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        if cls != "LoadImage" and cls != "LoadImageMask" and not cls.startswith("LoadImage"):
            continue
        inp = _inputs_of(graph, nid)
        if "image" not in inp:
            continue
        idx += 1
        cur, _ = _resolve_scalar(graph, nid, "image")
        key = "image_%d" % idx
        label = "图片 %d（%s #%s）" % (idx, cls, nid)
        out.append({
            "key": key,
            "node_id": nid,
            "class_type": cls,
            "image": cur if isinstance(cur, str) else None,
            "label": label,
            "title": _title_of(graph, nid),
        })
    return out


def _detect_samplers(graph: dict) -> list[dict]:
    out: list[dict] = []
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        inp = _inputs_of(graph, nid)
        interesting = any(t in cls for t in ("Sampler", "Scheduler", "RandomNoise", "BasicGuider", "ManualSigmas", "SplitSigmas")) or any(
            f in inp for f in ("seed", "noise_seed", "steps", "cfg")
        )
        if not interesting:
            continue
        entry: dict[str, Any] = {"node_id": nid, "class_type": cls, "title": _title_of(graph, nid)}
        for f in ("seed", "noise_seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"):
            if f in inp:
                val, _ = _resolve_scalar(graph, nid, f)
                if _is_scalar(val):
                    entry[f] = val
        out.append(entry)
    return out


# ===========================================================================
# 5. Binding detection
# ===========================================================================
def _target(
    graph: dict,
    *,
    consumer_id: str,
    field: str,
    kind: str,
    primitive_kind: str | None = None,
    size_estimate: bool = False,
) -> dict:
    """Build a target descriptor for ``consumer_id.field``.

    If the field is linked to a literal primitive, target that primitive
    instead (so the value flows to every consumer).  If linked to a compute
    node (ResolutionSelector, switch chain, …), target the consumer field and
    record the resolved/estimated ``current`` value.
    """
    node = _node_of(graph, consumer_id) or {}
    cls = str(node.get("class_type") or "")
    inp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    raw = inp.get(field)
    linked = _is_link(raw)
    prim = _primitive_target(graph, consumer_id, field, primitive_kind or kind) if linked else None
    if prim is not None:
        return {
            "node_id": str(prim["node_id"]),
            "field": str(prim["field"]),
            "class_type": str(prim.get("class_type") or ""),
            "current": prim.get("current"),
            "linked": False,
            "consumer_node_id": consumer_id,
            "consumer_field": field,
            "consumer_class_type": cls,
            "estimated": False,
            "role": "positive" if kind == "text" else "",
        }
    if linked and size_estimate and field in ("width", "height"):
        est = _estimate_resolution(graph, raw)
        if est is not None:
            w, h, info = est
            return {
                "node_id": consumer_id,
                "field": field,
                "class_type": cls,
                "current": w if field == "width" else h,
                "linked": True,
                "consumer_node_id": consumer_id,
                "consumer_field": field,
                "consumer_class_type": cls,
                "estimated": True,
                "source_node_id": info.get("source_node_id"),
                "role": "",
            }
    cur, info = _resolve_scalar(graph, consumer_id, field)
    return {
        "node_id": consumer_id,
        "field": field,
        "class_type": cls,
        "current": cur,
        "linked": linked,
        "consumer_node_id": consumer_id,
        "consumer_field": field,
        "consumer_class_type": cls,
        "estimated": False,
        "source_node_id": info.get("source_node_id"),
        "role": "positive" if kind == "text" else "",
    }


def _estimate_resolution(graph: dict, link: Any) -> tuple[int, int, dict] | None:
    """Estimate width/height from ResolutionSelector / YL_Resolution inputs."""
    pair = _link_pair(link)
    if not pair:
        return None
    src, _slot = pair
    node = _node_of(graph, src)
    if not node:
        return None
    cls = str(node.get("class_type") or "")
    if cls not in ("ResolutionSelector", "YL_Resolution"):
        return None
    inp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    try:
        mp = float(inp.get("megapixels") or 0)
    except (TypeError, ValueError):
        mp = 0.0
    if mp <= 0:
        return None
    aspect = str(inp.get("aspect_ratio") or "1:1")
    m = re.search(r"(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)", aspect)
    rw, rh = (float(m.group(1)), float(m.group(2))) if m else (1.0, 1.0)
    if rw <= 0 or rh <= 0:
        rw, rh = 1.0, 1.0
    try:
        multiple = int(inp.get("multiple") or 32)
    except (TypeError, ValueError):
        multiple = 32
    multiple = max(1, multiple)
    area = mp * 1024 * 1024
    w = (area * rw / rh) ** 0.5
    h = area / w if w > 0 else 0.0

    def _round(v: float) -> int:
        return max(multiple, int(round(v / multiple)) * multiple)

    return _round(w), _round(h), {
        "source_node_id": src,
        "megapixels": mp,
        "aspect_ratio": aspect,
        "multiple": multiple,
    }


def _text_fields_for_node(cls: str, inp: dict, role: str) -> list[str]:
    """Which input fields carry prompt text for an encoder / prompt node."""
    if cls == "TextEncodeQwenImage21":
        return ["prompt"] if role == "positive" else ["negative_prompt"]
    if cls.startswith("CLIPTextEncode"):
        fields = [f for f in ("text", "text_g", "text_l") if f in inp]
        if fields:
            return fields
        if "prompt" in inp:
            return ["prompt"]
        return []
    if cls == "YL_Prompt":
        return ["prompt"] if "prompt" in inp else []
    if cls.startswith("MiniMaxH3") or "TextEncode" in cls or "Prompt" in cls:
        fields = [f for f in ("prompt", "text", "positive_prompt") if f in inp]
        if fields:
            return fields
        if role == "negative" and "negative_prompt" in inp:
            return ["negative_prompt"]
        return []
    if "Encode" in cls:
        return [f for f in ("text", "prompt") if f in inp]
    return []


def _trace_conditioning(
    graph: dict, link: Any, role: str, *, depth: int = 0, seen: set[str] | None = None
) -> list[tuple[str, str]]:
    """Follow a conditioning link to the encoder field(s) that carry its text."""
    pair = _link_pair(link)
    if not pair or depth > 12:
        return []
    src, _slot = pair
    seen = set(seen or ())
    if src in seen:
        return []
    seen.add(src)
    node = _node_of(graph, src)
    if not node:
        return []
    cls = str(node.get("class_type") or "")
    inp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}

    if cls in ("ConditioningZeroOut", "ConditioningSetAreaStrength"):
        # Negative wired to zero-out: there is no editable negative prompt.
        return []
    if cls in (
        "ConditioningCombine", "ConditioningConcat", "ConditioningSetArea",
        "ConditioningSetAreaPercentage", "ConditioningSetMask",
        "ConditioningSetTimestepRange", "ConditioningSetProperties",
        "ConditioningAverage", "ConditioningSetPropertiesAndCombine",
    ):
        out: list[tuple[str, str]] = []
        for f, v in inp.items():
            if f.startswith("conditioning") and _is_link(v):
                out.extend(_trace_conditioning(graph, v, role, depth=depth + 1, seen=seen))
        return out
    if cls == "BasicGuider":
        return _trace_conditioning(graph, inp.get("conditioning"), role, depth=depth + 1, seen=seen)
    if cls == "SamplerCustomAdvanced":
        gpair = _link_pair(inp.get("guider"))
        if gpair:
            g = _node_of(graph, gpair[0])
            if g and g.get("class_type") == "BasicGuider":
                return _trace_conditioning(graph, (g.get("inputs") or {}).get("conditioning"), role, depth=depth + 1, seen=seen)
        return []
    fields = _text_fields_for_node(cls, inp, role)
    return [(src, f) for f in fields]


def _make_text_target(graph: dict, consumer_id: str, field: str, role: str) -> dict | None:
    node = _node_of(graph, consumer_id)
    if not node:
        return None
    inp = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    if field not in inp:
        return None
    t = _target(graph, consumer_id=consumer_id, field=field, kind="text", primitive_kind="text")
    t["role"] = role
    return t


def _detect_text_targets(graph: dict) -> tuple[list[dict], list[dict]]:
    """Return ``(positive_targets, negative_targets)`` for prompt text."""
    positives: list[dict] = []
    negatives: list[dict] = []
    pos_keys: set[tuple[str, str]] = set()
    neg_keys: set[tuple[str, str]] = set()

    def add(target: dict | None, role: str) -> None:
        if not target:
            return
        key = (target["node_id"], target["field"])
        if role == "positive":
            if key in pos_keys:
                return
            pos_keys.add(key)
            positives.append(target)
        else:
            if key in pos_keys or key in neg_keys:
                return
            neg_keys.add(key)
            negatives.append(target)

    # 1) Sampler / guider / prompt-carrier consumers.
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        inp = _inputs_of(graph, nid)
        if cls in ("KSampler", "KSamplerAdvanced") or ("KSampler" in cls and "Select" not in cls):
            for role, f in (("positive", "positive"), ("negative", "negative")):
                if _is_link(inp.get(f)):
                    for enc_id, enc_field in _trace_conditioning(graph, inp[f], role):
                        add(_make_text_target(graph, enc_id, enc_field, role), role)
        elif cls == "BasicGuider":
            if _is_link(inp.get("conditioning")):
                for enc_id, enc_field in _trace_conditioning(graph, inp["conditioning"], "positive"):
                    add(_make_text_target(graph, enc_id, enc_field, "positive"), "positive")
        elif cls == "SamplerCustomAdvanced":
            gpair = _link_pair(inp.get("guider"))
            if gpair:
                g = _node_of(graph, gpair[0])
                if g and g.get("class_type") == "BasicGuider":
                    cond = (g.get("inputs") or {}).get("conditioning")
                    for enc_id, enc_field in _trace_conditioning(graph, cond, "positive"):
                        add(_make_text_target(graph, enc_id, enc_field, "positive"), "positive")
        # Prompt-carrying nodes (H3 director groups, reference-to-video, YL_Prompt, …).
        # Text encoders (CLIPTextEncode / TextEncodeMOSSImageEdit / …) are handled
        # through their sampler wiring / generic pass, never as unconditional positives.
        is_prompt_carrier = (
            cls.startswith("MiniMaxH3")
            or cls == "YL_Prompt"
            or ("Prompt" in cls and "TextEncode" not in cls)
        )
        if "prompt" in inp and is_prompt_carrier:
            add(_make_text_target(graph, nid, "prompt", "positive"), "positive")
        if "negative_prompt" in inp and (cls == "TextEncodeQwenImage21" or "TextEncode" in cls or cls.startswith("MiniMaxH3")):
            add(_make_text_target(graph, nid, "negative_prompt", "negative"), "negative")

    # 2) Generic pass: text encoders not wired through a recognised sampler.
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        inp = _inputs_of(graph, nid)
        is_encoder = cls == "TextEncodeQwenImage21" or cls.startswith("CLIPTextEncode") or "TextEncode" in cls or cls == "YL_Prompt"
        if not is_encoder:
            continue
        node_key = nid
        in_pos = any(k[0] == node_key for k in pos_keys)
        in_neg = any(k[0] == node_key for k in neg_keys)
        if cls == "TextEncodeQwenImage21":
            if not in_pos:
                add(_make_text_target(graph, nid, "prompt", "positive"), "positive")
            if not in_neg:
                add(_make_text_target(graph, nid, "negative_prompt", "negative"), "negative")
            continue
        title = _title_of(graph, nid).lower()
        role = "negative" if (in_neg and not in_pos) else ("positive" if in_pos else ("negative" if ("negative" in title or "负" in title) else "positive"))
        for f in _text_fields_for_node(cls, inp, role):
            add(_make_text_target(graph, nid, f, role), role)

    positives.sort(key=lambda t: _nid_key(t["node_id"]))
    negatives.sort(key=lambda t: _nid_key(t["node_id"]))
    return positives, negatives


def _is_seed_consumer(cls: str, inp: dict) -> bool:
    if not any(f in inp for f in ("seed", "noise_seed")):
        return False
    if any(t in cls for t in ("VRAM", "Reserved", "Cache", "Memory")):
        return False
    return any(t in cls for t in ("Sampler", "Noise", "Director", "KSampler", "H3", "Seed", "RandomNoise"))


def _is_steps_consumer(cls: str, inp: dict) -> bool:
    if "steps" not in inp:
        return False
    if any(t in cls for t in ("VRAM", "Reserved", "Cache", "Memory")):
        return False
    return any(t in cls for t in ("Sampler", "Scheduler", "Director", "KSampler", "Steps", "H3"))


def _is_cfg_consumer(cls: str, inp: dict) -> bool:
    if "cfg" not in inp:
        return False
    if any(t in cls for t in ("VRAM", "Reserved", "Cache", "Memory")):
        return False
    return any(t in cls for t in ("Sampler", "Director", "Guider", "KSampler", "H3"))


def _is_size_candidate(cls: str, inp: dict) -> bool:
    if "width" not in inp and "height" not in inp:
        return False
    if cls in _COMPUTE_CLASSES:
        return False
    return ("Empty" in cls) or ("Latent" in cls and "Empty" in cls) or cls.startswith("MiniMaxH3") or cls in (
        "EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage", "EmptyMiniMaxH3LatentAV", "EmptyImage",
    )


def _detect_param_targets(graph: dict) -> dict[str, list[dict]]:
    """Detect seed / steps / cfg / width / height / output_prefix targets."""
    found: dict[str, list[dict]] = {k: [] for k in ("seed", "steps", "cfg", "width", "height", "output_prefix")}
    seen: dict[str, set[tuple[str, str]]] = {k: set() for k in found}

    def add(key: str, target: dict | None) -> None:
        if not target:
            return
        k = (target["node_id"], target["field"])
        if k in seen[key]:
            return
        seen[key].add(k)
        found[key].append(target)

    # seed / steps / cfg consumers
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        inp = _inputs_of(graph, nid)
        if _is_seed_consumer(cls, inp):
            for f in ("seed", "noise_seed"):
                if f in inp:
                    add("seed", _target(graph, consumer_id=nid, field=f, kind="int", primitive_kind="int"))
        if _is_steps_consumer(cls, inp):
            add("steps", _target(graph, consumer_id=nid, field="steps", kind="int", primitive_kind="int"))
        if _is_cfg_consumer(cls, inp):
            add("cfg", _target(graph, consumer_id=nid, field="cfg", kind="float", primitive_kind="float"))

    # Fallbacks when no recognised consumer exists: bind primitive nodes directly.
    if not found["seed"]:
        for nid in _node_ids(graph):
            cls = _class_of(graph, nid)
            inp = _inputs_of(graph, nid)
            if "seed" in inp and "Seed" in cls:
                add("seed", _target(graph, consumer_id=nid, field="seed", kind="int", primitive_kind="int"))
    if not found["steps"]:
        for nid in _node_ids(graph):
            cls = _class_of(graph, nid)
            inp = _inputs_of(graph, nid)
            if "steps" in inp and "Steps" in cls:
                add("steps", _target(graph, consumer_id=nid, field="steps", kind="int", primitive_kind="int"))

    # width / height: prefer Empty* latent nodes, then MiniMaxH3* nodes.
    candidates = [
        (nid, _class_of(graph, nid), _inputs_of(graph, nid))
        for nid in _node_ids(graph)
        if _is_size_candidate(_class_of(graph, nid), _inputs_of(graph, nid))
    ]
    if candidates:
        def prio(item: tuple[str, str, dict]) -> tuple[int, tuple[int, int, str]]:
            _nid, cls, _inp = item
            if "Empty" in cls:
                return (0, _nid_key(_nid))
            if cls.startswith("MiniMaxH3"):
                return (1, _nid_key(_nid))
            return (2, _nid_key(_nid))

        candidates.sort(key=prio)
        # choose the first node that has both width & height (or the only one)
        chosen = next((c for c in candidates if "width" in c[2] and "height" in c[2]), candidates[0])
        cid, _ccls, cinp = chosen
        for f in ("width", "height"):
            if f in cinp:
                add(f, _target(graph, consumer_id=cid, field=f, kind="int", primitive_kind="int", size_estimate=True))

    # output prefix on save nodes
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        if cls in SAVE_OUTPUT_CLASSES and "filename_prefix" in _inputs_of(graph, nid):
            add("output_prefix", _target(graph, consumer_id=nid, field="filename_prefix", kind="prefix", primitive_kind="prefix"))

    for k in found:
        found[k].sort(key=lambda t: _nid_key(t["node_id"]))
    return found


def _binding_from_target(graph: dict, *, key: str, target: dict, label: str, kind: str, required: bool = False) -> dict:
    node = _node_of(graph, target["node_id"]) or {}
    raw = (node.get("inputs") or {}).get(target["field"])
    b: dict[str, Any] = {
        "key": key,
        "node_id": str(target["node_id"]),
        "field": str(target["field"]),
        "label": label,
        "current": target.get("current"),
        "required": bool(required),
        "kind": kind,
        "class_type": str(node.get("class_type") or target.get("class_type") or ""),
        "linked": _is_link(raw),
        "overridden": False,
    }
    cid = target.get("consumer_node_id")
    cf = target.get("consumer_field")
    if cid and (str(cid) != str(target["node_id"]) or str(cf) != str(target["field"])):
        b["consumer_node_id"] = str(cid)
        b["consumer_field"] = str(cf)
    if target.get("estimated"):
        b["estimated"] = True
    if target.get("source_node_id"):
        b["source_node_id"] = str(target["source_node_id"])
    return b


def build_bindings(graph: dict) -> list[dict]:
    """Build the default editable bindings for a graph."""
    bindings: list[dict] = []
    positives, negatives = _detect_text_targets(graph)

    for i, t in enumerate(positives):
        label = "正向提示词" if len(positives) == 1 else "正向提示词 %d" % (i + 1)
        bindings.append(_binding_from_target(graph, key="prompt", target=t, label=label, kind="text"))
    for i, t in enumerate(negatives):
        label = "负向提示词" if len(negatives) == 1 else "负向提示词 %d" % (i + 1)
        bindings.append(_binding_from_target(graph, key="negative_prompt", target=t, label=label, kind="text"))

    for img in _detect_images(graph):
        cur = img.get("image")
        bindings.append({
            "key": img["key"],
            "node_id": img["node_id"],
            "field": "image",
            "label": img["label"],
            "current": cur if isinstance(cur, str) else None,
            "required": not bool(str(cur or "").strip()),
            "kind": "image",
            "class_type": img.get("class_type") or "",
            "linked": False,
            "overridden": False,
        })

    params = _detect_param_targets(graph)
    for key, label, kind in (
        ("seed", "随机种子", "int"),
        ("steps", "采样步数", "int"),
        ("cfg", "CFG 引导系数", "float"),
        ("width", "宽度", "int"),
        ("height", "高度", "int"),
    ):
        targets = params.get(key) or []
        for i, t in enumerate(targets):
            lab = label if len(targets) == 1 else "%s（%s #%s）" % (label, t.get("class_type") or "节点", t["node_id"])
            bindings.append(_binding_from_target(graph, key=key, target=t, label=lab, kind=kind))

    prefixes = params.get("output_prefix") or []
    for i, t in enumerate(prefixes):
        cls = t.get("class_type") or "节点"
        lab = "输出前缀" if len(prefixes) == 1 else "输出前缀（%s #%s）" % (cls, t["node_id"])
        bindings.append(_binding_from_target(graph, key="output_prefix", target=t, label=lab, kind="prefix"))

    return bindings


# ===========================================================================
# 6. Analysis
# ===========================================================================
def analyze_and_bind(
    graph: dict,
    *,
    kind_hint: str = "auto",
    known_nodes: Iterable[str] | None = None,
    comfy_url: str | None = None,
) -> tuple[dict, list[dict]]:
    """Analyse a graph and build its bindings; returns ``(analysis, bindings)``."""
    hint = (kind_hint or "auto").strip().lower()
    if hint not in _KIND_HINTS:
        raise ValidationError("kind_hint 只能是 auto/image/video", errors=[{"code": "E_VALIDATION", "message": "kind_hint=%r" % kind_hint}])
    kind, reasons = detect_kind(graph, hint)

    bindings = build_bindings(graph)
    positives, negatives = _detect_text_targets(graph)
    images = _detect_images(graph)
    outputs = _detect_outputs(graph)
    samplers = _detect_samplers(graph)
    model_info = _detect_models(graph)
    params = _detect_param_targets(graph)

    classes = sorted({str((node or {}).get("class_type") or "") for node in graph.values() if isinstance(node, dict)})
    known: set[str] | None = None
    if known_nodes is not None:
        known = {str(x) for x in known_nodes}
    missing = sorted(c for c in classes if c not in known) if known is not None else []

    nodes = []
    for nid in _node_ids(graph):
        cls = _class_of(graph, nid)
        nodes.append({
            "id": nid,
            "class_type": cls,
            "title": _title_of(graph, nid),
            "category": _category(cls),
        })

    warnings: list[str] = []
    if not outputs:
        warnings.append("未发现 SaveImage / SaveVideo 等输出节点；运行后可能没有产物。")
    if not positives:
        warnings.append("未识别到正向提示词输入；可在绑定里手动指定节点字段。")
    if missing:
        warnings.append("缺少自定义节点：%s（需在 ComfyUI 安装对应插件并重启 8188 后再运行）" % "、".join(missing[:12]))
    if known is None:
        warnings.append("未连接 ComfyUI 8188，未检测缺失自定义节点（不影响导入与编辑）。")
    empty_imgs = [i["key"] for i in images if not str(i.get("image") or "").strip()]
    if empty_imgs:
        warnings.append("有 %d 个 LoadImage 为空（%s）：运行时需在「图片」里填本地路径或 ComfyUI 已有文件名。" % (len(empty_imgs), "、".join(empty_imgs)))

    size_bindings = [b for b in bindings if b["key"] in ("width", "height")]
    width_b = next((b for b in size_bindings if b["key"] == "width"), None)
    height_b = next((b for b in size_bindings if b["key"] == "height"), None)
    size = {
        "width": width_b.get("current") if width_b else None,
        "height": height_b.get("current") if height_b else None,
        "source": ("#%s.%s / #%s.%s" % (width_b["node_id"], width_b["field"], height_b["node_id"], height_b["field"])) if (width_b or height_b) else None,
        "estimated": bool((width_b or {}).get("estimated") or (height_b or {}).get("estimated")),
    }
    prefix_b = next((b for b in bindings if b["key"] == "output_prefix"), None)

    def _cand(t: dict) -> dict:
        out = {
            "node_id": t["node_id"],
            "field": t["field"],
            "class_type": t.get("class_type") or "",
            "current": t.get("current"),
            "linked": bool(t.get("linked")),
        }
        if t.get("consumer_node_id") and t["consumer_node_id"] != t["node_id"]:
            out["consumer_node_id"] = t["consumer_node_id"]
            out["consumer_field"] = t.get("consumer_field")
        if t.get("estimated"):
            out["estimated"] = True
        return out

    analysis: dict[str, Any] = {
        "kind": kind,
        "kind_hint": hint,
        "kind_reasons": reasons,
        "node_count": len(graph),
        "nodes": nodes,
        "node_classes": classes,
        "missing_nodes": missing,
        "node_check": {
            "checked": known is not None,
            "comfy_url": comfy_url,
            "checked_at": _iso_now() if known is not None else None,
            "reason": None if known is not None else "未探测 ComfyUI /object_info（8188 离线或未启用）",
        },
        "prompt_candidates": [_cand(t) for t in positives],
        "negative_prompt_candidates": [_cand(t) for t in negatives],
        "load_images": images,
        "samplers": samplers,
        "models": model_info["models"],
        "loras": model_info["loras"],
        "outputs": outputs,
        "size": size,
        "output_prefix": (
            {
                "node_id": prefix_b["node_id"],
                "field": prefix_b["field"],
                "class_type": prefix_b.get("class_type"),
                "current": prefix_b.get("current"),
            }
            if prefix_b else None
        ),
        "warnings": warnings,
        "analyzed_at": _iso_now(),
    }
    return analysis, bindings


def analyze_graph(
    graph: dict,
    *,
    kind_hint: str = "auto",
    known_nodes: Iterable[str] | None = None,
    comfy_url: str | None = None,
) -> dict:
    """Analyse a graph (bindings are still built for candidate detection)."""
    analysis, _bindings = analyze_and_bind(graph, kind_hint=kind_hint, known_nodes=known_nodes, comfy_url=comfy_url)
    return analysis


# ===========================================================================
# 7. Storage (workflows.json / workflow_runs.json)
# ===========================================================================
def _workflows_path(data_dir: Path | str) -> Path:
    return Path(data_dir) / WORKFLOWS_FILE


def _runs_path(data_dir: Path | str) -> Path:
    return Path(data_dir) / RUNS_FILE


def _read_json(path: Path, default: dict) -> dict:
    if not path.is_file():
        return copy.deepcopy(default)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:  # noqa: BLE001 - corrupt store: start clean but keep a backup
        try:
            backup = path.with_name(path.name + ".corrupt")
            if not backup.exists():
                path.replace(backup)
        except Exception:  # noqa: BLE001
            pass
    return copy.deepcopy(default)


def _atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".%s." % path.name, suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=1)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _load_workflows(data_dir: Path | str) -> dict:
    data = _read_json(_workflows_path(data_dir), {"schema_version": SCHEMA_VERSION, "items": {}})
    items = data.get("items")
    if not isinstance(items, dict):
        items = {}
        data["items"] = items
    data["schema_version"] = SCHEMA_VERSION
    return data


def _save_workflows(data_dir: Path | str, data: dict) -> None:
    _atomic_write_json(_workflows_path(data_dir), data)


def _load_runs(data_dir: Path | str) -> dict:
    data = _read_json(_runs_path(data_dir), {"schema_version": SCHEMA_VERSION, "items": {}})
    items = data.get("items")
    if not isinstance(items, dict):
        items = {}
        data["items"] = items
    data["schema_version"] = SCHEMA_VERSION
    return data


def _save_runs(data_dir: Path | str, data: dict) -> None:
    _atomic_write_json(_runs_path(data_dir), data)


def _reconcile_runs_locked(data_dir: Path | str, runs: dict) -> bool:
    """Mark orphaned queued/running runs as failed (process restarted)."""
    changed = False
    items = runs.get("items") or {}
    for rid, run in items.items():
        if not isinstance(run, dict):
            continue
        if run.get("status") in ("queued", "running") and rid not in _ACTIVE_RUNS:
            run["status"] = "failed"
            run["error"] = {
                "code": "E_INTERRUPTED",
                "message": "后端重启或进程退出，运行已中断；请重新运行工作流。",
                "fix": "重新点击「运行工作流」；旧产物保留在 exports/workflows/ 下。",
            }
            run["finished_at"] = _iso_now()
            log = run.get("log")
            if isinstance(log, list):
                log.append("[%s] 检测到中断：后端已重启，标记为 failed" % datetime.now(TZ).strftime("%H:%M:%S"))
            changed = True
    return changed


def _run_summary(run: dict | None) -> dict | None:
    if not isinstance(run, dict):
        return None
    outputs = run.get("outputs") if isinstance(run.get("outputs"), list) else []
    return {
        "run_id": run.get("run_id"),
        "workflow_id": run.get("workflow_id"),
        "workflow_name": run.get("workflow_name"),
        "status": run.get("status"),
        "kind": run.get("kind"),
        "created_at": run.get("created_at"),
        "started_at": run.get("started_at"),
        "finished_at": run.get("finished_at"),
        "output_count": len(outputs),
        "outputs": outputs,
        "error": run.get("error"),
    }


def _latest_runs_by_workflow(runs: dict) -> dict[str, dict]:
    latest: dict[str, dict] = {}
    for run in (runs.get("items") or {}).values():
        if not isinstance(run, dict):
            continue
        wid = str(run.get("workflow_id") or "")
        if not wid:
            continue
        cur = latest.get(wid)
        if cur is None or str(run.get("created_at") or "") >= str(cur.get("created_at") or ""):
            latest[wid] = run
    return latest


def _workflow_summary(wf: dict, last_run: dict | None) -> dict:
    return {
        "id": wf.get("id"),
        "name": wf.get("name"),
        "kind": wf.get("kind"),
        "node_count": wf.get("node_count", 0),
        "created_at": wf.get("created_at"),
        "updated_at": wf.get("updated_at"),
        "last_run": _run_summary(last_run),
    }


def _workflow_detail(wf: dict, last_run: dict | None) -> dict:
    out = dict(wf)
    out["last_run"] = _run_summary(last_run)
    return out


def _default_workflow_name(name: Any, analysis: dict) -> str:
    n = str(name or "").strip()
    if n:
        return n[:120]
    prefix = (analysis.get("output_prefix") or {}).get("current")
    if isinstance(prefix, str) and prefix.strip():
        base = prefix.strip().rstrip("/").split("/")[-1]
        if base and base.lower() not in ("out", "output", "comfyui"):
            return ("%s（%s 节点）" % (base, analysis.get("node_count", 0)))[:120]
    return "导入工作流（%s 节点）" % analysis.get("node_count", 0)


# ===========================================================================
# 8. Workflow CRUD
# ===========================================================================
def list_workflows(data_dir: Path | str) -> list[dict]:
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        latest = _latest_runs_by_workflow(runs)
        items = [
            _workflow_summary(wf, latest.get(str(wf.get("id") or "")))
            for wf in store["items"].values()
            if isinstance(wf, dict)
        ]
    items.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
    return items


def get_workflow(data_dir: Path | str, wid: str) -> dict:
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(str(wid))
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", str(wid))
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        latest = _latest_runs_by_workflow(runs).get(str(wid))
        return _workflow_detail(wf, latest)


def import_workflow(
    *,
    data_dir: Path | str,
    raw_json: Any,
    name: Any = None,
    kind_hint: str = "auto",
    known_nodes: Any = _UNSET,
    comfy_url: str | None = None,
    probe: bool = True,
) -> dict:
    """Parse + analyse + persist a workflow; returns the workflow detail."""
    hint = str(kind_hint or "auto").strip().lower()
    if hint not in _KIND_HINTS:
        raise ValidationError(
            "kind_hint 只能是 auto / image / video",
            errors=[{"code": "E_VALIDATION", "message": "kind_hint=%r" % (kind_hint,)}],
            fix="传 kind_hint: auto（自动识别）、image 或 video",
        )
    if name is not None and not isinstance(name, str):
        raise ValidationError("name 必须是字符串", errors=[{"code": "E_VALIDATION", "message": "name 必须是字符串"}])
    graph, wrapped = parse_api_workflow(raw_json)
    if known_nodes is _UNSET:
        known = probe_object_info(comfy_url) if (probe and comfy_url) else None
    else:
        known = None if known_nodes is None else {str(x) for x in known_nodes}
    analysis, bindings = analyze_and_bind(graph, kind_hint=hint, known_nodes=known, comfy_url=comfy_url)
    wid = new_id("wf")
    now = _iso_now()
    wf: dict[str, Any] = {
        "id": wid,
        "name": _default_workflow_name(name, analysis),
        "kind": analysis["kind"],
        "kind_hint": hint,
        "node_count": len(graph),
        "created_at": now,
        "updated_at": now,
        "source": {
            "format": "comfyui_api",
            "wrapped": bool(wrapped),
            "comfy_url": comfy_url,
            "node_check": analysis.get("node_check"),
        },
        "analysis": analysis,
        "bindings": bindings,
        "graph": graph,
    }
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        store["items"][wid] = wf
        _save_workflows(data_dir, store)
        return _workflow_detail(wf, None)


def delete_workflow(data_dir: Path | str, wid: str) -> dict:
    wid = str(wid)
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        if not isinstance(store["items"].get(wid), dict):
            raise NotFoundError("工作流", wid)
        # Refuse to delete while one of its runs is active in this process.
        for rid, active in _ACTIVE_RUNS.items():
            run = (_load_runs(data_dir).get("items") or {}).get(rid) or {}
            if str(run.get("workflow_id") or "") == wid and run.get("status") in ("queued", "running"):
                raise ConflictError(
                    "工作流正在运行，不能删除：%s" % wid,
                    fix="先等待运行结束或点击取消，再删除工作流。",
                    details={"run_id": rid, "status": run.get("status")},
                )
        del store["items"][wid]
        _save_workflows(data_dir, store)
        runs = _load_runs(data_dir)
        doomed = [rid for rid, run in (runs.get("items") or {}).items() if isinstance(run, dict) and str(run.get("workflow_id") or "") == wid]
        for rid in doomed:
            runs["items"].pop(rid, None)
        if doomed:
            _save_runs(data_dir, runs)
    return {"deleted": True, "runs_deleted": len(doomed)}


def delete_run(data_dir: Path | str, exports_dir: Path | str, wid: str, rid: str) -> dict:
    """Delete one finished workflow run and its output directory."""
    rid = str(rid)
    wid = str(wid)
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        run = (runs.get("items") or {}).get(rid)
        if not isinstance(run, dict):
            raise NotFoundError("工作流运行", rid)
        if str(run.get("workflow_id") or "") != wid:
            raise NotFoundError("工作流运行", rid)
        if run.get("status") in ("queued", "running"):
            raise ConflictError("工作流运行尚未结束，不能删除：%s" % rid,
                                fix="先等待运行结束或点击取消，再删除运行记录。",
                                details={"run_id": rid, "status": run.get("status")})
        if rid in _ACTIVE_RUNS:
            raise ConflictError("工作流运行仍在执行，不能删除：%s" % rid,
                                fix="先等待运行结束或点击取消，再删除运行记录。")
        output_dir = Path(str(run.get("output_dir") or ""))
        runs["items"].pop(rid, None)
        _save_runs(data_dir, runs)
    removed = False
    if output_dir:
        try:
            base = (Path(exports_dir) / RUNS_DIR_NAME / wid).resolve()
            target = output_dir.resolve()
            target.relative_to(base)
            if target.is_dir():
                shutil.rmtree(target)
                removed = True
        except (ValueError, OSError):
            removed = False
    return {"deleted": True, "run_id": rid, "workflow_id": wid, "outputs_removed": removed}


# ------------------------------------------------------------------ bindings patch
def _validate_binding_key(key: str) -> str:
    k = str(key or "").strip()
    if k in _BINDING_KEYS or k.startswith("image_"):
        return k
    raise ValidationError(
        "不支持的绑定 key：%r" % (key,),
        errors=[{"code": "E_VALIDATION", "message": "key 必须是 prompt/negative_prompt/image_N/seed/steps/cfg/width/height/output_prefix"}],
        fix="图片绑定用 image_1、image_2…；参数用 seed/steps/cfg/width/height/output_prefix。",
    )


def _validate_binding_target(graph: dict, node_id: str, field: str) -> None:
    node = _node_of(graph, node_id)
    if not node:
        raise ValidationError(
            "绑定指向的节点不存在：#%s" % node_id,
            errors=[{"code": "E_VALIDATION", "message": "node_id=%r" % node_id}],
            fix="查看分析里的节点清单，填写真实节点 id。",
        )
    if not isinstance(node.get("inputs"), dict) or field not in node["inputs"]:
        raise ValidationError(
            "节点 #%s（%s）没有输入字段 %r" % (node_id, node.get("class_type"), field),
            errors=[{"code": "E_VALIDATION", "message": "field=%r" % field}],
            fix="字段名需与工作流 JSON 中该节点的 inputs 键一致（如 prompt/text/seed/steps/cfg/width/height/filename_prefix/image）。",
        )


def _coerce_current(key: str, value: Any) -> Any:
    """Validate/normalise a binding ``current`` value for its key."""
    if key in ("prompt", "negative_prompt", "output_prefix"):
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValidationError(
                "绑定 %s 的 current 必须是字符串" % key,
                errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}],
            )
        if key == "output_prefix":
            return value.strip() or None
        return value
    if key.startswith("image_"):
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValidationError("图片绑定 current 必须是 ComfyUI 文件名（字符串）", errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}])
        return value.strip()
    if key == "cfg":
        return _coerce_number(key, value, lo=0.0, hi=100.0, integer=False)
    if key in ("seed", "steps", "width", "height"):
        if key == "seed":
            lo, hi = 0, 2**64 - 1
        elif key == "steps":
            lo, hi = 1, 10000
        else:
            lo, hi = 16, 16384
        return _coerce_number(key, value, lo=lo, hi=hi, integer=True)
    raise ValidationError("不支持的绑定 key：%r" % (key,))


def _coerce_number(key: str, value: Any, *, lo: float, hi: float, integer: bool) -> int | float:
    if isinstance(value, bool):
        raise ValidationError("绑定 %s 的 current 必须是数字" % key, errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}])
    num: float | int
    if isinstance(value, (int, float)):
        num = value
    elif isinstance(value, str) and re.fullmatch(r"\s*[+-]?\d+(?:\.\d+)?\s*", value):
        num = float(value.strip())
    else:
        raise ValidationError("绑定 %s 的 current 必须是数字" % key, errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}])
    if integer:
        if isinstance(num, float) and not num.is_integer():
            raise ValidationError("绑定 %s 的 current 必须是整数" % key, errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}])
        num = int(num)
    else:
        num = float(num)
    if num < lo or num > hi:
        raise ValidationError(
            "绑定 %s 的 current 超出范围（%s–%s）" % (key, lo, hi),
            errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}],
        )
    return num


def _default_binding_label(key: str, node_id: str, class_type: str = "") -> str:
    base = {
        "prompt": "正向提示词",
        "negative_prompt": "负向提示词",
        "seed": "随机种子",
        "steps": "采样步数",
        "cfg": "CFG 引导系数",
        "width": "宽度",
        "height": "高度",
        "output_prefix": "输出前缀",
    }.get(key)
    if key.startswith("image_"):
        base = "图片 %s" % key.split("_", 1)[1]
    if not base:
        base = key
    return "%s（%s #%s）" % (base, class_type or "节点", node_id)


def _normalize_binding_item(graph: dict, item: dict) -> dict:
    if not isinstance(item, dict):
        raise ValidationError("bindings 数组元素必须是对象", errors=[{"code": "E_VALIDATION", "message": "bindings[] 必须是对象"}])
    key = _validate_binding_key(item.get("key"))
    node_id = str(item.get("node_id") or "").strip()
    field = str(item.get("field") or "").strip()
    if not node_id or not field:
        raise ValidationError("绑定需要 node_id 和 field", errors=[{"code": "E_VALIDATION", "message": "key=%s 缺 node_id/field" % key}])
    _validate_binding_target(graph, node_id, field)
    node = _node_of(graph, node_id) or {}
    cls = str(node.get("class_type") or "")
    has_current = "current" in item
    if has_current:
        current = _coerce_current(key, item.get("current"))
    else:
        cur, _ = _resolve_scalar(graph, node_id, field)
        current = cur if _is_scalar(cur) else None
    required = item.get("required")
    if required is None:
        required = (not bool(str(current or "").strip())) if key.startswith("image_") else False
    label = str(item.get("label") or "").strip() or _default_binding_label(key, node_id, cls)
    kind = str(item.get("kind") or "")
    if not kind:
        kind = "image" if key.startswith("image_") else ("int" if key in ("seed", "steps", "width", "height") else ("float" if key == "cfg" else ("text" if key in ("prompt", "negative_prompt") else "prefix")))
    b: dict[str, Any] = {
        "key": key,
        "node_id": node_id,
        "field": field,
        "label": label,
        "current": current,
        "required": bool(required),
        "kind": kind,
        "class_type": cls,
        "linked": _is_link((node.get("inputs") or {}).get(field)),
        "overridden": bool(has_current),
    }
    return b


def _patch_bindings(graph: dict, bindings: list[dict], patch: Any) -> list[dict]:
    if isinstance(patch, list):
        out = [_normalize_binding_item(graph, item) for item in patch]
        return out
    if isinstance(patch, dict):
        out = [dict(b) for b in bindings if isinstance(b, dict)]
        for raw_key, val in patch.items():
            key = _validate_binding_key(raw_key)
            if isinstance(val, dict):
                allowed = {"node_id", "field", "current", "label", "required", "kind"}
                unknown = [k for k in val.keys() if k not in allowed]
                if unknown:
                    raise ValidationError(
                        "bindings[%r] 含未知字段：%s" % (key, "、".join(map(str, unknown))),
                        errors=[{"code": "E_VALIDATION", "message": "允许字段：%s" % "/".join(sorted(allowed))}],
                    )
                if "node_id" in val or "field" in val:
                    node_id = str(val.get("node_id") or "").strip()
                    field = str(val.get("field") or "").strip()
                    if not node_id or not field:
                        raise ValidationError("覆盖绑定目标需要同时提供 node_id 与 field", errors=[{"code": "E_VALIDATION", "message": "key=%s" % key}])
                    _validate_binding_target(graph, node_id, field)
                    node = _node_of(graph, node_id) or {}
                    cls = str(node.get("class_type") or "")
                    has_current = "current" in val
                    if has_current:
                        current = _coerce_current(key, val.get("current"))
                    else:
                        cur, _ = _resolve_scalar(graph, node_id, field)
                        current = cur if _is_scalar(cur) else None
                    required = val.get("required")
                    if required is None:
                        required = (not bool(str(current or "").strip())) if key.startswith("image_") else False
                    label = str(val.get("label") or "").strip() or _default_binding_label(key, node_id, cls)
                    kind = str(val.get("kind") or "")
                    if not kind:
                        kind = "image" if key.startswith("image_") else ("int" if key in ("seed", "steps", "width", "height") else ("float" if key == "cfg" else ("text" if key in ("prompt", "negative_prompt") else "prefix")))
                    b: dict[str, Any] = {
                        "key": key, "node_id": node_id, "field": field, "label": label,
                        "current": current, "required": bool(required), "kind": kind,
                        "class_type": cls,
                        "linked": _is_link((node.get("inputs") or {}).get(field)),
                        "overridden": bool(has_current),
                    }
                    idxs = [i for i, x in enumerate(out) if x.get("key") == key]
                    if idxs:
                        pos = idxs[0]
                        out = [x for i, x in enumerate(out) if i not in idxs]
                        out.insert(min(pos, len(out)), b)
                    else:
                        out.append(b)
                else:
                    idxs = [i for i, x in enumerate(out) if x.get("key") == key]
                    if not idxs:
                        raise ValidationError(
                            "没有可覆盖的绑定：%s" % key,
                            errors=[{"code": "E_VALIDATION", "message": "key=%s 不存在" % key}],
                            fix="先导入后查看 bindings；或用 {node_id, field} 形式新增/替换绑定。",
                        )
                    for i in idxs:
                        b = out[i]
                        if "current" in val:
                            b["current"] = _coerce_current(key, val.get("current"))
                            b["overridden"] = True
                        if "label" in val:
                            b["label"] = str(val.get("label") or "").strip() or b.get("label") or key
                        if "required" in val:
                            b["required"] = bool(val.get("required"))
                        if "kind" in val:
                            b["kind"] = str(val.get("kind"))
                        if key.startswith("image_"):
                            b["required"] = not bool(str(b.get("current") or "").strip())
            else:
                # scalar → update current for every binding with this key
                idxs = [i for i, x in enumerate(out) if x.get("key") == key]
                if not idxs:
                    raise ValidationError(
                        "没有可覆盖的绑定：%s" % key,
                        errors=[{"code": "E_VALIDATION", "message": "key=%s 不存在" % key}],
                        fix="先导入后查看 bindings；或用 {node_id, field} 形式新增/替换绑定。",
                    )
                new_val = _coerce_current(key, val)
                for i in idxs:
                    out[i]["current"] = new_val
                    out[i]["overridden"] = True
                    if key.startswith("image_"):
                        out[i]["required"] = not bool(str(new_val or "").strip())
        return out
    raise ValidationError(
        "bindings 必须是数组（整体替换）或对象（按 key 覆盖）",
        errors=[{"code": "E_VALIDATION", "message": "bindings 类型非法"}],
    )


def patch_workflow(data_dir: Path | str, wid: str, body: dict) -> dict:
    if not isinstance(body, dict):
        raise ValidationError("PATCH 请求体必须是 JSON 对象", errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    wid = str(wid)
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(wid)
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", wid)
        changed = False
        if "name" in body:
            if not isinstance(body["name"], str) or not body["name"].strip():
                raise ValidationError("name 不能为空", errors=[{"code": "E_VALIDATION", "message": "name 必须是非空字符串"}])
            wf["name"] = body["name"].strip()[:120]
            changed = True
        if "bindings" in body and body["bindings"] is not None:
            wf["bindings"] = _patch_bindings(wf.get("graph") or {}, wf.get("bindings") or [], body["bindings"])
            changed = True
        if not changed:
            raise ValidationError(
                "PATCH 需要 name 或 bindings",
                errors=[{"code": "E_VALIDATION", "message": "至少提供 name 或 bindings"}],
            )
        wf["updated_at"] = _iso_now()
        store["items"][wid] = wf
        _save_workflows(data_dir, store)
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        latest = _latest_runs_by_workflow(runs).get(wid)
        return _workflow_detail(wf, latest)


# ===========================================================================
# 8b. Weight / LoRA editing (底模 / CLIP / VAE / LoRA 自由增删改)
# ===========================================================================
# Weight-name fields that can be edited on loader / model nodes.  LoRA fields
# are handled by the dedicated add/update/delete operations below.
_WEIGHT_FIELDS = {
    "unet_name", "ckpt_name", "clip_name", "clip_name1", "clip_name2",
    "clip_name3", "vae_name", "model_name", "control_net_name",
    "patch_name", "upscale_model_name",
}
_LORA_CLASSES = ("LoraLoader", "LoraLoaderModelOnly", "MiniMaxH3TurboLoRA")
_LORA_ADD_CLASSES = ("LoraLoaderModelOnly", "MiniMaxH3TurboLoRA")
_MODEL_LOADER_CLASSES = (
    "UNETLoader", "CheckpointLoaderSimple", "CheckpointLoader",
    "DiffusionModelLoader", "UNETLoaderGGUF",
)


def _next_node_id(graph: dict) -> str:
    nums = [int(str(nid)) for nid in graph if str(nid).isdigit()]
    nid = (max(nums) + 1) if nums else 1
    while str(nid) in graph:
        nid += 1
    return str(nid)


def _scalar_strength(value: Any, label: str = "strength") -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        raise ValidationError(
            f"{label} 必须是数字",
            errors=[{"code": "E_VALIDATION", "message": f"{label} 必须是数字"}],
        )
    if not math.isfinite(num):
        raise ValidationError(
            f"{label} 必须是有限数字",
            errors=[{"code": "E_VALIDATION", "message": f"{label} 不是有限数字"}],
        )
    if num < -10.0 or num > 10.0:
        raise ValidationError(
            f"{label} 超出范围（-10 ~ 10）：{num}",
            errors=[{"code": "E_VALIDATION", "message": "strength 范围 -10 ~ 10"}],
        )
    return round(num, 3)


def _model_consumers(graph: dict, src_id: str, slot: int = 0) -> list[tuple[str, str]]:
    """Return ``[(consumer_node_id, input_field)]`` for links from ``src_id`` slot."""
    out: list[tuple[str, str]] = []
    for cid in _node_ids(graph):
        inp = _inputs_of(graph, cid)
        for field, value in inp.items():
            pair = _link_pair(value)
            if pair and pair[0] == str(src_id) and pair[1] == int(slot):
                out.append((str(cid), field))
    return out


def _find_lora_tail(graph: dict) -> str:
    """Find the last model-chain node (loader or LoRA) before non-LoRA consumers."""
    loaders = [nid for nid in _node_ids(graph) if _class_of(graph, nid) in _MODEL_LOADER_CLASSES]
    if not loaders:
        raise ValidationError(
            "未找到底模加载节点（UNETLoader / CheckpointLoader），无法挂 LoRA",
            errors=[{"code": "E_VALIDATION", "message": "no model loader node"}],
            fix="该工作流没有可识别的底模加载节点；先导入含 UNETLoader / CheckpointLoader 的工作流。",
        )

    def chain(loader_id: str) -> str:
        tail = str(loader_id)
        seen = {tail}
        while True:
            cons = _model_consumers(graph, tail, 0)
            if len(cons) != 1:
                break
            cid = cons[0][0]
            if _class_of(graph, cid) not in _LORA_CLASSES or cid in seen:
                break
            seen.add(cid)
            tail = cid
        return tail

    for loader in loaders:
        tail = chain(loader)
        if _model_consumers(graph, loader, 0):
            return tail
    return str(loaders[0])


def _refresh_analysis(wf: dict, *, comfy_url: str | None = None) -> None:
    """Recompute analysis-derived fields after graph surgery, keeping bindings."""
    graph = wf.get("graph")
    if not isinstance(graph, dict):
        raise ValidationError(
            "工作流缺少 graph",
            errors=[{"code": "E_VALIDATION", "message": "workflow.graph missing"}],
        )
    known = probe_object_info(comfy_url) if comfy_url else None
    analysis = analyze_graph(
        graph,
        kind_hint=str(wf.get("kind_hint") or "auto"),
        known_nodes=known,
        comfy_url=comfy_url,
    )
    wf["analysis"] = analysis
    wf["kind"] = analysis.get("kind") or wf.get("kind")
    wf["node_count"] = len(graph)
    source = wf.get("source")
    if isinstance(source, dict):
        source["node_check"] = analysis.get("node_check")
    wf["updated_at"] = _iso_now()


def _save_edited(data_dir: Path | str, wid: str, wf: dict, store: dict) -> dict:
    store["items"][str(wid)] = wf
    _save_workflows(data_dir, store)
    runs = _load_runs(data_dir)
    if _reconcile_runs_locked(data_dir, runs):
        _save_runs(data_dir, runs)
    latest = _latest_runs_by_workflow(runs).get(str(wid))
    return _workflow_detail(wf, latest)


def patch_weights(data_dir: Path | str, wid: str, body: Any, *,
                  comfy_url: str | None = None) -> dict:
    """Change base-model / CLIP / VAE / other weight file names on a workflow."""
    if not isinstance(body, dict):
        raise ValidationError("权重更新请求体必须是 JSON 对象",
                              errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    updates = body.get("updates")
    if not isinstance(updates, list) or not updates:
        raise ValidationError(
            "缺少 updates 数组（每项 {node_id, field, value}）",
            errors=[{"code": "E_VALIDATION", "message": "updates 必填且为非空数组"}],
            fix="POST /api/workflows/{wid}/weights  body: {updates:[{node_id,field,value}]}",
        )
    clean: list[tuple[str, str, str]] = []
    for item in updates:
        if not isinstance(item, dict):
            raise ValidationError("updates 每项必须是对象",
                                  errors=[{"code": "E_VALIDATION", "message": "update item must be object"}])
        nid = str(item.get("node_id") or "").strip()
        field = str(item.get("field") or "").strip()
        value = item.get("value")
        if not nid or not field:
            raise ValidationError("updates 每项需要 node_id 和 field",
                                  errors=[{"code": "E_VALIDATION", "message": "node_id/field required"}])
        if not isinstance(value, str) or not value.strip():
            raise ValidationError("value 必须是非空字符串",
                                  errors=[{"code": "E_VALIDATION", "message": "value must be non-empty string"}])
        if field not in _WEIGHT_FIELDS:
            raise ValidationError(
                f"字段 {field} 不是可编辑的权重字段",
                errors=[{"code": "E_VALIDATION", "message": f"field {field} not editable"}],
                fix="可改字段：" + " / ".join(sorted(_WEIGHT_FIELDS)),
            )
        clean.append((nid, field, value.strip()))
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(str(wid))
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", str(wid))
        graph = wf.get("graph") or {}
        for nid, field, value in clean:
            node = _node_of(graph, nid)
            if not isinstance(node, dict):
                raise ValidationError(
                    f"节点不存在：#%s" % nid,
                    errors=[{"code": "E_VALIDATION", "message": f"node #{nid} not found"}],
                )
            inputs = node.get("inputs")
            if not isinstance(inputs, dict):
                inputs = {}
                node["inputs"] = inputs
            if field not in inputs:
                raise ValidationError(
                    f"节点 #{nid}（{_class_of(graph, nid)}）没有权重字段 {field}",
                    errors=[{"code": "E_VALIDATION", "message": f"#{nid} has no field {field}"}],
                )
            if _is_link(inputs[field]):
                raise ValidationError(
                    f"节点 #{nid}.{field} 是连线输入，不是权重名",
                    errors=[{"code": "E_VALIDATION", "message": f"#{nid}.{field} is a link"}],
                )
            inputs[field] = value
        _refresh_analysis(wf, comfy_url=comfy_url)
        return _save_edited(data_dir, wid, wf, store)


def add_lora(data_dir: Path | str, wid: str, body: Any, *,
             comfy_url: str | None = None) -> dict:
    """Insert a new LoRA node into the base-model chain.

    Returns ``{"workflow": detail, "node_id": new_node_id}``.
    """
    if not isinstance(body, dict):
        raise ValidationError("LoRA 新增请求体必须是 JSON 对象",
                              errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    name = str(body.get("lora_name") or "").strip()
    if not name:
        raise ValidationError("lora_name 不能为空",
                              errors=[{"code": "E_VALIDATION", "message": "lora_name 必填"}])
    class_type = str(body.get("class_type") or "LoraLoaderModelOnly").strip()
    if class_type not in _LORA_ADD_CLASSES:
        raise ValidationError(
            "新增 LoRA 仅支持 LoraLoaderModelOnly / MiniMaxH3TurboLoRA",
            errors=[{"code": "E_VALIDATION", "message": f"unsupported class_type {class_type}"}],
        )
    strength = _scalar_strength(body.get("strength", body.get("strength_model", 1.0)))
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(str(wid))
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", str(wid))
        graph = wf.get("graph") or {}
        tail = _find_lora_tail(graph)
        consumers = _model_consumers(graph, tail, 0)
        if not consumers:
            raise ValidationError(
                "底模链后面没有模型消费节点，无法插入 LoRA",
                errors=[{"code": "E_VALIDATION", "message": "no model consumer"}],
            )
        new_id = _next_node_id(graph)
        if class_type == "MiniMaxH3TurboLoRA":
            node: dict[str, Any] = {
                "class_type": class_type,
                "inputs": {"model": [tail, 0], "lora_name": name, "strength": strength, "low_vram": False},
                "_meta": {"title": f"LoRA {name} @{strength}"},
            }
        else:
            node = {
                "class_type": class_type,
                "inputs": {"model": [tail, 0], "lora_name": name, "strength_model": strength},
                "_meta": {"title": f"LoRA {name} @{strength}"},
            }
        for cid, field in consumers:
            graph[cid]["inputs"][field] = [new_id, 0]
        graph[new_id] = node
        _refresh_analysis(wf, comfy_url=comfy_url)
        detail = _save_edited(data_dir, wid, wf, store)
    return {"workflow": detail, "node_id": new_id}


def update_lora(data_dir: Path | str, wid: str, node_id: str, body: Any, *,
                comfy_url: str | None = None) -> dict:
    """Change an existing LoRA node's file name and/or strength."""
    if not isinstance(body, dict):
        raise ValidationError("LoRA 修改请求体必须是 JSON 对象",
                              errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    nid = str(node_id)
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(str(wid))
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", str(wid))
        graph = wf.get("graph") or {}
        node = _node_of(graph, nid)
        cls = _class_of(graph, nid)
        if not isinstance(node, dict) or cls not in _LORA_CLASSES:
            raise NotFoundError("LoRA 节点", nid)
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            inputs = {}
            node["inputs"] = inputs
        changed = False
        if "lora_name" in body:
            name = str(body.get("lora_name") or "").strip()
            if not name:
                raise ValidationError("lora_name 不能为空",
                                      errors=[{"code": "E_VALIDATION", "message": "lora_name 必填"}])
            inputs["lora_name"] = name
            changed = True
        strength_keys = [k for k in ("strength", "strength_model") if k in body]
        if strength_keys:
            value = _scalar_strength(body[strength_keys[0]])
            if cls in ("LoraLoader", "LoraLoaderModelOnly"):
                inputs["strength_model"] = value
            else:
                inputs["strength"] = value
                if "strength_model" in inputs:
                    inputs["strength_model"] = value
            changed = True
        if "strength_clip" in body and cls == "LoraLoader":
            inputs["strength_clip"] = _scalar_strength(body.get("strength_clip"), "strength_clip")
            changed = True
        if not changed:
            raise ValidationError("没有可更新的字段（lora_name / strength）",
                                  errors=[{"code": "E_VALIDATION", "message": "no updatable field"}])
        _refresh_analysis(wf, comfy_url=comfy_url)
        return _save_edited(data_dir, wid, wf, store)


def delete_lora(data_dir: Path | str, wid: str, node_id: str, *,
                comfy_url: str | None = None) -> dict:
    """Remove a LoRA node and rewire its consumers back to its sources."""
    nid = str(node_id)
    with _STORE_LOCK:
        store = _load_workflows(data_dir)
        wf = store["items"].get(str(wid))
        if not isinstance(wf, dict):
            raise NotFoundError("工作流", str(wid))
        graph = wf.get("graph") or {}
        node = _node_of(graph, nid)
        cls = _class_of(graph, nid)
        if not isinstance(node, dict) or cls not in _LORA_CLASSES:
            raise NotFoundError("LoRA 节点", nid)
        inputs = _inputs_of(graph, nid)
        model_src = inputs.get("model")
        clip_src = inputs.get("clip")
        problem = None
        for cid in _node_ids(graph):
            if str(cid) == nid:
                continue
            c_inputs = graph[cid].get("inputs")
            if not isinstance(c_inputs, dict):
                continue
            for field, value in list(c_inputs.items()):
                pair = _link_pair(value)
                if not pair or pair[0] != nid:
                    continue
                if pair[1] == 0 and _is_link(model_src):
                    c_inputs[field] = [str(model_src[0]), int(model_src[1])]
                elif pair[1] == 1 and _is_link(clip_src):
                    c_inputs[field] = [str(clip_src[0]), int(clip_src[1])]
                else:
                    problem = (cid, field, pair[1])
                    break
            if problem:
                break
        if problem:
            raise ConflictError(
                f"节点 #{problem[0]}.{problem[1]} 引用了 LoRA #{nid} 的输出槽 {problem[2]}，无法安全重连",
                fix="先手工改掉该连线，再删除 LoRA",
                details={"consumer": problem[0], "field": problem[1], "slot": problem[2]},
            )
        del graph[nid]
        _refresh_analysis(wf, comfy_url=comfy_url)
        return _save_edited(data_dir, wid, wf, store)


# ===========================================================================
# 9. Apply bindings / run request preparation
# ===========================================================================
def _binding_target_value(
    graph: dict,
    bindings: list[dict],
    *,
    prompt: str | None = None,
    negative_prompt: str | None = None,
    images: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
    use_overrides: bool = True,
) -> list[tuple[dict, Any]]:
    """Compute the effective ``(binding, value)`` writes for a run."""
    params = params or {}
    images = images or {}
    writes: list[tuple[dict, Any]] = []
    for b in bindings:
        if not isinstance(b, dict):
            continue
        key = str(b.get("key") or "")
        node_id = str(b.get("node_id") or "")
        field = str(b.get("field") or "")
        value: Any = None
        has = False
        overridden = bool(b.get("overridden"))
        if key == "prompt":
            if prompt is not None:
                value, has = prompt, True
            elif use_overrides and overridden and b.get("current") is not None:
                value, has = b.get("current"), True
        elif key == "negative_prompt":
            if negative_prompt is not None:
                value, has = negative_prompt, True
            elif use_overrides and overridden and b.get("current") is not None:
                value, has = b.get("current"), True
        elif key.startswith("image_"):
            if key in images:
                value, has = images[key], True
            elif node_id in images:
                value, has = images[node_id], True
            elif use_overrides and overridden and b.get("current") not in (None, ""):
                value, has = b.get("current"), True
        elif key in _PARAM_KEYS:
            if key in params and params[key] is not None:
                value, has = params[key], True
            elif use_overrides and overridden and b.get("current") is not None:
                value, has = b.get("current"), True
        if not has:
            continue
        writes.append((b, value))
    return writes


def apply_bindings(
    graph: dict,
    bindings: list[dict],
    *,
    prompt: str | None = None,
    negative_prompt: str | None = None,
    images: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
    use_overrides: bool = True,
) -> tuple[dict, list[dict]]:
    """Return ``(patched_graph, applied)`` without mutating ``graph``.

    ``images`` values must already be the final ComfyUI input names (the run
    worker uploads local files first).  ``params`` values are validated by
    :func:`prepare_run`; this function re-validates lightly so direct callers
    stay safe.  Raises :class:`ValidationError` when a binding points to a
    missing node/field.
    """
    patched = copy.deepcopy(graph)
    applied: list[dict] = []
    for b, value in _binding_target_value(
        graph, bindings, prompt=prompt, negative_prompt=negative_prompt,
        images=images, params=params, use_overrides=use_overrides,
    ):
        key = str(b.get("key") or "")
        node_id = str(b.get("node_id") or "")
        field = str(b.get("field") or "")
        node = patched.get(node_id)
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            raise ValidationError(
                "绑定指向的节点不存在：#%s（key=%s）" % (node_id, key),
                errors=[{"code": "E_VALIDATION", "message": "node_id=%r" % node_id}],
                fix="在绑定编辑里重新指定节点，或重新导入工作流。",
            )
        if field not in node["inputs"]:
            raise ValidationError(
                "绑定字段不存在：#%s.%s（key=%s）" % (node_id, field, key),
                errors=[{"code": "E_VALIDATION", "message": "field=%r" % field}],
                fix="在绑定编辑里重新指定字段，或重新导入工作流。",
            )
        cls = str(node.get("class_type") or "")
        if key in ("prompt", "negative_prompt"):
            if value is None:
                continue
            if not isinstance(value, str):
                raise ValidationError("提示词必须是字符串", errors=[{"code": "E_VALIDATION", "message": "%s 必须是字符串" % key}])
            new_value: Any = value
        elif key.startswith("image_"):
            if value is None:
                continue
            if not isinstance(value, str) or not value.strip():
                raise ValidationError("图片值必须是非空字符串", errors=[{"code": "E_VALIDATION", "message": "%s=%r" % (key, value)}])
            new_value = value.strip()
        elif key in _PARAM_KEYS:
            if value is None:
                continue
            if key == "output_prefix":
                if not isinstance(value, str) or not value.strip():
                    raise ValidationError("output_prefix 不能为空", errors=[{"code": "E_VALIDATION", "message": "output_prefix=%r" % (value,)}])
                v = value.strip().replace("\\", "/")
                # SaveVideo / VHS_VideoCombine expect "video/<name>" by convention.
                if cls in VIDEO_SAVE_CLASSES and "/" not in v:
                    v = "video/" + v
                new_value = v
            elif key == "cfg":
                new_value = float(value)
            else:
                new_value = int(value)
        else:
            continue
        node["inputs"][field] = new_value
        applied.append({"key": key, "node_id": node_id, "field": field, "value": new_value})
    return patched, applied


def _resolve_local_image(value: str, home: Path | None) -> Path | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    p = Path(raw).expanduser()
    if p.is_absolute():
        return p if p.is_file() else None
    bases: list[Path] = []
    if home is not None:
        bases.append(Path(home))
        bases.append(Path(home).parent)
    bases.append(Path.cwd())
    for base in bases:
        cand = (base / p)
        try:
            if cand.is_file():
                return cand.resolve()
        except OSError:
            continue
    return None


def _validate_run_params(params: Any) -> dict[str, Any]:
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise ValidationError("params 必须是对象", errors=[{"code": "E_VALIDATION", "message": "params 必须是对象"}])
    unknown = [k for k in params.keys() if k not in _PARAM_KEYS]
    if unknown:
        raise ValidationError(
            "params 含未知字段：%s" % "、".join(map(str, unknown)),
            errors=[{"code": "E_VALIDATION", "message": "允许字段：%s" % "/".join(_PARAM_KEYS)}],
            fix="params 仅支持 seed、steps、cfg、width、height、output_prefix。",
        )
    out: dict[str, Any] = {}
    for k in _PARAM_KEYS:
        if k not in params or params[k] is None:
            continue
        v = params[k]
        if k == "seed":
            out[k] = _coerce_number(k, v, lo=0, hi=2**64 - 1, integer=True)
        elif k == "steps":
            out[k] = _coerce_number(k, v, lo=1, hi=10000, integer=True)
        elif k == "cfg":
            out[k] = _coerce_number(k, v, lo=0.0, hi=100.0, integer=False)
        elif k in ("width", "height"):
            out[k] = _coerce_number(k, v, lo=16, hi=16384, integer=True)
        elif k == "output_prefix":
            if not isinstance(v, str) or not v.strip():
                raise ValidationError("params.output_prefix 必须是非空字符串", errors=[{"code": "E_VALIDATION", "message": "output_prefix=%r" % (v,)}])
            out[k] = v.strip()
    return out


def prepare_run(workflow: dict, body: Any, *, home: Path | None = None) -> dict:
    """Validate a run request against the workflow; return a normalised request.

    Raises :class:`ValidationError` for bad params / missing images / bad
    bindings *before* a run record or background thread is created.
    """
    if body is None:
        body = {}
    if not isinstance(body, dict):
        raise ValidationError("运行请求体必须是 JSON 对象", errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    graph = workflow.get("graph") or {}
    bindings = workflow.get("bindings") or []

    prompt = body.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        raise ValidationError("prompt 必须是字符串", errors=[{"code": "E_VALIDATION", "message": "prompt 类型非法"}])
    negative = body.get("negative_prompt")
    if negative is not None and not isinstance(negative, str):
        raise ValidationError("negative_prompt 必须是字符串", errors=[{"code": "E_VALIDATION", "message": "negative_prompt 类型非法"}])

    params = _validate_run_params(body.get("params"))

    raw_images = body.get("images")
    if raw_images is None:
        raw_images = {}
    if not isinstance(raw_images, dict):
        raise ValidationError("images 必须是对象：{<绑定key>: <本地图片路径>}", errors=[{"code": "E_VALIDATION", "message": "images 必须是对象"}])

    image_bindings = [b for b in bindings if isinstance(b, dict) and str(b.get("key") or "").startswith("image_")]
    by_key = {str(b["key"]): b for b in image_bindings}
    by_node = {str(b["node_id"]): b for b in image_bindings}
    uploads: list[dict] = []
    used_keys: set[str] = set()
    errors: list[str] = []
    for raw_key, raw_path in raw_images.items():
        k = str(raw_key)
        binding = by_key.get(k) or by_node.get(k)
        if binding is None:
            errors.append("images 键 %r 未匹配任何图片绑定（可用：%s）" % (k, "、".join(sorted(by_key.keys())) or "无"))
            continue
        if not isinstance(raw_path, str) or not raw_path.strip():
            errors.append("图片路径必须是非空字符串（键 %s）" % k)
            continue
        resolved = _resolve_local_image(raw_path, home)
        if resolved is None:
            errors.append("图片文件不存在：%s（键 %s）" % (raw_path, k))
            continue
        bkey = str(binding["key"])
        if bkey in used_keys:
            continue
        used_keys.add(bkey)
        uploads.append({"binding_key": bkey, "node_id": str(binding["node_id"]), "path": str(resolved), "source": raw_path})

    # Required image bindings must end up with a non-empty value.
    for b in image_bindings:
        bkey = str(b["key"])
        if bkey in used_keys:
            continue
        cur = b.get("current")
        if b.get("overridden"):
            cur = b.get("current")
        if not str(cur or "").strip():
            errors.append("缺少必填图片 %s（%s）：请在运行表单里填本地图片路径" % (bkey, b.get("label") or ("LoadImage #%s" % b.get("node_id"))))

    if errors:
        raise ValidationError(
            "运行参数校验失败：" + "；".join(errors[:4]),
            errors=[{"code": "E_VALIDATION", "message": e} for e in errors],
            fix="图片可填绝对路径或相对工坊目录的路径（如 tests/fixtures/media/x.png）；ComfyUI 已有输入文件可留空沿用。",
        )

    # Dry-apply to catch broken bindings / overrides before enqueueing.
    placeholder_images = {u["binding_key"]: "__upload__" for u in uploads}
    apply_bindings(
        graph, bindings,
        prompt=prompt, negative_prompt=negative,
        images=placeholder_images, params=params, use_overrides=True,
    )

    project_id = body.get("project_id")
    if project_id is not None and not isinstance(project_id, str):
        raise ValidationError("project_id 必须是字符串", errors=[{"code": "E_VALIDATION", "message": "project_id 类型非法"}])

    return {
        "prompt": prompt,
        "negative_prompt": negative,
        "image_uploads": uploads,
        "params": params,
        "project_id": project_id,
    }


# ===========================================================================
# 10. Run storage + execution
# ===========================================================================
def _update_run(data_dir: Path | str, rid: str, **fields: Any) -> dict | None:
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        run = runs["items"].get(str(rid))
        if not isinstance(run, dict):
            return None
        run.update(fields)
        _save_runs(data_dir, runs)
        return copy.deepcopy(run)


def _append_run_log(data_dir: Path | str, rid: str, message: str) -> None:
    line = "[%s] %s" % (datetime.now(TZ).strftime("%H:%M:%S"), message)
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        run = runs["items"].get(str(rid))
        if not isinstance(run, dict):
            return
        log = run.get("log")
        if not isinstance(log, list):
            log = []
            run["log"] = log
        log.append(line)
        _save_runs(data_dir, runs)


def list_runs(data_dir: Path | str, workflow_id: str | None = None, limit: int = 50) -> list[dict]:
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        items = [r for r in runs["items"].values() if isinstance(r, dict)]
    if workflow_id:
        items = [r for r in items if str(r.get("workflow_id") or "") == str(workflow_id)]
    items.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    try:
        n = max(1, min(int(limit), 200))
    except (TypeError, ValueError):
        n = 50
    return [_run_summary(r) for r in items[:n]]


def get_run(data_dir: Path | str, rid: str) -> dict:
    rid = str(rid)
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        run = runs["items"].get(rid)
        if not isinstance(run, dict):
            raise NotFoundError("工作流运行", rid)
        return copy.deepcopy(run)


class _RunCancelled(Exception):
    """Internal signal: the user asked to cancel this run."""


def _classify_output_kind(dl: dict) -> str:
    bucket = str(dl.get("kind") or "").lower()
    if bucket in ("videos", "video"):
        return "video"
    if bucket in ("images", "image", "gifs", "gif"):
        return "image"
    if bucket in ("audio", "audios"):
        return "audio"
    name = str(dl.get("filename") or dl.get("path") or "").lower()
    if name.endswith((".mp4", ".webm", ".mov", ".mkv", ".avi")):
        return "video"
    if name.endswith((".mp3", ".wav", ".flac", ".ogg", ".m4a")):
        return "audio"
    if name.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp")):
        return "image"
    return "file"


def _output_entries(downloaded: list[dict], exports_dir: Path, wid: str, rid: str) -> list[dict]:
    base = exports_dir.resolve()
    out: list[dict] = []
    for dl in downloaded:
        path = Path(str(dl.get("path") or ""))
        try:
            resolved = path.resolve()
        except OSError:
            resolved = path
        rel = ""
        try:
            rel = resolved.relative_to(base).as_posix()
        except ValueError:
            rel = ""
        url = ""
        if rel:
            url = "/api/workflows/media/" + quote(rel, safe="/")
        kind = _classify_output_kind(dl)
        size = dl.get("size")
        if not isinstance(size, int):
            try:
                size = resolved.stat().st_size if resolved.is_file() else 0
            except OSError:
                size = 0
        entry: dict[str, Any] = {
            "path": str(resolved),
            "rel": rel,
            "url": url,
            "filename": str(dl.get("filename") or resolved.name),
            "kind": kind,
            "size": size,
            "node_id": str(dl.get("node_id") or ""),
        }
        if dl.get("subfolder"):
            entry["subfolder"] = str(dl["subfolder"])
        out.append(entry)
    return out


def _run_worker(
    run_id: str,
    *,
    data_dir: Path | str,
    exports_dir: Path | str,
    comfy_url: str,
    workflow: dict,
    request: dict,
) -> None:
    """Background thread body: upload → submit → wait → download → persist."""
    data_dir_p = Path(data_dir)
    exports_p = Path(exports_dir)
    wid = str(workflow.get("id") or "")
    active = _ACTIVE_RUNS.get(run_id) or {}
    cancel_event: threading.Event = active.get("cancel") or threading.Event()
    client: ComfyClient | None = None
    status = "failed"
    error: dict | None = None
    outputs: list[dict] = []
    started_mono = time.monotonic()
    out_dir = exports_p / RUNS_DIR_NAME / wid / run_id
    final_polls = 0
    elapsed: float | None = None
    prompt_id: str | None = None

    def _log(msg: str) -> None:
        _append_run_log(data_dir_p, run_id, msg)

    try:
        _update_run(data_dir_p, run_id, status="running", started_at=_iso_now())
        out_dir.mkdir(parents=True, exist_ok=True)
        _log("开始运行：%s（%s，%s 节点）" % (workflow.get("name") or wid, workflow.get("kind"), len(workflow.get("graph") or {})))
        if cancel_event.is_set():
            raise _RunCancelled()

        client = ComfyClient(comfy_url)
        if active is not None:
            active["client"] = client
        health = client.health(timeout=2.0)
        if not health.get("online"):
            raise ComfyOffline(
                "ComfyUI 8188 离线（%s）：%s；请先启动本机 ComfyUI 再运行工作流" % (comfy_url, health.get("error") or "连接失败"),
                url=comfy_url,
            )
        _log("ComfyUI 在线：%s（%s）" % (comfy_url, health.get("version") or "版本未知"))

        # 1) upload local images and map binding key -> ComfyUI input name
        comfy_images: dict[str, str] = {}
        for item in request.get("image_uploads") or []:
            if cancel_event.is_set():
                raise _RunCancelled()
            p = Path(str(item["path"]))
            try:
                up = client.upload(p)
            except FileNotFoundError as exc:
                raise ValidationError(
                    "要上传的图片不存在：%s" % p,
                    errors=[{"code": "E_VALIDATION", "message": "图片不存在：%s" % p}],
                    fix="检查运行表单里的图片路径；文件可能在提交后被移动/删除。",
                ) from exc
            comfy_images[str(item["binding_key"])] = str(up["comfy_name"])
            _log("上传图片 %s → ComfyUI 输入 %s" % (p.name, up["comfy_name"]))
        if cancel_event.is_set():
            raise _RunCancelled()

        # 2) apply bindings / overrides onto a deep copy
        patched, applied = apply_bindings(
            workflow.get("graph") or {},
            workflow.get("bindings") or [],
            prompt=request.get("prompt"),
            negative_prompt=request.get("negative_prompt"),
            images=comfy_images,
            params=request.get("params") or {},
            use_overrides=True,
        )
        _update_run(data_dir_p, run_id, applied=applied)
        if applied:
            _log("应用绑定 %d 项：%s" % (len(applied), "、".join("%s→#%s.%s" % (a["key"], a["node_id"], a["field"]) for a in applied[:10])))
        else:
            _log("未覆盖任何绑定，使用工作流原始参数")

        # 3) submit — free VRAM first when the shared queue is idle.
        try:
            client.free_if_idle(unload_models=True, free_memory=True, timeout=10.0)
        except Exception:  # noqa: BLE001 - best-effort cleanup
            pass
        submitted = client.prompt(patched)
        prompt_id = str(submitted["prompt_id"])
        if active is not None:
            active["prompt_id"] = prompt_id
        _update_run(data_dir_p, run_id, prompt_id=prompt_id, polls=0)
        _log("已提交 ComfyUI：prompt_id=%s" % prompt_id)

        # 4) wait (poll) with cancellation + throttled progress persistence
        last_progress = [time.monotonic()]

        def _on_poll(polls: int, _entry: dict | None) -> None:
            nonlocal final_polls
            final_polls = polls
            if active is not None:
                active["polls"] = polls
            if cancel_event.is_set():
                try:
                    client.cancel(prompt_id, allow_unknown=True, timeout=3.0)  # type: ignore[union-attr]
                except Exception:  # noqa: BLE001 - best effort
                    pass
                raise _RunCancelled()
            now = time.monotonic()
            if now - last_progress[0] >= 1.0:
                last_progress[0] = now
                _update_run(data_dir_p, run_id, polls=polls)

        result = client.wait(prompt_id, timeout=DEFAULT_RUN_TIMEOUT, poll=RUN_POLL_INTERVAL, on_poll=_on_poll)
        final_polls = int(result.get("polls") or final_polls or 0)
        _log("ComfyUI 执行完成（轮询 %d 次，耗时 %.1fs）" % (final_polls, float(result.get("elapsed") or 0.0)))

        # 5) collect + download outputs
        refs = extract_output_refs(result.get("entry"))
        if not refs:
            raise ComfyOutputMissing("任务完成但 history 里没有产物引用（检查 SaveImage/SaveVideo 是否接线）", prompt_id=prompt_id)
        downloaded = client.download_outputs(result.get("entry"), out_dir)
        if not downloaded:
            raise ComfyOutputMissing("任务完成但未能下载任何产物", prompt_id=prompt_id)
        outputs = _output_entries(downloaded, exports_p, wid, run_id)
        for o in outputs:
            _log("产物：%s（%s，%s bytes）" % (o["filename"], o["kind"], o.get("size", 0)))
        status = "succeeded"
    except _RunCancelled:
        status = "cancelled"
        _log("运行已取消（用户请求）")
    except ComfyCancelled as exc:
        status = "cancelled"
        _log("运行已取消：%s" % exc)
    except ManjuError as exc:
        status = "failed"
        error = exc.to_dict()
        _log("运行失败：%s %s" % (exc.code, exc.message))
    except ComfyError as exc:
        status = "failed"
        error = exc.to_dict()
        _log("ComfyUI 错误：%s %s" % (exc.code, exc.message))
    except Exception as exc:  # noqa: BLE001 - never let the worker die silently
        status = "failed"
        error = {
            "code": "E_INTERNAL",
            "message": "运行失败：%s: %s" % (type(exc).__name__, exc),
            "fix": "查看运行日志与后端日志 logs/app.log；确认工作流节点/模型在 8188 可用。",
        }
        _log("内部错误：%s: %s" % (type(exc).__name__, exc))
    finally:
        elapsed = round(time.monotonic() - started_mono, 2)
        try:
            if client is not None:
                client.close()
        except Exception:  # noqa: BLE001
            pass
        final_fields: dict[str, Any] = {
            "status": status,
            "outputs": outputs,
            "error": error,
            "finished_at": _iso_now(),
            "elapsed": elapsed,
            "polls": final_polls,
        }
        if prompt_id:
            final_fields["prompt_id"] = prompt_id
        try:
            _update_run(data_dir_p, run_id, **final_fields)
            # Persist a human-readable run.log alongside the outputs.
            try:
                runs = _load_runs(data_dir_p)
                run = runs["items"].get(run_id) or {}
                log = run.get("log") or []
                if log:
                    out_dir.mkdir(parents=True, exist_ok=True)
                    (out_dir / "run.log").write_text("\n".join(str(x) for x in log) + "\n", encoding="utf-8")
            except Exception:  # noqa: BLE001
                pass
        except Exception:  # noqa: BLE001
            pass
        with _STORE_LOCK:
            _ACTIVE_RUNS.pop(run_id, None)


def start_run(
    *,
    data_dir: Path | str,
    exports_dir: Path | str,
    comfy_url: str,
    workflow: dict,
    body: Any = None,
    home: Path | None = None,
) -> dict:
    """Validate, persist a queued run, and execute it in a background thread.

    Returns ``{run_id, status: "queued", workflow_id}`` immediately.  Validation
    errors raise :class:`ValidationError` before anything is queued.
    """
    wid = str(workflow.get("id") or "")
    if not wid:
        raise ValidationError("工作流缺少 id", errors=[{"code": "E_VALIDATION", "message": "workflow.id 为空"}])
    request = prepare_run(workflow, body, home=home)
    rid = new_id("wfr")
    now = _iso_now()
    run: dict[str, Any] = {
        "run_id": rid,
        "workflow_id": wid,
        "workflow_name": workflow.get("name") or wid,
        "status": "queued",
        "kind": workflow.get("kind") or "image",
        "created_at": now,
        "started_at": None,
        "finished_at": None,
        "prompt_id": None,
        "polls": 0,
        "elapsed": None,
        "outputs": [],
        "error": None,
        "log": [],
        "applied": [],
        "request": {
            "prompt": request.get("prompt"),
            "negative_prompt": request.get("negative_prompt"),
            "images": {u["binding_key"]: u.get("source") for u in request.get("image_uploads") or []},
            "params": request.get("params") or {},
            "project_id": request.get("project_id"),
        },
        "output_dir": str((Path(exports_dir) / RUNS_DIR_NAME / wid / rid)),
        "comfy_url": comfy_url,
    }
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        runs["items"][rid] = run
        _save_runs(data_dir, runs)
        _ACTIVE_RUNS[rid] = {
            "cancel": threading.Event(),
            "client": None,
            "prompt_id": None,
            "polls": 0,
            "started": time.monotonic(),
            "thread": None,
        }
    worker = threading.Thread(
        target=_run_worker,
        kwargs={
            "run_id": rid,
            "data_dir": data_dir,
            "exports_dir": exports_dir,
            "comfy_url": comfy_url,
            "workflow": copy.deepcopy(workflow),
            "request": request,
        },
        name="wf-run-%s" % rid,
        daemon=True,
    )
    with _STORE_LOCK:
        if rid in _ACTIVE_RUNS:
            _ACTIVE_RUNS[rid]["thread"] = worker
    worker.start()
    return {"run_id": rid, "status": "queued", "workflow_id": wid}


def request_cancel(data_dir: Path | str, rid: str) -> dict:
    """Best-effort cooperative cancel for a queued/running workflow run."""
    rid = str(rid)
    with _STORE_LOCK:
        runs = _load_runs(data_dir)
        if _reconcile_runs_locked(data_dir, runs):
            _save_runs(data_dir, runs)
        run = runs["items"].get(rid)
        if not isinstance(run, dict):
            raise NotFoundError("工作流运行", rid)
        status = str(run.get("status") or "")
        if status not in ("queued", "running"):
            return {"run_id": rid, "cancel_requested": False, "status": status}
        active = _ACTIVE_RUNS.get(rid)
        if active is not None:
            ev = active.get("cancel")
            if isinstance(ev, threading.Event):
                ev.set()
        client = active.get("client") if active else None
        prompt_id = active.get("prompt_id") if active else None
    # Targeted cancel on ComfyUI (never a global interrupt); best effort.
    if client is not None and prompt_id:
        try:
            client.cancel(str(prompt_id), allow_unknown=True, timeout=3.0)
        except Exception:  # noqa: BLE001
            pass
    return {"run_id": rid, "cancel_requested": True, "status": status}


# ===========================================================================
# Public exports
# ===========================================================================
__all__ = [
    "DEFAULT_RUN_TIMEOUT",
    "RUN_POLL_INTERVAL",
    "parse_api_workflow",
    "probe_object_info",
    "detect_kind",
    "analyze_graph",
    "analyze_and_bind",
    "build_bindings",
    "apply_bindings",
    "prepare_run",
    "import_workflow",
    "list_workflows",
    "get_workflow",
    "patch_workflow",
    "delete_workflow",
    "list_runs",
    "get_run",
    "start_run",
    "request_cancel",
]
