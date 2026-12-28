"""Optional H3 corrector builder (candidate/pilot).

Verified wiring::

    UNETLoader(base) → [LoRA chain] → MiniMaxH3SigmaShift(12/3)
        → LoadH3Corrector(<corrector file>)
        → ApplyH3Corrector(model, corrector, 1.0, 0.5, 0.001, 0, -1)
        → CFGGuider(cfg=1.0) + BasicScheduler(model=corrector) +
          KSamplerSelect(euler) + RandomNoise + SamplerCustomAdvanced
        → VAEDecode + VAEDecodeAudio → CreateVideo → SaveVideo

Only **candidate/pilot**: pass the corrector weights and matching base
explicitly (the public starter registry ships no corrector recipe).  A single
t2v graph is the verified template; ``mode`` also supports ref2va / i2va /
fl2va for pilot segments that use keyframes or references.

Director path: ``h3_series_director`` wires the same
``LoadH3Corrector → ApplyH3Corrector → Director.model`` (no SigmaShift — the
Director applies its built-in shift itself).
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, DEFAULT_SHIFT, FPS, H3_AUDIO_VAE, H3_CLIP, H3_CORRECTOR_FILE,
    H3_MERGE_BASE, H3_VIDEO_VAE, VIDEO_SCHEDULERS, VIDEO_STEPS,
    add_corrector_nodes, add_h3_guides, add_h3_image_to_video, add_h3_loaders,
    add_h3_reference_video, add_h3_shift, add_load_images, add_node,
    add_video_output, assert_valid_graph, build_meta, check_accelerator_policy,
    check_lora_family, fail, link, norm_loras, normalize_corrector,
    normalize_shift, require_prompt, require_seed,
    validate_cfg, validate_choice, validate_picture_refs, validate_refs,
    validate_steps,
)
from .h3_single_video import (
    check_h3_clip, normalize_image_path, normalize_video_mode,
    resolve_video_frames, resolve_video_size, validate_corrector_base,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3SigmaShift", "LoadH3Corrector", "ApplyH3Corrector", "CFGGuider",
    "BasicScheduler", "KSamplerSelect", "RandomNoise", "SamplerCustomAdvanced",
    "CLIPTextEncode", "EmptyMiniMaxH3LatentAV", "VAEDecode", "VAEDecodeAudio",
    "CreateVideo", "SaveVideo",
]


def build_h3_corrector_single(prompt: str, *, mode: str = "t2v",
                              refs: Any = None, first_frame: Any = None,
                              last_frame: Any = None,
                              corrector: Any = H3_CORRECTOR_FILE,
                              base: str = H3_MERGE_BASE, clip: str = H3_CLIP,
                              clip_type: str = "minimax", vae: str = H3_VIDEO_VAE,
                              audio_vae: str = H3_AUDIO_VAE,
                              loras: Iterable[Any] | None = None,
                              steps: int = 20, cfg: float = 1.0,
                              sampler: str = "euler", scheduler: str = "simple",
                              shift: Any = DEFAULT_SHIFT,
                              size: tuple[int, int] | None = (1152, 640),
                              frames: int | None = None, duration_sec: float | None = None,
                              fps: float = FPS, seed: int | None = DEFAULT_SEED,
                              accelerator_kind: str | None = None,
                              quality_profile: str = "production",
                              allow_any_base: bool = False,
                              ref_image_size: str = "match",
                              filename_prefix: str = "video/h3_corrector",
                              use_add_guide: bool = False,
                              allowed_steps: Iterable[int] | None = VIDEO_STEPS,
                              engine: str = "h3_corrector", toolchain: str = "comfy",
                              validate: bool = True) -> tuple[dict, dict]:
    """Build the candidate corrector single-segment video graph."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    if not corrector:
        fail("h3_corrector 需要 corrector 配置（corrector 权重文件）；不挂 corrector 请用 h3_single_video")
    corr_spec = normalize_corrector(corrector)
    if toolchain != "comfy":
        fail("corrector 仅 ComfyUI 路径（tela 不支持）")
    if quality_profile == "draft":
        fail("corrector 仅 candidate/pilot，要求 production 档（先 1 段；draft 不跑 corrector）")
    mode = normalize_video_mode(mode) if str(mode).lower() != "t2v" else "t2v"
    if mode not in ("t2v", "ref2va", "i2va", "fl2va"):
        fail("h3_corrector mode 只支持 t2v / ref2va / i2va / fl2va，收到 %r" % (mode,))
    validate_corrector_base(base, allow_any_base=allow_any_base, engine=engine)
    check_h3_clip(clip, clip_type, pika=False, engine=engine)

    lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "h3_video")
    size_info = resolve_video_size(size, quality_profile=quality_profile, pika=False,
                                   label="h3_corrector.size")
    w, h = size_info["size"]
    frame_info = resolve_video_frames(frames, duration_sec, fps=fps, label="h3_corrector.frames")
    requested_frames = frame_info["requested_frames"]
    snapped_frames = frame_info["snapped_frames"]
    sv, sa = normalize_shift(shift, default=DEFAULT_SHIFT)

    acc = check_accelerator_policy(base, lora_specs, accelerator_kind=accelerator_kind,
                                   steps=steps, pika_mode="lcm6", fl2va=None,
                                   label="h3_corrector")
    if acc["pika"]:
        fail("Pika 与 corrector 不同挂（corrector 仅用于匹配的 candidate 底模）")
    steps = validate_steps(steps, allowed=allowed_steps, min_steps=acc["min_steps"],
                           label="h3_corrector.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3_corrector.cfg")
    sampler = validate_choice(sampler, ("euler", "res_multistep"), label="h3_corrector.sampler")
    scheduler = validate_choice(scheduler, VIDEO_SCHEDULERS, label="h3_corrector.scheduler")

    warnings = list(size_info["warnings"])
    warnings.append("corrector 仅 candidate/pilot：需显式提供 corrector 权重与匹配底模；先 1 段验证")
    if use_add_guide and mode in ("i2va", "fl2va"):
        pass
    elif use_add_guide:
        fail("use_add_guide 只用于 i2va/fl2va")

    # ---- per-mode conditioning inputs
    first = normalize_image_path(first_frame, label="first_frame")
    last = normalize_image_path(last_frame, label="last_frame")
    ref_paths = validate_refs(refs, min_refs=0, max_refs=9, label="corrector.refs")
    picture_tags: list[int] = []
    if mode == "t2v":
        if ref_paths or first or last:
            fail("t2v 不接 refs/first_frame/last_frame；用 ref2va / i2va / fl2va")
        info = validate_picture_refs(prompt, 0)
        picture_tags = info["tags"]
    elif mode == "ref2va":
        if first or last:
            fail("ref2va 不接 first_frame/last_frame")
        if not ref_paths:
            fail("ref2va 至少需要 1 张参考图")
        info = validate_picture_refs(prompt, len(ref_paths))
        picture_tags = info["tags"]
        warnings.extend(info["warnings"])
    elif mode == "i2va":
        if ref_paths:
            fail("i2va 不接 refs")
        if not first or last:
            fail("i2va 需要 first_frame 且不接 last_frame")
        info = validate_picture_refs(prompt, 1)
        picture_tags = info["tags"]
        warnings.extend(info["warnings"])
    else:  # fl2va
        if ref_paths:
            fail("fl2va 不接 refs")
        if not first and not last:
            fail("fl2va 需要 first_frame 和/或 last_frame")
        info = validate_picture_refs(prompt, (1 if first else 0) + (1 if last else 0))
        picture_tags = info["tags"]
        warnings.extend(info["warnings"])

    # ---- graph
    graph: dict = {}
    model_ref, lora_ids = add_h3_loaders(graph, base=base, clip=clip, vae=vae,
                                         audio_vae=audio_vae, clip_type=clip_type,
                                         loras=lora_specs)
    model_ref = add_h3_shift(graph, model_ref, (sv, sa))
    model_ref, corr_spec = add_corrector_nodes(graph, model_ref, corr_spec)

    if mode == "t2v":
        add_node(graph, "positive", "CLIPTextEncode", text=prompt, clip=link("clip"))
        add_node(graph, "negative", "CLIPTextEncode", text="", clip=link("clip"))
        add_node(graph, "latent", "EmptyMiniMaxH3LatentAV", width=w, height=h,
                 length=requested_frames)
        pos_ref, latent_ref = link("positive"), link("latent")
        negative_ref = link("negative")
        cond_node = "positive"
    elif mode == "ref2va":
        ref_ids = add_load_images(graph, ref_paths, prefix="ref")
        cond = add_h3_reference_video(graph, prompt=prompt, width=w, height=h,
                                      length=requested_frames, ref_ids=ref_ids,
                                      ref_image_size=ref_image_size)
        pos_ref, latent_ref = cond["positive"], cond["latent"]
        add_node(graph, "negative", "CLIPTextEncode", text="", clip=link("clip"))
        negative_ref = link("negative")
        cond_node = cond["node"]
    else:
        img_paths = ([first] if first else []) + ([last] if last else [])
        ids = add_load_images(graph, img_paths, prefix="frame")
        idx = 0
        first_id = last_id = None
        if first:
            first_id = ids[idx]
            idx += 1
        if last:
            last_id = ids[idx]
        cond = add_h3_image_to_video(graph, prompt=prompt, width=w, height=h,
                                     length=requested_frames, first_id=first_id,
                                     last_id=last_id)
        pos_ref, latent_ref = cond["positive"], cond["latent"]
        if use_add_guide:
            pos_ref = add_h3_guides(graph, positive_ref=pos_ref, latent_ref=latent_ref,
                                    first_id=first_id, last_id=last_id)
        add_node(graph, "negative", "CLIPTextEncode", text="", clip=link("clip"))
        negative_ref = link("negative")
        cond_node = cond["node"]

    add_node(graph, "guider", "CFGGuider", model=model_ref, positive=pos_ref,
             negative=negative_ref, cfg=1.0)
    add_node(graph, "sigmas", "BasicScheduler", model=model_ref, scheduler=scheduler,
             steps=steps, denoise=1.0)
    add_node(graph, "sampler_select", "KSamplerSelect", sampler_name=sampler)
    add_node(graph, "noise", "RandomNoise", noise_seed=seed)
    add_node(graph, "sampler", "SamplerCustomAdvanced",
             noise=link("noise"), guider=link("guider"),
             sampler=link("sampler_select"), sigmas=link("sigmas"),
             latent_image=latent_ref)
    out_ids = add_video_output(graph, latent_ref=link("sampler", 0),
                               video_vae_ref=link("vae_video"),
                               audio_vae_ref=link("vae_audio"), fps=fps,
                               filename_prefix=filename_prefix)
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="h3_corrector", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
        loras=lora_specs, steps=steps, cfg=cfg, sampler=sampler,
        scheduler=scheduler, shift=[sv, sa], size=[w, h],
        frames=requested_frames, requested_frames=requested_frames,
        snapped_frames=snapped_frames, duration_sec=frame_info["duration_sec"],
        fps=frame_info["fps"], seed=seed, accelerator_kind=acc["accelerator_kind"],
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, lora_ids=lora_ids, mode=mode,
        refs=ref_paths, ref_count=len(ref_paths),
        first_frame=first or None, last_frame=last or None,
        picture_tags=picture_tags,
        conditioning_source=cond_node, conditioning_output=pos_ref,
        latent_source=latent_ref, negative_source="CLIPTextEncode[0] (empty)",
        sampler_path="sampler_custom_advanced",
        corrector=corr_spec, base_accel_kind=acc["base_accel_kind"],
        min_steps=acc["min_steps"], status="candidate", candidate=True,
        output_ids=out_ids,
    )
    return graph, meta


__all__ = ["build_h3_corrector_single", "REQUIRED_NODES"]
