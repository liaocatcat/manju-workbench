"""H3 series-level Director builder.

Wiring::

    UNETLoader → [LoRA chain] → [corrector] → [RefMod ContinuumBridge] → MiniMaxH3Director
    MiniMaxH3DirectorGroupReferenceToVideo ×N  → MiniMaxH3DirectorGroupsCombine → r2v_groups
    MiniMaxH3DirectorGroupImageToVideo     ×N  → MiniMaxH3DirectorGroupsCombine → i2v_groups
    CreateVideo(images=Director[0], fps, audio=Director[1]) → SaveVideo

**Director has a built-in shift**: this builder never inserts
``MiniMaxH3SigmaShift``; ``shift`` is passed as ``Director.shift_video`` /
``Director.shift_audio``.  Corrector (corrector-compatible base only) is wired
before ``Director.model``; RefMod (production only) is wired as
``MiniMaxH3RefModsLoader → MiniMaxH3RefModContinuumBridge → Director.model``.

Segments are auto-classified:

* ``r2v`` — has ``refs`` (``ref_images.ref_image_i``; ``<Picture N>`` = slot N-1)
* ``i2v`` — has ``first_frame`` (no extra referenced refs)
* ``fl2v`` — has ``first_frame`` and/or ``last_frame`` (Picture 1=first, 2=last)
* ``t2v`` — no refs / frames

If a segment has frame anchors *and* extra refs that the prompt references
(``<Picture 2+>``), it is promoted to ``r2v`` (all refs incl. the frame); a
``fl2v`` with a last frame and extra referenced refs is an error (can't mix).
Unreferenced extra refs on a frame-anchored segment are dropped and recorded
in ``meta.segments[].dropped_refs``.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, DEFAULT_SHIFT, DIRECTOR_TASK_TYPES, FPS, H3_AUDIO_VAE, H3_CLIP,
    H3_FL2VA_BASE, H3_REF2VA_BASE, H3_VIDEO_VAE, PICTURE_RE,
    VIDEO_SAMPLERS, VIDEO_SCHEDULERS, VIDEO_STEPS,
    add_corrector_nodes, add_h3_loaders, add_node, add_save_video,
    assert_valid_graph, build_meta, check_accelerator_policy, check_lora_family,
    fail, is_pika_lora, link, min_steps_for_base, min_steps_from_loras,
    norm_loras, normalize_corrector, normalize_refmods, normalize_shift,
    require_prompt, require_seed, task_type_for,
    validate_cfg, validate_choice, validate_picture_refs, validate_refmod_curve,
    validate_refs, validate_steps,
    wire_refmod_bridge,
)
from .h3_single_video import (
    check_h3_clip, normalize_image_path, resolve_video_frames, resolve_video_size,
    validate_corrector_base,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3Director", "MiniMaxH3DirectorGroupReferenceToVideo",
    "MiniMaxH3DirectorGroupImageToVideo", "MiniMaxH3DirectorGroupsCombine",
    "LoadImage", "CreateVideo", "SaveVideo",
]
CORRECTOR_NODES = ["LoadH3Corrector", "ApplyH3Corrector"]
REFMOD_NODES = ["MiniMaxH3RefModsLoader", "MiniMaxH3RefModContinuumBridge"]

_KIND_ALIASES = {
    "r2v": "r2v", "ref2va": "r2v", "ref2v": "r2v", "reference": "r2v",
    "i2v": "i2v", "i2va": "i2v", "image": "i2v",
    "fl2v": "fl2v", "fl2va": "fl2v", "first_last": "fl2v",
    "t2v": "t2v", "t2va": "t2v", "text": "t2v",
}
_TASK_KEYS = ("r2v", "i2v", "fl2v", "t2v", "mixed")


def _dedup(paths: Iterable[str]) -> list[str]:
    out: list[str] = []
    for p in paths:
        if p and p not in out:
            out.append(p)
    return out


def _used_pictures(prompt: str) -> list[int]:
    return sorted({int(m) for m in PICTURE_RE.findall(prompt or "")})


def _classify_segment(seg: dict, i: int, *, ref_image_size: str) -> dict:
    """Classify one segment (r2v / i2v / fl2v / t2v) and validate its inputs."""
    if not isinstance(seg, dict):
        fail("segments[%d] 必须是 dict" % i)
    label = "segments[%d]" % i
    prompt = require_prompt(seg.get("prompt"), label="%s.prompt" % label)
    first = normalize_image_path(seg.get("first_frame") or seg.get("keyframe") or seg.get("keyframe1"),
                                 label="%s.first_frame" % label)
    last = normalize_image_path(seg.get("last_frame") or seg.get("keyframe2"),
                                label="%s.last_frame" % label)
    refs = validate_refs(seg.get("refs") or seg.get("ref_images") or [],
                         min_refs=0, max_refs=9, label="%s.refs" % label)
    explicit = seg.get("kind")
    explicit_kind = None
    if explicit:
        key = str(explicit).strip().lower()
        if key not in _KIND_ALIASES:
            fail("%s.kind=%r 未知（可用 r2v/i2v/fl2v/t2v）" % (label, explicit))
        explicit_kind = _KIND_ALIASES[key]

    frame_pics = (1 if first else 0) + (1 if last else 0)
    used = _used_pictures(prompt)
    warnings: list[str] = []
    dropped: list[str] = []

    def _promote_to_r2v() -> tuple[str, list[str], str, str]:
        all_refs = _dedup(([first] if first else []) + ([last] if last else []) + refs)
        return "r2v", all_refs, "", ""

    if explicit_kind:
        kind = explicit_kind
        if kind == "r2v":
            if first or last:
                fail("%s kind=r2v 不应带 first_frame/last_frame；把帧放进 refs，或用 i2v/fl2v" % label)
            if not refs:
                fail("%s kind=r2v 需要 refs（至少 1 张）" % label)
        elif kind == "i2v":
            if refs:
                fail("%s kind=i2v 不接 refs；带参考图请用 r2v，或去掉 refs" % label)
            if not first:
                fail("%s kind=i2v 需要 first_frame（i2v_groups 里没有 first_frame 的段不能用 i2v）" % label)
            if last:
                fail("%s kind=i2v 不接 last_frame；首尾帧请用 fl2v" % label)
        elif kind == "fl2v":
            if refs:
                fail("%s kind=fl2v 不接 refs；首尾帧 + 参考图请拆纯 fl2v 或纯 r2v" % label)
            if not (first or last):
                fail("%s kind=fl2v 需要 first_frame 和/或 last_frame" % label)
        elif kind == "t2v":
            if first or last or refs:
                fail("%s kind=t2v 不应带 refs/首尾帧；有图请用 r2v/i2v/fl2v" % label)
    else:
        if first and last:
            kind = "fl2v"
            if refs:
                # ImageToVideo group only takes first/last frame; extra refs are
                # dropped unless the prompt references them (then validation below fails)
                dropped = list(refs)
                refs = []
        elif first and not refs:
            kind = "i2v"
        elif last and not first and not refs:
            kind = "fl2v"
        elif refs and not first and not last:
            kind = "r2v"
        elif first and refs:
            if any(n > 1 for n in used):
                kind, refs, first, last = _promote_to_r2v()
            else:
                kind = "i2v"
                dropped = list(refs)
                refs = []
        elif last and refs:
            if any(n > 1 for n in used):
                fail("%s 是 fl2va（尾帧锚定）但同时带额外参考图并被 prompt 引用；"
                     "Director ImageToVideo group 收不了参考图，请拆成纯 fl2va 或纯 r2va" % label)
            kind = "fl2v"
            dropped = list(refs)
            refs = []
        else:
            kind = "t2v"

    # picture tags vs. actual reference slots
    if kind == "r2v":
        info = validate_picture_refs(prompt, len(refs))
        warnings.extend(info["warnings"])
        tags, mapping = info["tags"], info["mapping"]
        if not refs:
            fail("%s 最终判定为 r2v 但没有 refs" % label)
    elif kind == "i2v":
        info = validate_picture_refs(prompt, 1)
        warnings.extend(info["warnings"])
        tags, mapping = info["tags"], info["mapping"]
    elif kind == "fl2v":
        info = validate_picture_refs(prompt, frame_pics)
        warnings.extend(info["warnings"])
        tags, mapping = info["tags"], info["mapping"]
    else:  # t2v
        info = validate_picture_refs(prompt, 0)
        tags, mapping = info["tags"], info["mapping"]
    if dropped:
        warnings.append("%s 带额外参考图 %s 但 prompt 未引用 → 已丢弃（ImageToVideo group 只收首/尾帧）"
                        % (label, dropped))
    return {"prompt": prompt, "kind": kind, "refs": refs, "first_frame": first or None,
            "last_frame": last or None, "dropped_refs": dropped,
            "picture_tags": tags, "picture_mapping": mapping, "warnings": warnings,
            "ref_image_size": ref_image_size}


def build_h3_series_director(segments: Iterable[dict], *, seed: int | None = DEFAULT_SEED,
                             size: tuple[int, int] | None = (1152, 640),
                             fps: float = FPS, steps: int | None = None,
                             cfg: float = 1.0, sampler: str = "euler",
                             scheduler: str = "simple", shift: Any = DEFAULT_SHIFT,
                             base: str | None = None,
                             base_by_task: dict | None = None,
                             clip: str = H3_CLIP, clip_type: str = "minimax",
                             vae: str = H3_VIDEO_VAE, audio_vae: str = H3_AUDIO_VAE,
                             loras: Iterable[Any] | None = None,
                             accelerator_kind: str | None = None,
                             quality_profile: str = "production",
                             corrector: Any = None, allow_any_base: bool = False,
                             refmods: Any = None, refmod_retention: float = 1.0,
                             refmod_curve_direction: str = "constant",
                             refmod_curve_shape: str = "linear",
                             refmod_curve_value: float = 1.0,
                             refmod_scramble_seed: int = -1,
                             refmod_enable: bool = True,
                             refmod_max_total_tokens: int = 0,
                             ref_image_size: str = "match",
                             ref_slot_style: str = "index0",
                             task_type: str | None = None,
                             global_prompt: str = "",
                             ref_max_size: int | None = None,
                             total_frames: int | None = None,
                             timeline_data: str = "",
                             clear_vram_between_segments: bool = True,
                             filename_prefix: str = "video/h3_series",
                             toolchain: str = "comfy",
                             engine: str = "h3_series_director",
                             allowed_steps: Iterable[int] | None = None,
                             allowed_samplers: Iterable[str] | None = None,
                             validate: bool = True) -> tuple[dict, dict]:
    """Build a series-level Director graph for one or more segments."""
    if isinstance(segments, dict):
        segments = segments.get("segments")
    seg_list = list(segments or [])
    if not seg_list:
        fail("h3_series_director 需要至少 1 个 segment")
    seed = require_seed(seed)
    if toolchain != "comfy":
        fail("Director series 只支持 toolchain=comfy；tela 不支持 RefMod/导演台")
    if quality_profile not in ("draft", "standard", "production", "hero"):
        fail("未知 quality_profile=%r" % (quality_profile,))
    if ref_slot_style not in ("index0", "first"):
        fail("ref_slot_style 只能是 index0 / first，收到 %r" % (ref_slot_style,))
    if ref_image_size not in ("match", "1024", "1280", "1536", "max"):
        fail("ref_image_size 只能是 match/1024/1280/1536/max，收到 %r" % (ref_image_size,))

    # ---- classify segments + frames
    plan: list[dict] = []
    seen_indices: set[int] = set()
    for i, seg in enumerate(seg_list, 1):
        info = _classify_segment(seg, i, ref_image_size=ref_image_size)
        idx_raw = seg.get("index", i)
        try:
            idx = int(idx_raw)
        except (TypeError, ValueError):
            fail("segments[%d].index 必须是整数：%r" % (i, idx_raw))
        if idx in seen_indices:
            fail("segments index 重复：%d" % idx)
        seen_indices.add(idx)
        fr = resolve_video_frames(seg.get("frames"), seg.get("duration_sec"), fps=fps,
                                  label="segments[%d].frames" % i, default_duration=None)
        plan.append({**info, "index": idx, **fr})

    kinds = [p["kind"] for p in plan]
    uniq = set(kinds)
    if uniq == {"r2v"}:
        task_key = "r2v"
    elif uniq == {"i2v"}:
        task_key = "i2v"
    elif uniq == {"fl2v"}:
        task_key = "fl2v"
    elif uniq == {"t2v"}:
        task_key = "t2v"
    else:
        task_key = "mixed"

    # ---- base selection
    default_base = H3_REF2VA_BASE if "r2v" in uniq else H3_FL2VA_BASE
    chosen = base
    if chosen is None and isinstance(base_by_task, dict):
        lookup = "r2v" if "r2v" in uniq else ("i2v" if "i2v" in uniq else ("fl2v" if "fl2v" in uniq else "t2v"))
        chosen = base_by_task.get(lookup) or base_by_task.get(task_key) or base_by_task.get("mixed")
    base = str(chosen or default_base)
    check_h3_clip(clip, clip_type, pika=False, engine=engine)

    # ---- LoRAs / policy (Pika not allowed in Director)
    lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "h3_video")
    if any(is_pika_lora(n) for n in [s["name"] for s in lora_specs]) or str(accelerator_kind or "").lower() == "pika":
        fail("Pika 只支持单段 ref2va（h3_pika / h3_single_video）；series Director 不挂 pika LoRA",
             fix="单段走 h3_pika；整集走 Director 标准路径（无 Pika）")
    if steps is None:
        steps = 20 if corrector is not None else max(8, min_steps_for_base(base), min_steps_from_loras(lora_specs))
    acc = check_accelerator_policy(base, lora_specs, accelerator_kind=accelerator_kind,
                                   steps=steps, pika_mode="lcm6", fl2va=None,
                                   label="h3_series")
    if acc["pika"]:
        fail("Pika 只支持单段 ref2va；series Director 不挂 pika LoRA")
    if allowed_steps is None:
        allowed_steps = VIDEO_STEPS
    steps = validate_steps(steps, allowed=allowed_steps, min_steps=acc["min_steps"],
                           label="h3_series.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3_series.cfg")
    allowed_s = list(allowed_samplers) if allowed_samplers is not None else list(VIDEO_SAMPLERS)
    sampler = validate_choice(sampler, allowed_s, label="h3_series.sampler")
    scheduler = validate_choice(scheduler, VIDEO_SCHEDULERS, label="h3_series.scheduler")
    sv, sa = normalize_shift(shift, default=DEFAULT_SHIFT)

    # ---- size
    size_info = resolve_video_size(size, quality_profile=quality_profile, pika=False,
                                   label="h3_series.size")
    w, h = size_info["size"]
    warnings = list(size_info["warnings"])
    for p in plan:
        warnings.extend(p["warnings"])

    # ---- corrector (corrector-compatible base only)
    corr_spec = None
    if corrector is not None:
        validate_corrector_base(base, allow_any_base=allow_any_base, engine=engine)
        corr_spec = normalize_corrector(corrector)
        warnings.append("corrector 仅 candidate/pilot（需匹配底模；Director 路径不接 SigmaShift）")

    # ---- RefMod (production only, non-accelerated base, ≤8 slots)
    refmod_items = normalize_refmods(refmods)
    curve: dict | None = None
    if refmod_items:
        if quality_profile != "production":
            fail("C06：RefMod 只允许 quality_profile=production（当前 %s）；draft 禁用 RefMod" % quality_profile)
        if corr_spec is not None:
            fail("corrector 与 RefMod（非加速 base、去双加速）互斥；二者只能二选一")
        if acc["base_accel_kind"] != "none":
            fail("RefMod 去双加速：底模必须非加速（ref2va_pruned / fl2va_pruned 等），收到 %s（%s）"
                 % (base, acc["base_accel_kind"]),
                 fix="换非加速底模；turbo/fast/merge/8step 不配 RefMod")
        if acc["lora_accel_kind"] not in ("none",):
            fail("RefMod 无 turbo/8step LoRA（去双加速）；收到加速 LoRA：%s"
                 % [s["name"] for s in lora_specs])
        curve = validate_refmod_curve(retention=refmod_retention,
                                      curve_direction=refmod_curve_direction,
                                      curve_shape=refmod_curve_shape,
                                      curve_value=refmod_curve_value,
                                      scramble_seed=refmod_scramble_seed)
        warnings.append("RefMod 仅 production（≥0.7MP、steps≥声明、≤8 槽）；需先建角色卡（characters/<name>）")
        if corr_spec is not None:
            warnings.append("corrector + RefMod 同挂属高显存 pilot；先 1 段验证")

    # ---- frames / total
    sum_requested = sum(p["requested_frames"] for p in plan)
    sum_snapped = sum(p["snapped_frames"] for p in plan)
    sum_duration = round(sum(p["duration_sec"] for p in plan), 3)
    if total_frames is not None:
        try:
            tf = int(total_frames)
        except (TypeError, ValueError):
            fail("total_frames 必须是整数：%r" % (total_frames,))
        if tf != sum_requested:
            fail("total_frames=%d 与各段请求帧数之和 %d 不一致（ComfyUI 请求 ceil(dur*fps)，模型内部吸附 17k+5）"
                 % (tf, sum_requested))
        sum_requested = tf
    total_frames_value = sum_requested
    if ref_max_size is None:
        ref_max_size = max(w, h)
    try:
        ref_max_size = int(ref_max_size)
    except (TypeError, ValueError):
        fail("ref_max_size 必须是整数：%r" % (ref_max_size,))
    if ref_max_size < 32:
        fail("ref_max_size 必须 ≥32：%d" % ref_max_size)

    # ---- task_type
    computed_task = task_type_for(kinds)
    if task_type is not None:
        if task_type not in DIRECTOR_TASK_TYPES.values():
            fail("task_type=%r 不是 MiniMaxH3Director 的合法枚举串" % (task_type,),
                 fix="用 DIRECTOR_TASK_TYPES 里的原串（r2v/i2v/fl2v/t2v/mixed）")
        if task_type != computed_task:
            fail("task_type 与 segments 不一致：计算=%s，显式=%s" % (computed_task, task_type))
        computed_task = task_type

    # ---- graph
    graph: dict = {}
    model_ref, lora_ids = add_h3_loaders(graph, base=base, clip=clip, vae=vae,
                                         audio_vae=audio_vae, clip_type=clip_type,
                                         loras=lora_specs)
    if corr_spec is not None:
        model_ref, corr_spec = add_corrector_nodes(graph, model_ref, corr_spec)
    refmod_loader_id = None
    if refmod_items:
        model_ref, refmod_loader_id = wire_refmod_bridge(
            graph, model_ref, refmod_items,
            retention=curve["retention"], curve_direction=curve["curve_direction"],
            curve_shape=curve["curve_shape"], curve_value=curve["curve_value"],
            scramble_seed=curve["scramble_seed"], enable=refmod_enable,
            max_total_tokens=refmod_max_total_tokens)

    # image nodes (dedup by path)
    img_nodes: dict[str, str] = {}

    def _img(path: str) -> str:
        if path not in img_nodes:
            nid = "img_%d" % (len(img_nodes) + 1)
            add_node(graph, nid, "LoadImage", image=path)
            img_nodes[path] = nid
        return img_nodes[path]

    i2v_group_ids: list[str] = []
    r2v_group_ids: list[str] = []
    group_of_seg: dict[int, str] = {}
    seg_meta: list[dict] = []
    cursor = 0
    for pos, p in enumerate(plan, 1):
        gid = "grp_%d" % pos
        group_of_seg[p["index"]] = gid
        if p["kind"] in ("i2v", "fl2v", "t2v"):
            g_inputs: dict[str, Any] = {"prompt": p["prompt"], "duration_sec": float(p["duration_sec"])}
            if p["first_frame"]:
                g_inputs["first_frame"] = link(_img(p["first_frame"]))
            if p["last_frame"]:
                g_inputs["last_frame"] = link(_img(p["last_frame"]))
            add_node(graph, gid, "MiniMaxH3DirectorGroupImageToVideo", **g_inputs)
            i2v_group_ids.append(gid)
        else:
            g_inputs = {"prompt": p["prompt"], "duration_sec": float(p["duration_sec"]),
                        "ref_image_size": ref_image_size}
            for i, path in enumerate(p["refs"]):
                slot = ("ref_image" if i == 0 else "ref_image_%d" % i) if ref_slot_style == "first" \
                    else "ref_image_%d" % i
                g_inputs["ref_images.%s" % slot] = link(_img(path))
            add_node(graph, gid, "MiniMaxH3DirectorGroupReferenceToVideo", **g_inputs)
            r2v_group_ids.append(gid)
        snapped = p["snapped_frames"]
        seg_meta.append({
            "index": p["index"], "kind": p["kind"], "group_node": gid,
            "duration_sec": p["duration_sec"], "frames": p["requested_frames"],
            "requested_frames": p["requested_frames"], "snapped_frames": snapped,
            "start_frame": cursor, "start_seconds": round(cursor / float(fps), 3),
            "keyframe": p["first_frame"], "last_frame": p["last_frame"],
            "refs": p["refs"], "dropped_refs": p["dropped_refs"],
            "picture_tags": p["picture_tags"], "prompt_chars": len(p["prompt"]),
        })
        cursor += snapped

    director_inputs: dict[str, Any] = {
        "model": model_ref,
        "video_vae": link("vae_video"),
        "audio_vae": link("vae_audio"),
        "clip": link("clip"),
        "task_type": computed_task,
        "global_prompt": str(global_prompt or ""),
        "bd_grp_sample": "采样设置",
        "cfg": float(cfg),
        "seed": int(seed),
        "frame_rate": float(fps),
        "width": int(w),
        "height": int(h),
        "ref_max_size": int(ref_max_size),
        "total_frames": int(total_frames_value),
        "timeline_data": str(timeline_data or ""),
        "steps": int(steps),
        "sampler": sampler,
        "scheduler": scheduler,
        "shift_video": sv,
        "shift_audio": sa,
        "clear_vram_between_segments": bool(clear_vram_between_segments),
    }
    if i2v_group_ids:
        add_node(graph, "comb_i2v", "MiniMaxH3DirectorGroupsCombine",
                 **{"groups.group_%d" % i: link(gid) for i, gid in enumerate(i2v_group_ids)})
        director_inputs["i2v_groups"] = link("comb_i2v")
    if r2v_group_ids:
        add_node(graph, "comb_r2v", "MiniMaxH3DirectorGroupsCombine",
                 **{"groups.group_%d" % i: link(gid) for i, gid in enumerate(r2v_group_ids)})
        director_inputs["r2v_groups"] = link("comb_r2v")
    add_node(graph, "director", "MiniMaxH3Director", **director_inputs)
    add_node(graph, "create_video", "CreateVideo", images=link("director", 0),
             fps=float(fps), audio=link("director", 1))
    add_save_video(graph, "create_video", filename_prefix, save_id="save_video")
    if validate:
        assert_valid_graph(graph)

    status = "candidate" if (corr_spec is not None or refmod_items) else "active"
    meta = build_meta(
        builder="h3_series_director", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
        loras=lora_specs, steps=steps, cfg=cfg, sampler=sampler,
        scheduler=scheduler, shift=[sv, sa], size=[w, h],
        frames=sum_requested, requested_frames=sum_requested,
        snapped_frames=sum_snapped, duration_sec=sum_duration, fps=float(fps),
        seed=seed, accelerator_kind=acc["accelerator_kind"],
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, lora_ids=lora_ids, mode="series",
        task_type=computed_task, task_key=task_key,
        total_frames=sum_requested, total_seconds=round(sum_requested / float(fps), 3),
        i2v_groups=i2v_group_ids, r2v_groups=r2v_group_ids,
        group_of_seg=group_of_seg, segments=seg_meta,
        frames_total_snapped=sum_snapped,
        corrector=corr_spec, refmods=refmod_items,
        refmod_loader=refmod_loader_id,
        refmod_curve=curve, ref_image_size=ref_image_size,
        ref_slot_style=ref_slot_style, ref_max_size=int(ref_max_size),
        global_prompt=str(global_prompt or ""),
        director_shift_internal=True, sigma_shift_node=False,
        base_accel_kind=acc["base_accel_kind"], min_steps=acc["min_steps"],
        status=status, filename_prefix=filename_prefix,
    )
    return graph, meta


__all__ = ["build_h3_series_director", "REQUIRED_NODES", "CORRECTOR_NODES", "REFMOD_NODES"]
