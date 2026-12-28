"""Single-segment H3 video builder: ref2va / i2va / fl2va.

Wiring::

    UNETLoader → [LoraLoaderModelOnly chain] → MiniMaxH3SigmaShift(recipe shift)
        → [optional ApplyH3Corrector] → KSampler / SamplerCustomAdvanced
    ref2va : LoadImage×N → MiniMaxH3ReferenceToVideo(clip, vae, audio_vae,
                 prompt, w, h, length, ref_image_size, ref_images.ref_image_i)
                 → positive[0] / latent[1]
    i2va   : LoadImage(first) → MiniMaxH3ImageToVideo(first_frame=...)
    fl2va  : LoadImage(first/last) → MiniMaxH3ImageToVideo(first_frame/last_frame)
    negative = empty CLIPTextEncode (H3 cfg=1 → negative is dead)
    VAEDecode + VAEDecodeAudio → CreateVideo(fps=24, audio) → SaveVideo

Modes
-----
* **standard** — ``KSampler`` with euler/simple or res_multistep/simple, cfg 1.0
  (8/10/20/24/25 steps); ``accelerator_kind`` policy enforces C01/C02.
* **pika** — ``accelerator_kind="pika"`` (or a pika LoRA): ``BasicGuider`` →
  ``SamplerCustomAdvanced(RandomNoise, KSamplerSelect(lcm), ManualSigmas 7点)``;
  6 steps; Pika never coexists with an accelerated base/LoRA (C01).  Pika euler
  alt mode (``accelerator_mode="euler"``) uses ``KSampler`` euler/simple with
  steps ≥ 8.  The dedicated Pika builder lives in ``h3_pika.py``; this module
  supports Pika so ``h3_single_video`` can express both modes.
* **corrector** — ``corrector`` given: UNET→LoRA→SigmaShift→LoadH3Corrector→
  ApplyH3Corrector→CFGGuider; ``BasicScheduler.model = corrector`` (candidate,
  corrector-compatible base family only).

Frames: request ``ceil(dur*24)``; the model snaps internally to 17k+5; both are
recorded in meta and snapped must be ≤ 362 (15.08s).
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, DEFAULT_SHIFT, FPS, H3_AUDIO_VAE, H3_CLIP, H3_FL2VA_BASE,
    H3_REF2VA_BASE, H3_VIDEO_VAE, MAX_VIDEO_FRAMES, MIN_VIDEO_MP,
    PIKA_DEFAULT_SIZE, PIKA_MANUAL_SIGMAS, PIKA_TARGET_MP, VIDEO_DEFAULT_SIZE,
    VIDEO_SAMPLERS, VIDEO_SCHEDULERS, VIDEO_STEPS,
    add_corrector_nodes, add_h3_guides, add_h3_image_to_video, add_h3_loaders,
    add_h3_reference_video, add_h3_shift, add_load_images, add_node,
    add_video_output, assert_valid_graph, build_meta, check_accelerator_policy,
    check_lora_family, ensure_pika_lora, fail,
    is_pika_lora, link, lora_names, min_steps_for_base, min_steps_from_loras,
    norm_loras, normalize_shift, require_prompt, require_seed, resolve_frames,
    validate_cfg, validate_choice, validate_mp, validate_picture_refs,
    validate_refs, validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3SigmaShift", "MiniMaxH3ReferenceToVideo", "CLIPTextEncode",
    "KSampler", "VAEDecode", "VAEDecodeAudio", "CreateVideo", "SaveVideo",
]
I2VA_NODES = ["MiniMaxH3ImageToVideo", "LoadImage"]
PIKA_NODES = ["BasicGuider", "SamplerCustomAdvanced", "RandomNoise", "KSamplerSelect", "ManualSigmas"]
CORRECTOR_NODES = ["LoadH3Corrector", "ApplyH3Corrector", "CFGGuider", "BasicScheduler"]

_MODE_ALIASES = {
    "ref2va": "ref2va", "r2v": "ref2va", "ref2v": "ref2va",
    "i2va": "i2va", "i2v": "i2va",
    "fl2va": "fl2va", "fl2v": "fl2va", "l2va": "fl2va",
}
_QUALITY_PROFILES = ("draft", "standard", "production", "hero")


# --------------------------------------------------------------------------- shared helpers
def normalize_video_mode(mode: Any) -> str:
    key = str(mode or "ref2va").strip().lower()
    if key not in _MODE_ALIASES:
        fail("未知视频模式 %r（可用 ref2va / i2va / fl2va）" % (mode,))
    return _MODE_ALIASES[key]


def normalize_image_path(value: Any, *, label: str = "image") -> str:
    """Accept str / {'path'|'file'|'image'} / list; return a non-empty path or ''."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        return str(value.get("path") or value.get("file") or value.get("image") or "").strip()
    if isinstance(value, (list, tuple)) and value:
        return normalize_image_path(value[0], label=label)
    fail("%s 路径格式非法：%r" % (label, value))


def check_h3_clip(clip: str, clip_type: str, *, pika: bool = False, engine: str = "h3_video") -> None:
    """C09: H3 video needs an H3 32B text encoder (generic family check)."""
    if str(clip_type or "").lower() != "minimax":
        fail("%s CLIPLoader type 必须为 minimax，收到 %r" % (engine, clip_type))
    low = str(clip or "").lower()
    if not any(t in low for t in ("minimax_h3", "h3_clip", "h3-clip", "h3_text", "h3-te",
                                  "h3_te", "h3clip", "h3_text_encoder")):
        fail("%s 需要 H3 32B CLIP（如 qwen3vl_32b_minimax_h3_nvfp4_awq 或自定义 h3/minimax_h3 CLIP），收到 %s"
             % (engine, clip),
             fix="H3 视频配 H3 32B TE；不要混 qwen3vl_8b / qwen_3_4b / qwen3.5 / p-h3 4B TE")
    if any(t in low for t in ("qwen3vl_8b", "qwen_3_4b", "qwen3.5", "p-h3", "ph3")):
        fail("%s 不能混用 8B/4B/p-h3 TE：%s" % (engine, clip),
             fix="H3 视频统一用 H3 32B minimax CLIP（如 qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors）")


def resolve_video_size(size: Any, *, quality_profile: str = "production",
                       pika: bool = False, label: str = "video.size") -> dict:
    """Validate video size: 32-multiple, C03 ≥0.7MP (draft exempt), warn >1.0MP."""
    if quality_profile not in _QUALITY_PROFILES:
        fail("未知 quality_profile=%r（可用 %s）" % (quality_profile, list(_QUALITY_PROFILES)))
    if size is None:
        size = PIKA_DEFAULT_SIZE if pika else VIDEO_DEFAULT_SIZE
    w, h = validate_size(size, multiple=32, label=label)
    warnings: list[str] = []
    if quality_profile == "draft":
        validate_mp((w, h), min_mp=0.2, label=label)
        warnings.append("quality_profile=draft：仅草稿/构图，不用于身份验收，禁 RefMod")
    else:
        validate_mp((w, h), min_mp=MIN_VIDEO_MP, label=label)
    mp = w * h / 1_000_000.0
    if pika and quality_profile != "draft" and mp + 1e-6 < PIKA_TARGET_MP:
        warnings.append("Pika 参考档目标 0.8MP，当前 %d×%d=%.3fMP（仍 ≥0.7MP 硬底线；1152×640 属合法档）"
                        % (w, h, mp))
    if mp > 1.05:
        warnings.append("视频分辨率 %d×%d 约 %.2fMP >1.0MP；20GB 卡风险高（建议 0.7–1.0MP 或先 pilot）"
                        % (w, h, mp))
    return {"size": [w, h], "megapixels": round(mp, 4), "warnings": warnings}


def resolve_video_frames(frames: int | None, duration_sec: float | None, *,
                         fps: float = FPS, label: str = "frames",
                         default_duration: float | None = 5.0) -> dict:
    """``resolve_frames`` with an optional 5s default when both args are None."""
    if frames is None and duration_sec is None and default_duration is not None:
        duration_sec = default_duration
    return resolve_frames(frames=frames, duration_sec=duration_sec, fps=fps,
                          max_frames=MAX_VIDEO_FRAMES, label=label)


def validate_corrector_base(base: str, *, allow_any_base: bool = False,
                            engine: str = "h3_corrector") -> None:
    """Corrector weights are trained for a specific base family; require a
    matching (merge/s3-style) base unless ``allow_any_base`` is explicit."""
    low = str(base or "").lower()
    if allow_any_base:
        return
    if not any(t in low for t in ("merge", "s3", "corrector")):
        fail("%s 的 corrector 需要与 corrector 匹配的底模（merge/s3 系）；base=%s"
             % (engine, base),
             fix="换匹配底模或显式 allow_any_base=True（仅实验）")


def _validate_refs_for_mode(mode: str, refs: Any, first_frame: Any, last_frame: Any,
                            prompt: str) -> dict:
    """Validate per-mode reference/frame inputs and ``<Picture N>`` tags."""
    first = normalize_image_path(first_frame, label="first_frame")
    last = normalize_image_path(last_frame, label="last_frame")
    ref_paths = validate_refs(refs, min_refs=0, max_refs=9, label="refs")
    warnings: list[str] = []
    if mode == "ref2va":
        if first or last:
            fail("ref2va 不接 first_frame/last_frame；i2va/fl2va 请改 mode",
                 fix="i2va 传 first_frame；fl2va 传 first_frame/last_frame")
        if not ref_paths:
            fail("ref2va 至少需要 1 张参考图（refs）")
        info = validate_picture_refs(prompt, len(ref_paths))
        warnings.extend(info["warnings"])
        return {"mode": "ref2va", "refs": ref_paths, "first_frame": None, "last_frame": None,
                "picture_tags": info["tags"], "picture_mapping": info["mapping"],
                "picture_count": len(ref_paths), "warnings": warnings}
    if ref_paths:
        fail("%s 不接 refs（ImageToVideo group 只收首/尾帧）；纯参考请用 ref2va" % mode)
    if mode == "i2va":
        if not first:
            fail("i2va 需要 first_frame")
        if last:
            fail("i2va 只接首帧；首尾帧请用 fl2va")
        info = validate_picture_refs(prompt, 1)
        warnings.extend(info["warnings"])
        return {"mode": "i2va", "refs": [], "first_frame": first, "last_frame": None,
                "picture_tags": info["tags"], "picture_mapping": info["mapping"],
                "picture_count": 1, "warnings": warnings}
    # fl2va (first + last, first-only, or last-only)
    if not first and not last:
        fail("fl2va 需要 first_frame 和/或 last_frame")
    count = (1 if first else 0) + (1 if last else 0)
    info = validate_picture_refs(prompt, count)
    warnings.extend(info["warnings"])
    return {"mode": "fl2va", "refs": [], "first_frame": first or None,
            "last_frame": last or None, "picture_tags": info["tags"],
            "picture_mapping": info["mapping"], "picture_count": count,
            "warnings": warnings}


# --------------------------------------------------------------------------- main builder
def build_h3_single_video(prompt: str, *, mode: str = "ref2va", refs: Any = None,
                          first_frame: Any = None, last_frame: Any = None,
                          size: tuple[int, int] | None = None,
                          frames: int | None = None, duration_sec: float | None = None,
                          fps: float = FPS, seed: int | None = DEFAULT_SEED,
                          base: str | None = None, clip: str = H3_CLIP,
                          clip_type: str = "minimax", vae: str = H3_VIDEO_VAE,
                          audio_vae: str = H3_AUDIO_VAE,
                          loras: Iterable[Any] | None = None,
                          steps: int | None = None, cfg: float = 1.0,
                          sampler: str | None = None, scheduler: str | None = None,
                          shift: Any = DEFAULT_SHIFT,
                          accelerator_kind: str | None = None,
                          accelerator_mode: str | None = None,
                          quality_profile: str = "production",
                          corrector: Any = None, allow_any_base: bool = False,
                          ref_image_size: str = "match",
                          filename_prefix: str = "video/h3_single",
                          use_add_guide: bool = False, low_vram: bool = False,
                          pika_lora: str | None = None,
                          allowed_steps: Iterable[int] | None = None,
                          allowed_samplers: Iterable[str] | None = None,
                          engine: str = "h3_single_video", toolchain: str = "comfy",
                          validate: bool = True) -> tuple[dict, dict]:
    """Build one H3 video graph (ref2va / i2va / fl2va; standard / pika / corrector)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    mode = normalize_video_mode(mode)
    fl2va_mode = mode in ("i2va", "fl2va")
    if base is None:
        base = H3_FL2VA_BASE if fl2va_mode else H3_REF2VA_BASE
    base = str(base)
    if toolchain != "comfy":
        fail("h3_single_video 只支持 toolchain=comfy；tela 走 tela adapter（且 tela 不支持 RefMod）")

    # ---- Pika detection (before LoRA normalisation so a pika LoRA triggers Pika path)
    raw_names = lora_names(loras) if loras is not None else []
    pika_requested = (str(accelerator_kind or "").lower() == "pika"
                      or bool([n for n in raw_names if is_pika_lora(n)]))
    acc_mode_in = str(accelerator_mode or "").strip().lower()
    if pika_requested:
        if acc_mode_in in ("lcm6", "pika", "lcm"):
            pika_mode = "lcm6"
        elif acc_mode_in in ("euler", "euler8", "euler_8"):
            pika_mode = "euler"
        elif acc_mode_in == "":
            # Recipes with Pika can be either lcm6 (6 steps, sampler=lcm) or the
            # euler alt (8–10 steps, sampler=euler).  Infer from the explicit
            # steps/sampler when accelerator_mode is omitted.
            try:
                steps_probe = int(steps) if steps is not None else None
            except (TypeError, ValueError):
                steps_probe = None
            sampler_probe = str(sampler or "").strip().lower()
            if sampler_probe in ("euler", "res_multistep") or (
                    steps_probe is not None and steps_probe >= 8 and sampler_probe != "lcm"):
                pika_mode = "euler"
            else:
                pika_mode = "lcm6"
        else:
            fail("Pika accelerator_mode 只能是 lcm6 或 euler/euler8，收到 %r" % (accelerator_mode,))
    else:
        if acc_mode_in not in ("", "standard"):
            fail("非 Pika 路径不支持 accelerator_mode=%r" % (accelerator_mode,))
        pika_mode = "standard"

    # ---- LoRAs + family checks
    if pika_requested:
        lora_specs = ensure_pika_lora(loras, fl2va=fl2va_mode, pika_lora=pika_lora)
    else:
        lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "h3_video")
    check_h3_clip(clip, clip_type, pika=pika_requested, engine=engine)

    # ---- corrector pre-checks
    if corrector is not None:
        if pika_requested:
            fail("Pika 与 corrector 不同挂：corrector 仅用于匹配的 candidate 底模（非 Pika 路径）")
        validate_corrector_base(base, allow_any_base=allow_any_base, engine=engine)
        if low_vram:
            fail("low_vram 链仅 Pika 路径使用；corrector 路径不接")

    # ---- size / frames / shift
    size_info = resolve_video_size(size, quality_profile=quality_profile,
                                   pika=pika_requested, label="h3_single.size")
    w, h = size_info["size"]
    frame_info = resolve_video_frames(frames, duration_sec, fps=fps, label="h3_single.frames")
    requested_frames = frame_info["requested_frames"]
    snapped_frames = frame_info["snapped_frames"]
    sv, sa = normalize_shift(shift, default=DEFAULT_SHIFT)

    # ---- steps / cfg / sampler / scheduler
    if steps is None:
        if pika_requested:
            steps = 6 if pika_mode == "lcm6" else 8
        elif corrector is not None:
            steps = 20
        else:
            steps = max(8, min_steps_for_base(base), min_steps_from_loras(lora_specs))
    acc = check_accelerator_policy(base, lora_specs, accelerator_kind=accelerator_kind,
                                   steps=steps, pika_mode=pika_mode,
                                   fl2va=fl2va_mode if pika_requested else None,
                                   label="h3_single")
    if pika_requested and not acc["pika"]:
        fail("内部错误：Pika 路径未通过 C01 校验")
    if allowed_steps is None:
        if pika_requested:
            allowed_steps = (6,) if pika_mode == "lcm6" else (8, 10)
        else:
            allowed_steps = VIDEO_STEPS
    steps = validate_steps(steps, allowed=allowed_steps, min_steps=acc["min_steps"],
                           label="h3_single.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3_single.cfg")
    if pika_requested and pika_mode == "lcm6":
        sampler = "lcm"
        scheduler = "manual_sigmas"
        if low_vram:
            pass  # optional low-VRAM chain sits between shift and BasicGuider
    else:
        sampler = sampler or "euler"
        scheduler = scheduler or "simple"
        if corrector is not None:
            sampler = validate_choice(sampler, ("euler",), label="h3_single.sampler")
        else:
            allowed_s = list(allowed_samplers) if allowed_samplers is not None else list(VIDEO_SAMPLERS)
            sampler = validate_choice(sampler, allowed_s, label="h3_single.sampler")
        scheduler = validate_choice(scheduler, VIDEO_SCHEDULERS, label="h3_single.scheduler")
    if low_vram and not (pika_requested and pika_mode == "lcm6"):
        fail("low_vram 链（ModelAttentionBackend/ChunkFF/LowVRAMAttn/ReservedVRAMSetter）仅用于 Pika lcm6 路径")
    if use_add_guide and mode == "ref2va":
        fail("ref2va 不使用 MiniMaxH3AddGuide；i2va/fl2va 才可显式启用 use_add_guide")

    # ---- per-mode refs / frames / tags
    ref_info = _validate_refs_for_mode(mode, refs, first_frame, last_frame, prompt)
    warnings = list(size_info["warnings"]) + list(ref_info["warnings"])
    if pika_requested and fl2va_mode:
        warnings.append("Pika + fl2va/i2va 属外推 pilot（原 8/8 工作流为纯 ref2va）；先 1 段验证")
    if corrector is not None:
        warnings.append("corrector 仅 candidate/pilot（需匹配底模；先 1 段验证）")
    if pika_requested and pika_mode == "euler":
        warnings.append("Pika euler 档为 lcm6 的 alt（8–10 步）；默认 lcm6 + ManualSigmas 7 点")

    # ---- graph
    graph: dict = {}
    model_ref, lora_ids = add_h3_loaders(graph, base=base, clip=clip, vae=vae,
                                         audio_vae=audio_vae, clip_type=clip_type,
                                         loras=lora_specs)
    shift_ref = add_h3_shift(graph, model_ref, (sv, sa))
    model_ref = shift_ref

    # optional low-VRAM chain (Pika workflow: AttentionBackend → ChunkFF → LowVRAMAttn → ReservedVRAM)
    if low_vram:
        add_node(graph, "attn_backend", "ModelAttentionBackend", model=model_ref,
                 attention="comfy kitchen attention")
        add_node(graph, "chunk_ff", "MiniMaxChunkFeedForward", model=link("attn_backend"),
                 chunks=2, seq_threshold=4096)
        add_node(graph, "low_vram_attn", "MiniMaxLowVRAMAttention", model=link("chunk_ff"),
                 head_chunks=4)
        add_node(graph, "reserved_vram", "ReservedVRAMSetter", anything=link("low_vram_attn"),
                 reserved=1.0, mode="manual", seed=0, auto_max_reserved=0,
                 clean_gpu_before=False)
        model_ref = link("reserved_vram")

    corr_spec: dict | None = None
    if corrector is not None:
        model_ref, corr_spec = add_corrector_nodes(graph, model_ref, corrector)

    # conditioning
    if mode == "ref2va":
        ref_ids = add_load_images(graph, ref_info["refs"], prefix="ref")
        cond = add_h3_reference_video(graph, prompt=prompt, width=w, height=h,
                                      length=requested_frames, ref_ids=ref_ids,
                                      ref_image_size=ref_image_size)
        pos_ref, latent_ref = cond["positive"], cond["latent"]
    else:
        first_id = None
        last_id = None
        img_paths: list[str] = []
        if ref_info["first_frame"]:
            img_paths.append(ref_info["first_frame"])
        if ref_info["last_frame"]:
            img_paths.append(ref_info["last_frame"])
        ids = add_load_images(graph, img_paths, prefix="frame")
        idx = 0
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

    add_node(graph, "negative_empty", "CLIPTextEncode", clip=link("clip"), text="")
    negative_ref = link("negative_empty")

    sampler_path = "ksamspler"
    if pika_requested and pika_mode == "lcm6":
        sampler_path = "sampler_custom_advanced"
        add_node(graph, "guider", "BasicGuider", model=model_ref, conditioning=pos_ref)
        add_node(graph, "sampler_select", "KSamplerSelect", sampler_name="lcm")
        add_node(graph, "manual_sigmas", "ManualSigmas", sigmas=PIKA_MANUAL_SIGMAS)
        add_node(graph, "noise", "RandomNoise", noise_seed=seed)
        add_node(graph, "sampler", "SamplerCustomAdvanced",
                 noise=link("noise"), guider=link("guider"),
                 sampler=link("sampler_select"), sigmas=link("manual_sigmas"),
                 latent_image=latent_ref)
        latent_out = link("sampler", 0)
    elif corrector is not None:
        sampler_path = "sampler_custom_advanced"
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
        latent_out = link("sampler", 0)
    else:
        add_node(graph, "sampler", "KSampler",
                 model=model_ref, positive=pos_ref, negative=negative_ref,
                 latent_image=latent_ref, seed=seed, steps=steps, cfg=cfg,
                 sampler_name=sampler, scheduler=scheduler, denoise=1.0)
        latent_out = link("sampler")

    out_ids = add_video_output(graph, latent_ref=latent_out,
                               video_vae_ref=link("vae_video"),
                               audio_vae_ref=link("vae_audio"), fps=fps,
                               filename_prefix=filename_prefix)
    if validate:
        assert_valid_graph(graph)

    status = "candidate" if (corrector is not None or (pika_requested and fl2va_mode)) else "active"
    meta = build_meta(
        builder="h3_single_video", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
        loras=lora_specs, steps=steps, cfg=cfg, sampler=sampler,
        scheduler=scheduler, shift=[sv, sa], size=[w, h],
        frames=requested_frames, requested_frames=requested_frames,
        snapped_frames=snapped_frames, duration_sec=frame_info["duration_sec"],
        fps=frame_info["fps"], seed=seed, accelerator_kind=acc["accelerator_kind"],
        accelerator_mode=(pika_mode if pika_requested else "standard"),
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, lora_ids=lora_ids, mode=mode,
        refs=ref_info["refs"], ref_count=len(ref_info["refs"]),
        first_frame=ref_info["first_frame"], last_frame=ref_info["last_frame"],
        picture_tags=ref_info["picture_tags"], picture_mapping=ref_info["picture_mapping"],
        ref_image_size=ref_image_size if mode == "ref2va" else None,
        conditioning_source=cond["node"], conditioning_output=cond["positive"],
        latent_source=cond["latent"], negative_source="CLIPTextEncode[0] (empty)",
        sampler_path=sampler_path, low_vram=bool(low_vram),
        use_add_guide=bool(use_add_guide), corrector=corr_spec,
        base_accel_kind=acc["base_accel_kind"], min_steps=acc["min_steps"],
        status=status,
        output_ids=out_ids,
    )
    return graph, meta


# --------------------------------------------------------------------------- convenience wrappers
def build_h3_ref2va(prompt: str, *, refs: Any, **kwargs: Any) -> tuple[dict, dict]:
    return build_h3_single_video(prompt, mode="ref2va", refs=refs, **kwargs)


def build_h3_i2va(prompt: str, *, first_frame: Any, **kwargs: Any) -> tuple[dict, dict]:
    return build_h3_single_video(prompt, mode="i2va", first_frame=first_frame, **kwargs)


def build_h3_fl2va(prompt: str, *, first_frame: Any = None, last_frame: Any = None,
                   **kwargs: Any) -> tuple[dict, dict]:
    return build_h3_single_video(prompt, mode="fl2va", first_frame=first_frame,
                                 last_frame=last_frame, **kwargs)


__all__ = [
    "build_h3_single_video", "build_h3_ref2va", "build_h3_i2va", "build_h3_fl2va",
    "normalize_video_mode", "normalize_image_path", "check_h3_clip",
    "resolve_video_size", "resolve_video_frames", "validate_corrector_base",
    "REQUIRED_NODES", "I2VA_NODES", "PIKA_NODES", "CORRECTOR_NODES",
]
