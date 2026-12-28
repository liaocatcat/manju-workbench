"""Generate new ComfyUI **API-format** workflows for the AI assistant.

Two request modes are supported (``POST /api/workflows/generate``):

A. **Direct graph** — ``{json: <API JSON object|string>}`` (``graph`` is an
   accepted synonym).  Delegates to :func:`app.core.workflow_import.import_workflow`
   so it behaves exactly like ``POST /api/workflows/import`` (same validation,
   analysis, bindings and persistence).

B. **Recipe driven** — ``{recipe_id, prompt?, seed?, steps?, ...}``.  The
   registry recipe is loaded with :func:`app.registry.loader.load_registry`;
   its ``image`` / ``video`` block is copied and request overrides are applied.
   The graph itself is built by the existing builders (through
   :func:`app.core.stages._build_asset_graph` / ``_build_video_graph``), so all
   C01/C02/C09/C10/C12/C14 guardrails stay in one place.  Builders emit
   symbolic node ids (``unet``, ``sampler``, …); :func:`normalize_graph_ids`
   remaps them to the numeric ids (``"1"``, ``"2"``, …) ComfyUI and the edit
   API expect.

The generated workflow is persisted through the normal import path, therefore
weights / LoRA editing and run endpoints work on it unchanged.  Nothing here
contacts a real ComfyUI / GPU: local image paths are *not* uploaded, only
ComfyUI-side names / placeholder names are embedded in the graph.
"""
from __future__ import annotations

import copy
from typing import Any

from app.adapters.comfy.graphs import base as gbase
from app.adapters.comfy.graphs.h3_single_video import normalize_video_mode
from app.core import stages
from app.core import workflow_import as wf
from app.errors import ManjuError, ValidationError
from app.registry.loader import RegistryError, load_registry

_KIND_HINTS = ("auto", "image", "video")
_DEFAULT_PROMPT = "（占位提示词：请在运行前替换为正式画面描述）"
_DEFAULT_REFS = ["ref_1.png"]
_DEFAULT_FIRST_FRAME = "frame_1.png"
_DEFAULT_LAST_FRAME = "frame_2.png"
_BODY_FIX = (
    "POST /api/workflows/generate  body 二选一："
    "{json|graph: ComfyUI API JSON} 或 "
    "{recipe_id, prompt?, seed?, steps?, cfg?, sampler?, scheduler?, size?, duration_sec?, "
    "fps?, mode?, refs?, first_frame?, last_frame?, loras?, base?, clip?, vae?, audio_vae?}"
)


# ===========================================================================
# Errors / small validators
# ===========================================================================
def _fail(message: str, *, code: str = "E_VALIDATION", fix: str | None = None) -> None:
    raise ValidationError(message, errors=[{"code": code, "message": message}], fix=fix)


def _kind_hint(value: Any) -> str:
    hint = str(value or "auto").strip().lower()
    if hint not in _KIND_HINTS:
        _fail("kind_hint 只能是 auto / image / video", fix=_BODY_FIX)
    return hint


def _coerce_size(value: Any, *, label: str = "size") -> list[int] | None:
    if value is None:
        return None
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        _fail("%s 必须是 [width, height] 两个整数" % label, fix=_BODY_FIX)
    out: list[int] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            _fail("%s 的宽高必须是整数：%r" % (label, value), fix=_BODY_FIX)
        if int(item) != item:
            _fail("%s 的宽高必须是整数：%r" % (label, value), fix=_BODY_FIX)
        n = int(item)
        if n <= 0:
            _fail("%s 的宽高必须为正整数：%r" % (label, value), fix=_BODY_FIX)
        out.append(n)
    return out


def _same_size(value: Any, size: list[int] | None) -> bool:
    if not size or not isinstance(value, (list, tuple)) or len(value) != 2:
        return False
    try:
        return [int(value[0]), int(value[1])] == [int(size[0]), int(size[1])]
    except (TypeError, ValueError):
        return False


def _prompt_of(body: dict) -> tuple[str, bool]:
    """Return ``(prompt, defaulted)``; an omitted/blank prompt gets a placeholder."""
    value = body.get("prompt")
    if value is None:
        return _DEFAULT_PROMPT, True
    if not isinstance(value, str):
        _fail("prompt 必须是字符串", fix=_BODY_FIX)
    text = value.strip()
    if not text:
        return _DEFAULT_PROMPT, True
    return text, False


def _frame_name(value: Any, *, label: str) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        return text
    if isinstance(value, dict):
        names = gbase.validate_refs([value], max_refs=1, label=label)
        return names[0]
    _fail("%s 必须是字符串或 {path: ...}：%r" % (label, value), fix=_BODY_FIX)
    return None


def _refs_of(body: dict) -> list[str]:
    raw = body.get("refs")
    if raw is None:
        return []
    return gbase.validate_refs(raw, max_refs=9, label="refs")


# ===========================================================================
# Graph node-id normalisation
# ===========================================================================
def _remap_value(value: Any, mapping: dict[str, str]) -> Any:
    if isinstance(value, (list, tuple)) and len(value) == 2:
        first, slot = value[0], value[1]
        if (
            isinstance(first, (str, int))
            and not isinstance(first, bool)
            and isinstance(slot, int)
            and not isinstance(slot, bool)
        ):
            new_id = mapping.get(str(first))
            if new_id is not None:
                return [new_id, int(slot)]
    if isinstance(value, dict):
        return {k: _remap_value(v, mapping) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_remap_value(v, mapping) for v in value]
    return value


def normalize_graph_ids(graph: Any) -> tuple[dict, dict[str, str]]:
    """Remap node ids to ``"1"``, ``"2"``, … and rewrite every link.

    Returns ``(new_graph, id_map)`` where ``id_map`` maps symbolic id ->
    numeric id.  Node order follows the builder's insertion order (loaders
    first for the existing H3 / Qwen builders).
    """
    if not isinstance(graph, dict) or not graph:
        _fail("待保存的工作流 graph 为空", code="E_GENERATE_EMPTY_GRAPH")
    mapping: dict[str, str] = {}
    for i, old in enumerate(graph.keys(), start=1):
        mapping[str(old)] = str(i)
    new_graph: dict[str, dict] = {}
    for old, node in graph.items():
        if not isinstance(node, dict):
            _fail("工作流节点 #%s 不是对象" % old, code="E_GENERATE_BAD_GRAPH")
        new_node = copy.deepcopy(node)
        inputs = new_node.get("inputs")
        if isinstance(inputs, dict):
            new_node["inputs"] = _remap_value(inputs, mapping)
        new_graph[mapping[str(old)]] = new_node
    return new_graph, mapping


# ===========================================================================
# Recipe helpers
# ===========================================================================
def _override_weight_fields(block: dict, body: dict) -> None:
    for key in ("base", "clip", "vae", "audio_vae"):
        if key not in body or body[key] is None:
            continue
        value = body[key]
        if not isinstance(value, str) or not value.strip():
            _fail("%s 必须是非空字符串" % key, fix=_BODY_FIX)
        block[key] = value.strip()


def _apply_loras(block: dict, body: dict) -> None:
    if "loras" not in body or body["loras"] is None:
        return
    raw = body["loras"]
    if not isinstance(raw, (list, tuple)):
        _fail("loras 必须是数组：[{name, strength}]", fix=_BODY_FIX)
    block["loras"] = gbase.norm_loras(raw)


def _apply_recipe_overrides(block: dict, body: dict) -> None:
    for key in ("steps", "cfg"):
        if key in body and body[key] is not None:
            block[key] = body[key]
    for key in ("sampler", "scheduler"):
        if key in body and body[key] is not None:
            value = body[key]
            if not isinstance(value, str) or not value.strip():
                _fail("%s 必须是非空字符串" % key, fix=_BODY_FIX)
            block[key] = value.strip().lower()
    if "negative" in body and body["negative"] is not None:
        if not isinstance(body["negative"], str):
            _fail("negative 必须是字符串", fix=_BODY_FIX)
        block["negative"] = body["negative"]
    _override_weight_fields(block, body)
    _apply_loras(block, body)


def _lora_name(item: Any) -> str:
    return str(item.get("name") or "") if isinstance(item, dict) else str(item or "")


def _default_image_size(block: dict) -> list[int] | None:
    # 9:16 preferred when the recipe declares a vertical size.
    for key in ("vertical", "size", "portrait", "keyframe", "square"):
        size = _coerce_or_none(block.get(key))
        if size:
            return size
    sizes = block.get("sizes")
    if isinstance(sizes, dict):
        for key in ("portrait", "keyframe", "fourview", "square"):
            size = _coerce_or_none(sizes.get(key))
            if size:
                return size
    return None


def _coerce_or_none(value: Any) -> list[int] | None:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        return None
    try:
        w, h = int(value[0]), int(value[1])
    except (TypeError, ValueError):
        return None
    if w <= 0 or h <= 0:
        return None
    return [w, h]


def _default_video_size(block: dict) -> list[int] | None:
    sba = block.get("size_by_aspect")
    if isinstance(sba, dict):
        for key in ("9:16", "9：16"):
            size = _coerce_or_none(sba.get(key))
            if size:
                return size
    for key in ("vertical", "size"):
        size = _coerce_or_none(block.get(key))
        if size:
            return size
    sizes = block.get("sizes")
    if isinstance(sizes, dict):
        for value in sizes.values():
            size = _coerce_or_none(value)
            if size:
                return size
    return None


def _asset_kind_alias(key: str) -> str | None:
    mapping = {
        "portrait": "portrait", "landscape": "landscape", "fourview": "fourview",
        "keyframe": "keyframe", "square": "square", "horizontal": "landscape",
        "vertical": "portrait",
    }
    return mapping.get(key)


def _infer_asset_kind(block: dict, size: list[int] | None) -> str:
    """Infer the builder's ``asset_kind`` from the resolved size."""
    sizes = block.get("sizes")
    if size and isinstance(sizes, dict):
        for key, value in sizes.items():
            if _same_size(value, size):
                alias = _asset_kind_alias(str(key))
                if alias:
                    return alias
    if size:
        for key in ("vertical", "horizontal", "portrait", "landscape",
                    "fourview", "keyframe", "square"):
            if _same_size(block.get(key), size):
                alias = _asset_kind_alias(key)
                if alias:
                    return alias
    if size and size[1] >= size[0]:
        return "portrait"
    return "landscape"


def _video_engine(block: dict) -> str:
    acc = str(block.get("accelerator_kind") or "").strip().lower()
    loras = block.get("loras") or []
    if acc == "pika" or any("pika" in _lora_name(l).lower() for l in loras):
        return "h3_pika"
    return "h3_single_video"


def _apply_mode_to_video_block(block: dict, mode: str) -> None:
    """Switch base / Pika LoRA variant for i2va / fl2va recipes (when declared)."""
    if mode == "ref2va":
        return
    base_by_task = block.get("base_by_task")
    if isinstance(base_by_task, dict):
        alt_base = base_by_task.get(mode)
        if isinstance(alt_base, str) and alt_base.strip():
            block["base"] = alt_base.strip()
    fl2va_loras = block.get("fl2va_loras")
    if isinstance(fl2va_loras, dict):
        alt = fl2va_loras.get("fl2va") or fl2va_loras.get("i2va")
        if isinstance(alt, list):
            current = list(block.get("loras") or [])
            keep = [l for l in current if "pika" not in _lora_name(l).lower()]
            block["loras"] = keep + copy.deepcopy(alt)


# ===========================================================================
# Dummy client: generation never uploads local files to ComfyUI
# ===========================================================================
class _NoUploadClient:
    """Stands in for ``ComfyClient`` while building video graphs."""

    def upload(self, *args: Any, **kwargs: Any) -> dict:  # pragma: no cover - safety net
        raise ValidationError(
            "生成工作流时不会上传本地文件",
            errors=[{"code": "E_VALIDATION", "message": "local upload disabled during generate"}],
            fix=(
                "refs / first_frame / last_frame 请填 ComfyUI 端已存在的文件名或占位名"
                "（如 ref_1.png）；本地图片请先上传到 ComfyUI，或在生成后通过运行接口替换。"
            ),
        )


# ===========================================================================
# Mode A: direct graph
# ===========================================================================
def _generate_direct(settings: Any, body: dict, *, comfy_url: str | None) -> dict:
    kind_hint = _kind_hint(body.get("kind_hint"))
    name = body.get("name")
    if name is not None and not isinstance(name, str):
        _fail("name 必须是字符串", fix=_BODY_FIX)
    raw = body.get("json") if body.get("json") is not None else body.get("graph")
    detail = wf.import_workflow(
        data_dir=settings.data_dir,
        raw_json=raw,
        name=name,
        kind_hint=kind_hint,
        comfy_url=comfy_url,
    )
    src = detail.get("source") or {}
    return {
        "workflow": detail,
        "source": {
            "mode": "direct",
            "format": "comfyui_api",
            "kind_hint": kind_hint,
            "wrapped": bool(src.get("wrapped")),
        },
    }


# ===========================================================================
# Mode B: recipe driven
# ===========================================================================
def _build_image(settings: Any, body: dict, recipe: dict, recipe_id: str) -> dict:
    block = copy.deepcopy(recipe.get("image") or {})
    if not isinstance(block, dict):
        _fail("recipe %s 缺少 image 配置" % recipe_id, code="E_RECIPE_BAD", fix=_BODY_FIX)
    engine = str(block.get("engine") or block.get("builder") or "")
    if engine not in stages.IMAGE_ENGINES:
        _fail(
            "图片引擎 %r 暂不支持生成工作流（仅 %s）" % (engine, "、".join(sorted(stages.IMAGE_ENGINES))),
            code="E_RECIPE_KIND_UNSUPPORTED",
            fix="换用 t2i 图片 recipe（如 R-IMG-25D-V1 / R-IMG-H3-REAL）；edit/controlnet/upscale recipe 请另行处理。",
        )
    prompt, prompt_defaulted = _prompt_of(body)
    seed = body.get("seed") if body.get("seed") is not None else gbase.DEFAULT_SEED
    _apply_recipe_overrides(block, body)

    size = _coerce_size(body.get("size")) or _default_image_size(block)
    if not size:
        _fail("recipe %s 没有默认 size，请在请求中传 size=[w, h]" % recipe_id, fix=_BODY_FIX)

    asset_kind = body.get("asset_kind") or body.get("role")
    if asset_kind is not None:
        if not isinstance(asset_kind, str) or not asset_kind.strip():
            _fail("asset_kind 必须是非空字符串", fix=_BODY_FIX)
        asset_kind = asset_kind.strip()
    else:
        asset_kind = _infer_asset_kind(block, size)
    block["size"] = list(size)

    params = {
        "image": block,
        "engine": engine,
        "prompt": prompt,
        "seed": seed,
        "size": list(size),
        "asset_kind": asset_kind,
        "role": asset_kind,
    }
    try:
        graph, meta = stages._build_asset_graph(params, _NoUploadClient())  # type: ignore[arg-type]
    except ManjuError:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a structured 422
        raise ValidationError(
            "按 recipe 生成图片 graph 失败：%s" % exc,
            errors=[{"code": "E_GENERATE_FAILED", "message": str(exc)}],
        ) from exc
    return {
        "graph": graph,
        "meta": meta if isinstance(meta, dict) else {},
        "engine": engine,
        "prompt": prompt,
        "prompt_defaulted": prompt_defaulted,
        "seed": seed,
        "size": list(size),
        "asset_kind": asset_kind,
    }


def _build_video(settings: Any, body: dict, recipe: dict, recipe_id: str) -> dict:
    block = copy.deepcopy(recipe.get("video") or {})
    if not isinstance(block, dict):
        _fail("recipe %s 缺少 video 配置" % recipe_id, code="E_RECIPE_BAD", fix=_BODY_FIX)
    prompt, prompt_defaulted = _prompt_of(body)
    seed = body.get("seed") if body.get("seed") is not None else gbase.DEFAULT_SEED

    mode_raw = body.get("mode") if body.get("mode") is not None else block.get("mode") or "ref2va"
    try:
        mode = normalize_video_mode(mode_raw)
    except ManjuError:
        raise
    except Exception as exc:  # noqa: BLE001
        _fail("mode 非法：%r（可用 ref2va / i2va / fl2va）" % (mode_raw,), fix=_BODY_FIX)
        raise exc

    # Switch base / LoRA variant before applying explicit request overrides.
    _apply_mode_to_video_block(block, mode)
    _apply_recipe_overrides(block, body)

    engine = _video_engine(block)
    size = _coerce_size(body.get("size")) or _default_video_size(block)
    if not size:
        size = list(gbase.PIKA_DEFAULT_SIZE if engine == "h3_pika" else gbase.VIDEO_DEFAULT_SIZE)

    duration_raw = body.get("duration_sec")
    if duration_raw is None:
        duration_raw = block.get("duration_default")
    if duration_raw is None:
        duration_raw = 5.0
    if isinstance(duration_raw, bool) or not isinstance(duration_raw, (int, float)):
        _fail("duration_sec 必须是数字", fix=_BODY_FIX)
    duration = float(duration_raw)
    if duration <= 0:
        _fail("duration_sec 必须 > 0", fix=_BODY_FIX)

    fps_raw = body.get("fps")
    if fps_raw is None:
        fps_raw = block.get("fps") or 24
    if isinstance(fps_raw, bool) or not isinstance(fps_raw, (int, float)):
        _fail("fps 必须是数字", fix=_BODY_FIX)
    fps = int(fps_raw)
    if fps <= 0:
        _fail("fps 必须 > 0", fix=_BODY_FIX)

    refs = _refs_of(body)
    first_frame = _frame_name(body.get("first_frame"), label="first_frame")
    last_frame = _frame_name(body.get("last_frame"), label="last_frame")
    if mode == "ref2va":
        if not refs:
            refs = list(_DEFAULT_REFS)
    elif mode == "i2va":
        if refs:
            _fail("mode=i2va 不接 refs，请改用 first_frame（参考生视频请用 ref2va）", fix=_BODY_FIX)
        if not first_frame:
            first_frame = _DEFAULT_FIRST_FRAME
    else:  # fl2va
        if refs:
            _fail("mode=fl2va 不接 refs，请改用 first_frame / last_frame", fix=_BODY_FIX)
        if not first_frame and not last_frame:
            first_frame = _DEFAULT_FIRST_FRAME
            last_frame = _DEFAULT_LAST_FRAME

    block["size"] = list(size)
    block["mode"] = mode
    params = {
        "video": block,
        "prompt": prompt,
        "seed": seed,
        "mode": mode,
        "duration_sec": duration,
        "fps": fps,
        "size": list(size),
        "refs": refs,
        "first_frame": first_frame,
        "last_frame": last_frame,
        "ep": int(body.get("ep") or 1),
        "seg": int(body.get("seg") or 1),
        "engine": engine,
        "recipe_id": recipe_id,
        "refmods": [],
        "refmod_on": False,
    }
    try:
        graph, meta, info = stages._build_video_graph(params, _NoUploadClient())  # type: ignore[arg-type]
    except ManjuError:
        raise
    except Exception as exc:  # noqa: BLE001 - surface a structured 422
        raise ValidationError(
            "按 recipe 生成视频 graph 失败：%s" % exc,
            errors=[{"code": "E_GENERATE_FAILED", "message": str(exc)}],
        ) from exc
    return {
        "graph": graph,
        "meta": meta if isinstance(meta, dict) else {},
        "info": info if isinstance(info, dict) else {},
        "engine": engine,
        "prompt": prompt,
        "prompt_defaulted": prompt_defaulted,
        "seed": seed,
        "size": list(size),
        "duration_sec": duration,
        "fps": fps,
        "video_mode": mode,
        "refs": refs,
        "first_frame": first_frame,
        "last_frame": last_frame,
    }


def _generate_from_recipe(settings: Any, body: dict, *, comfy_url: str | None) -> dict:
    rid = str(body.get("recipe_id") or "").strip()
    if not rid:
        _fail("recipe_id 不能为空", fix=_BODY_FIX)
    try:
        reg = load_registry(settings)
    except RegistryError as exc:
        _fail("无法读取 registry：%s" % exc, code="E_REGISTRY", fix="检查 MANJU_REGISTRY_DIR / registry 文件")
    recipe = reg.recipe(rid)
    if not recipe:
        _fail(
            "recipe 不存在：%s" % rid,
            code="E_RECIPE_NOT_FOUND",
            fix="GET /api/recipes?kind=image|video 查看可用 recipe id",
        )
    kind = str(recipe.get("kind") or "").strip().lower()
    if kind not in ("image", "video"):
        _fail(
            "recipe %s kind=%s 暂不支持生成工作流（仅 image / video）" % (rid, kind or "?"),
            code="E_RECIPE_KIND_UNSUPPORTED",
            fix="换 R-IMG-* / R-VID-* recipe；keyframe/finish recipe 不能直接生成独立工作流。",
        )
    hint = _kind_hint(body.get("kind_hint"))
    if hint not in ("auto", kind):
        _fail("kind_hint=%s 与 recipe kind=%s 不一致" % (hint, kind), fix=_BODY_FIX)
    toolchain = str(
        recipe.get("toolchain")
        or (recipe.get(kind) or {}).get("toolchain")
        or "comfy"
    ).strip().lower()
    if toolchain != "comfy":
        _fail(
            "recipe %s toolchain=%s 暂不支持生成 ComfyUI 工作流（仅 comfy）" % (rid, toolchain),
            code="E_RECIPE_KIND_UNSUPPORTED",
            fix="换 comfy 工具链的 recipe；tela/ffmpeg recipe 不走工作流导入。",
        )

    built = _build_image(settings, body, recipe, rid) if kind == "image" else _build_video(settings, body, recipe, rid)
    raw_graph = built.pop("graph")
    meta = built.pop("meta")
    built.pop("info", None)
    new_graph, id_map = normalize_graph_ids(raw_graph)

    name = body.get("name")
    if name is not None and not isinstance(name, str):
        _fail("name 必须是字符串", fix=_BODY_FIX)
    name = (name or "").strip() or str(recipe.get("name") or rid)

    detail = wf.import_workflow(
        data_dir=settings.data_dir,
        raw_json=new_graph,
        name=name,
        kind_hint=kind,
        comfy_url=comfy_url,
    )
    analysis = detail.get("analysis") or {}
    bindings = detail.get("bindings") or []
    source: dict[str, Any] = {
        "mode": "recipe",
        "format": "comfyui_api",
        "recipe_id": rid,
        "recipe_name": recipe.get("name"),
        "kind": kind,
        "engine": built.pop("engine"),
        "prompt_defaulted": built.pop("prompt_defaulted", False),
        "id_map": id_map,
        "node_count": len(new_graph),
        "warnings": list(meta.get("warnings") or []),
        "builder": {
            "builder": meta.get("builder"),
            "base": meta.get("base"),
            "clip": meta.get("clip"),
            "vae": meta.get("vae"),
            "audio_vae": meta.get("audio_vae"),
            "steps": meta.get("steps"),
            "cfg": meta.get("cfg"),
            "sampler": meta.get("sampler"),
            "scheduler": meta.get("scheduler"),
            "accelerator_kind": meta.get("accelerator_kind"),
            "accelerator_mode": meta.get("accelerator_mode"),
            "requested_frames": meta.get("requested_frames"),
            "snapped_frames": meta.get("snapped_frames"),
            "duration_sec": meta.get("duration_sec"),
            "fps": meta.get("fps"),
            "loras": list(meta.get("loras") or []),
        },
        "recognition": {
            "kind": analysis.get("kind"),
            "prompt": any(b.get("key") == "prompt" for b in bindings if isinstance(b, dict)),
            "negative": any(b.get("key") == "negative_prompt" for b in bindings if isinstance(b, dict)),
            "models": bool(any((analysis.get("models") or {}).values())),
            "loras": [l.get("lora_name") for l in (analysis.get("loras") or []) if isinstance(l, dict)],
            "outputs": len(analysis.get("outputs") or []),
        },
    }
    # Remaining per-mode fields (prompt / seed / size / refs / …).
    source.update({k: v for k, v in built.items() if v is not None})
    return {"workflow": detail, "source": source}


# ===========================================================================
# Public entry point
# ===========================================================================
def generate_workflow(*, settings: Any, body: Any, comfy_url: str | None = None) -> dict:
    """Generate + persist a new workflow; returns ``{"workflow": detail, "source": {...}}``.

    Mode is chosen by the payload: ``json``/``graph`` => direct API graph;
    ``recipe_id`` => build from a registry recipe.  Providing both is rejected.
    """
    if not isinstance(body, dict):
        _fail("生成请求体必须是 JSON 对象", fix=_BODY_FIX)
    url = comfy_url if comfy_url is not None else getattr(settings, "comfy_url", None)
    has_graph = body.get("json") is not None or body.get("graph") is not None
    has_recipe = str(body.get("recipe_id") or "").strip() != ""
    if has_graph and has_recipe:
        _fail("json/graph 与 recipe_id 只能二选一，不要同时提供", fix=_BODY_FIX)
    if has_graph:
        return _generate_direct(settings, body, comfy_url=url)
    if has_recipe:
        return _generate_from_recipe(settings, body, comfy_url=url)
    _fail(
        "缺少生成参数：需要提供 json/graph（直接图）或 recipe_id（按 recipe 生成）",
        fix=_BODY_FIX,
    )


__all__ = ["generate_workflow", "normalize_graph_ids"]
