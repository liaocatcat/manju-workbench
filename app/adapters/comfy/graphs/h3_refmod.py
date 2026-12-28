"""H3 RefMod builder (character cards / reference-to-video).

Single segment::

    UNETLoader → [LoRA chain] → MiniMaxH3SigmaShift(shift)
        → KSampler(model=shift)
    LoadImage×N → MiniMaxH3ReferenceToVideo / MiniMaxH3ImageToVideo
        → positive[0] / latent[1]
    MiniMaxH3RefModsLoader → MiniMaxH3RefModApply(conditioning=positive,
        mods=loader, retention, curve…) → KSampler.positive
    empty CLIPTextEncode → KSampler.negative
    VAEDecode + VAEDecodeAudio → CreateVideo → SaveVideo

Series::

    MiniMaxH3RefModsLoader → MiniMaxH3RefModContinuumBridge → Director.model
    (delegates to ``h3_series_director``; no SigmaShift — Director has built-in shift)

Hard rules (C06):
* only ``quality_profile=production`` (draft forbidden);
* ≥0.7MP;
* steps ≥ declared LoRA/base steps;
* ≤8 RefMod slots;
* **no double acceleration** — non-accelerated base (``ref2va_pruned`` /
  ``fl2va_pruned``); no turbo/8step LoRA; Pika LoRA only in the euler ≥8
  single-segment path (C01 still enforced);
* explicit ``shift`` (12/3 default);
* tela does not support RefMod (rejected here; also validated upstream).
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, DEFAULT_SHIFT, FPS, H3_AUDIO_VAE, H3_CLIP, H3_FL2VA_BASE,
    H3_REF2VA_BASE, H3_VIDEO_VAE, REFMOD_MAX_SLOTS, VIDEO_SCHEDULERS, VIDEO_STEPS,
    add_h3_guides, add_h3_image_to_video, add_h3_loaders, add_h3_reference_video,
    add_h3_shift, add_load_images, add_node, add_refmod_loader, add_video_output,
    assert_valid_graph, build_meta, check_accelerator_policy, check_lora_family,
    ensure_pika_lora, fail, infer_base_accel_kind, is_pika_lora, link, lora_names,
    min_steps_from_loras, norm_loras, normalize_refmods,
    normalize_shift, require_prompt, require_seed, validate_cfg, validate_choice,
    validate_refmod_curve, validate_steps,
)
from .h3_series_director import build_h3_series_director
from .h3_single_video import (
    _validate_refs_for_mode, check_h3_clip, resolve_video_frames, resolve_video_size,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3SigmaShift", "MiniMaxH3ReferenceToVideo", "MiniMaxH3RefModsLoader",
    "MiniMaxH3RefModApply", "CLIPTextEncode", "KSampler", "VAEDecode",
    "VAEDecodeAudio", "CreateVideo", "SaveVideo",
]
SERIES_NODES = ["MiniMaxH3RefModsLoader", "MiniMaxH3RefModContinuumBridge", "MiniMaxH3Director"]


def _validate_refmod_inputs(refmods: Any, *, quality_profile: str, toolchain: str,
                            copies: int = 1) -> list[dict]:
    if toolchain != "comfy":
        fail("tela 不支持 RefMod（C06/C07）；请走 ComfyUI 路线或关闭 RefMod")
    if quality_profile != "production":
        fail("C06：RefMod 只允许 quality_profile=production（当前 %s）；draft 禁用 RefMod" % quality_profile,
             fix="改 quality_profile=production；draft 档只做构图/身份不验收")
    items = normalize_refmods(refmods)
    if not items:
        fail("RefMod 至少需要 1 个 refmod（如 characters/<name>；需先建卡）",
             fix="传 refmods=['characters/<name>'] 或先按一致性说明建卡")
    if len(items) > REFMOD_MAX_SLOTS:
        fail("RefMod 最多 %d 个槽位，当前 %d 个" % (REFMOD_MAX_SLOTS, len(items)))
    if int(copies) != 1:
        if int(copies) < 1 or int(copies) > 10:
            fail("RefMod copies 必须在 1–10，收到 %r" % (copies,))
        for it in items:
            it["copies"] = int(copies)
    return items


def _validate_refmod_accel(base: str, loras: Iterable[Any], *, engine: str = "h3_refmod") -> None:
    """RefMod 去双加速: non-accelerated base; no turbo/8step LoRA (pika is handled by C01)."""
    base_kind = infer_base_accel_kind(base)
    if base_kind != "none":
        fail("RefMod 去双加速：底模必须非加速（ref2va_pruned / fl2va_pruned 等），收到 %s（%s）"
             % (base, base_kind),
             fix="换非加速底模；turbo/fast/merge/8step 不配 RefMod")
    bad = []
    for name in lora_names(loras):
        low = name.lower()
        if "pika" in low:
            continue
        if any(t in low for t in ("turbo", "8step", "8-step", "8turbo", "4step", "4-step", "pdd_acc")):
            bad.append(name)
    if bad:
        fail("RefMod 无 turbo/8step LoRA（去双加速）；收到加速 LoRA：%s" % bad,
             fix="只保留 pika（若用）或非加速 base；不要同时挂 turbo/8step LoRA")


def build_h3_refmod_single(prompt: str, *, mode: str = "ref2va", refs: Any = None,
                           first_frame: Any = None, last_frame: Any = None,
                           refmods: Any = None, retention: float = 1.0,
                           curve_direction: str = "constant",
                           curve_shape: str = "linear", curve_value: float = 1.0,
                           scramble_seed: int = -1, copies: int = 1,
                           max_total_tokens: int = 0,
                           size: tuple[int, int] | None = None,
                           frames: int | None = None, duration_sec: float | None = None,
                           fps: float = FPS, seed: int | None = DEFAULT_SEED,
                           base: str | None = None, clip: str = H3_CLIP,
                           clip_type: str = "minimax", vae: str = H3_VIDEO_VAE,
                           audio_vae: str = H3_AUDIO_VAE,
                           loras: Iterable[Any] | None = None,
                           steps: int | None = None, cfg: float = 1.0,
                           sampler: str = "euler", scheduler: str = "simple",
                           shift: Any = DEFAULT_SHIFT,
                           accelerator_kind: str | None = None,
                           quality_profile: str = "production",
                           ref_image_size: str = "match",
                           filename_prefix: str = "video/h3_refmod",
                           use_add_guide: bool = False,
                           allowed_steps: Iterable[int] | None = VIDEO_STEPS,
                           engine: str = "h3_refmod", toolchain: str = "comfy",
                           validate: bool = True) -> tuple[dict, dict]:
    """Build single-segment RefMod graph (``RefModsLoader→RefModApply→KSampler``)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    mode_key = str(mode or "ref2va").strip().lower()
    if mode_key in ("ref2va", "r2v"):
        mode_key = "ref2va"
    elif mode_key in ("i2va", "i2v"):
        mode_key = "i2va"
    elif mode_key in ("fl2va", "fl2v", "l2va"):
        mode_key = "fl2va"
    else:
        fail("h3_refmod mode 只支持 ref2va / i2va / fl2va，收到 %r" % (mode,))
    fl2va_mode = mode_key in ("i2va", "fl2va")
    if base is None:
        base = H3_FL2VA_BASE if fl2va_mode else H3_REF2VA_BASE
    base = str(base)
    if toolchain != "comfy":
        fail("tela 不支持 RefMod（C06/C07）；请走 ComfyUI 路线或关闭 RefMod")

    refmod_items = _validate_refmod_inputs(refmods, quality_profile=quality_profile,
                                           toolchain=toolchain, copies=copies)
    curve = validate_refmod_curve(retention=retention, curve_direction=curve_direction,
                                  curve_shape=curve_shape, curve_value=curve_value,
                                  scramble_seed=scramble_seed)
    if int(max_total_tokens) < 0:
        fail("max_total_tokens 不能为负：%r" % (max_total_tokens,))
    _validate_refmod_accel(base, loras, engine=engine)

    raw_names = lora_names(loras) if loras is not None else []
    pika_requested = (str(accelerator_kind or "").lower() == "pika"
                      or bool([n for n in raw_names if is_pika_lora(n)]))
    if pika_requested:
        lora_specs = ensure_pika_lora(loras, fl2va=fl2va_mode)
    else:
        lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "h3_video")
    check_h3_clip(clip, clip_type, pika=pika_requested, engine=engine)

    if steps is None:
        steps = max(8, min_steps_from_loras(lora_specs))
    acc = check_accelerator_policy(base, lora_specs, accelerator_kind=accelerator_kind,
                                   steps=steps, pika_mode="euler",
                                   fl2va=fl2va_mode if pika_requested else None,
                                   label="h3_refmod")
    if pika_requested and not acc["pika"]:
        fail("内部错误：Pika 路径未通过 C01 校验")
    if not pika_requested and acc["lora_accel_kind"] not in ("none",):
        fail("RefMod 无 turbo/8step LoRA（去双加速）")
    steps = validate_steps(steps, allowed=allowed_steps, min_steps=acc["min_steps"],
                           label="h3_refmod.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3_refmod.cfg")
    sampler = validate_choice(sampler, ("euler", "res_multistep"), label="h3_refmod.sampler")
    scheduler = validate_choice(scheduler, VIDEO_SCHEDULERS, label="h3_refmod.scheduler")
    sv, sa = normalize_shift(shift, default=DEFAULT_SHIFT)

    size_info = resolve_video_size(size, quality_profile=quality_profile,
                                   pika=pika_requested, label="h3_refmod.size")
    w, h = size_info["size"]
    frame_info = resolve_video_frames(frames, duration_sec, fps=fps, label="h3_refmod.frames")
    requested_frames = frame_info["requested_frames"]
    snapped_frames = frame_info["snapped_frames"]
    ref_info = _validate_refs_for_mode(mode_key, refs, first_frame, last_frame, prompt)
    warnings = list(size_info["warnings"]) + list(ref_info["warnings"])
    warnings.append("RefMod 为 reference 路径：需先建角色卡（characters/<name>）；先 1 段 pilot")
    if pika_requested:
        warnings.append("RefMod + Pika LoRA（euler ≥8 步单段）；默认 8/euler；C01 已校验无加速 base/LoRA")
    if use_add_guide and mode_key == "ref2va":
        fail("ref2va 不使用 MiniMaxH3AddGuide；i2va/fl2va 才可显式启用 use_add_guide")

    graph: dict = {}
    model_ref, lora_ids = add_h3_loaders(graph, base=base, clip=clip, vae=vae,
                                         audio_vae=audio_vae, clip_type=clip_type,
                                         loras=lora_specs)
    model_ref = add_h3_shift(graph, model_ref, (sv, sa))

    if mode_key == "ref2va":
        ref_ids = add_load_images(graph, ref_info["refs"], prefix="ref")
        cond = add_h3_reference_video(graph, prompt=prompt, width=w, height=h,
                                      length=requested_frames, ref_ids=ref_ids,
                                      ref_image_size=ref_image_size)
        pos_ref, latent_ref = cond["positive"], cond["latent"]
        cond_node = cond["node"]
    else:
        img_paths = ([ref_info["first_frame"]] if ref_info["first_frame"] else []) \
            + ([ref_info["last_frame"]] if ref_info["last_frame"] else [])
        ids = add_load_images(graph, img_paths, prefix="frame")
        idx = 0
        first_id = last_id = None
        if ref_info["first_frame"]:
            first_id = ids[idx]
            idx += 1
        if ref_info["last_frame"]:
            last_id = ids[idx]
        cond = add_h3_image_to_video(graph, prompt=prompt, width=w, height=h,
                                     length=requested_frames, first_id=first_id,
                                     last_id=last_id)
        pos_ref, latent_ref = cond["positive"], cond["latent"]
        if use_add_guide:
            pos_ref = add_h3_guides(graph, positive_ref=pos_ref, latent_ref=latent_ref,
                                    first_id=first_id, last_id=last_id)
        cond_node = cond["node"]

    loader_id = add_refmod_loader(graph, refmod_items, nid="refmod_loader",
                                  max_total_tokens=int(max_total_tokens))
    add_node(graph, "refmod_apply", "MiniMaxH3RefModApply",
             conditioning=pos_ref, mods=link(loader_id), override=False,
             retention=curve["retention"], curve_direction=curve["curve_direction"],
             scramble_seed=curve["scramble_seed"], curve_shape=curve["curve_shape"],
             curve_value=curve["curve_value"])
    add_node(graph, "negative_empty", "CLIPTextEncode", clip=link("clip"), text="")
    add_node(graph, "sampler", "KSampler",
             model=model_ref, positive=link("refmod_apply", 0),
             negative=link("negative_empty"), latent_image=latent_ref,
             seed=seed, steps=steps, cfg=cfg, sampler_name=sampler,
             scheduler=scheduler, denoise=1.0)
    out_ids = add_video_output(graph, latent_ref=link("sampler"),
                               video_vae_ref=link("vae_video"),
                               audio_vae_ref=link("vae_audio"), fps=fps,
                               filename_prefix=filename_prefix)
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="h3_refmod", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
        loras=lora_specs, steps=steps, cfg=cfg, sampler=sampler,
        scheduler=scheduler, shift=[sv, sa], size=[w, h],
        frames=requested_frames, requested_frames=requested_frames,
        snapped_frames=snapped_frames, duration_sec=frame_info["duration_sec"],
        fps=frame_info["fps"], seed=seed, accelerator_kind=acc["accelerator_kind"],
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, lora_ids=lora_ids, mode=mode_key,
        refs=ref_info["refs"], ref_count=len(ref_info["refs"]),
        first_frame=ref_info["first_frame"], last_frame=ref_info["last_frame"],
        picture_tags=ref_info["picture_tags"], picture_mapping=ref_info["picture_mapping"],
        ref_image_size=ref_image_size if mode_key == "ref2va" else None,
        conditioning_source=cond_node, conditioning_output=pos_ref,
        latent_source=latent_ref,
        refmods=refmod_items, refmod_loader=loader_id, refmod_apply="refmod_apply",
        refmod_curve=curve, refmod_max_total_tokens=int(max_total_tokens),
        negative_source="CLIPTextEncode[0] (empty)",
        sampler_path="ksamspler", base_accel_kind=acc["base_accel_kind"],
        min_steps=acc["min_steps"], status="reference", output_ids=out_ids,
    )
    return graph, meta


def build_h3_refmod_series(segments: Iterable[dict], *, refmods: Any = None,
                           retention: float = 1.0, curve_direction: str = "constant",
                           curve_shape: str = "linear", curve_value: float = 1.0,
                           scramble_seed: int = -1, copies: int = 1,
                           max_total_tokens: int = 0,
                           quality_profile: str = "production",
                           toolchain: str = "comfy", **kwargs: Any) -> tuple[dict, dict]:
    """Series RefMod: ``RefModsLoader → ContinuumBridge → Director.model``."""
    items = _validate_refmod_inputs(refmods, quality_profile=quality_profile,
                                    toolchain=toolchain, copies=copies)
    curve = validate_refmod_curve(retention=retention, curve_direction=curve_direction,
                                  curve_shape=curve_shape, curve_value=curve_value,
                                  scramble_seed=scramble_seed)
    graph, meta = build_h3_series_director(
        segments, refmods=items, refmod_retention=curve["retention"],
        refmod_curve_direction=curve["curve_direction"],
        refmod_curve_shape=curve["curve_shape"],
        refmod_curve_value=curve["curve_value"],
        refmod_scramble_seed=curve["scramble_seed"],
        refmod_max_total_tokens=int(max_total_tokens),
        quality_profile=quality_profile, toolchain=toolchain, **kwargs)
    meta["builder"] = "h3_refmod_series"
    meta["engine"] = meta.get("engine") or "h3_refmod_series"
    meta["refmod_series"] = True
    meta["refmod_loader"] = meta.get("refmod_loader") or "refmod_loader"
    meta["refmod_bridge"] = "refmod_bridge"
    meta.setdefault("warnings", []).append(
        "series RefMod：RefModsLoader→ContinuumBridge→Director.model；无 SigmaShift；仅 production；需建卡")
    return graph, meta


def build_h3_refmod(prompt_or_segments: Any, *, series: bool = False, **kwargs: Any) -> tuple[dict, dict]:
    """Dispatch: list of segments (or ``series=True``) → series; otherwise single."""
    if series or isinstance(prompt_or_segments, (list, tuple)):
        if isinstance(prompt_or_segments, (list, tuple)):
            return build_h3_refmod_series(prompt_or_segments, **kwargs)
        fail("series=True 需要传入 segments 列表")
    return build_h3_refmod_single(prompt_or_segments, **kwargs)


__all__ = ["build_h3_refmod_single", "build_h3_refmod_series", "build_h3_refmod",
           "REQUIRED_NODES", "SERIES_NODES"]
