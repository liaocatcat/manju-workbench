"""Qwen-Image 2.1 edit (img2img / multi-reference) builder.

Wiring::

    UNETLoader(qwen image base) → [LoRA chain] → QwenImage21Cache → KSampler
    LoadImage ×N → TextEncodeQwenImage21.images.image_1 … image_N
        (image_1 = the picture to edit / canvas target; images are seen by the
        text encoder and spliced into the sequence as VAE latents)
    TextEncodeQwenImage21(clip, vae, prompt, negative_prompt, resolution=1024)
        outputs: 0=positive, 1=negative, 2=latent (empty latent resized to image_1)
    latent: default = encoder[2] (canvas follows image_1); pass ``size`` to use
        EmptyLatentImage(w, h) instead (must be close to image_1 size).
    KSampler.negative = encoder[1] only when cfg > 1.

Canonical recipes: PROD 24 steps / cfg 1.6 / euler / simple; AUTHOR 20 steps /
cfg 3.0 / er_sde / beta; edit recipes may also use lower steps/cfg (e.g. 14
steps / cfg 1.0).  The registry recipe declares the exact values.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, QWEN_EDIT_CFGS, QWEN_EDIT_STEPS, QWEN_SAMPLERS, QWEN_SCHEDULERS,
    QWEN_BASE, QWEN_CLIP, QWEN_VAE,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    fail, link, require_prompt, require_seed, validate_cfg, validate_choice,
    validate_image_refs, validate_mp, validate_refs, validate_size, validate_steps,
)
from .qwen_t2i import validate_qwen_common

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoadImage", "TextEncodeQwenImage21",
    "QwenImage21Cache", "KSampler", "VAEDecode", "SaveImage",
]


def build_qwen_edit(prompt: str, *, refs: Any, seed: int | None = DEFAULT_SEED,
                    size: tuple[int, int] | None = None,
                    latent_mode: str | None = None,
                    base: str = QWEN_BASE, clip: str = QWEN_CLIP,
                    clip_type: str = "qwen_image", vae: str = QWEN_VAE,
                    loras: Iterable[Any] | None = None, steps: int = 24,
                    cfg: float = 1.6, sampler: str = "euler", scheduler: str = "simple",
                    resolution: int = 1024, filename_prefix: str = "image/qwen_edit",
                    negative: str = "", min_mp: float | None = None,
                    allowed_steps: Iterable[int] | None = QWEN_EDIT_STEPS,
                    allowed_cfgs: Iterable[float] | None = QWEN_EDIT_CFGS,
                    require_lora: bool = False, engine: str = "qw_edit",
                    toolchain: str = "comfy", quality_profile: str = "production",
                    validate: bool = True) -> tuple[dict, dict]:
    """Build Qwen 2.1 edit graph (1–9 reference images; image_1 = edit target)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    ref_paths = validate_refs(refs, min_refs=1, max_refs=9, label="qwen_edit.refs")
    lora_specs = validate_qwen_common(base, clip, clip_type, vae, loras, engine=engine)
    if require_lora and not lora_specs:
        fail("%s 要求注入 LoRA，但 loras 为空" % engine)

    if not isinstance(resolution, int) or isinstance(resolution, bool) or resolution < 0 or resolution > 4096 or resolution % 32:
        fail("TextEncodeQwenImage21.resolution 必须是 0–4096 的 32 倍数，收到 %r" % (resolution,))
    steps = validate_steps(steps, allowed=allowed_steps, label="qwen_edit.steps")
    cfg = validate_cfg(cfg, allowed=allowed_cfgs, label="qwen_edit.cfg")
    sampler = validate_choice(sampler, QWEN_SAMPLERS, label="qwen_edit.sampler")
    scheduler = validate_choice(scheduler, QWEN_SCHEDULERS, label="qwen_edit.scheduler")
    negative = negative if isinstance(negative, str) else str(negative or "")

    warnings: list[str] = []
    if len(ref_paths) > 4:
        warnings.append("参考图 %d 张 >4：官方最优 1–3 张，5 张起易重复角色/漏人；建议拆链式"
                        % len(ref_paths))
    mode = latent_mode
    if mode is None:
        mode = "empty" if size is not None else "encoder"
    mode = str(mode).strip().lower()
    if mode not in ("encoder", "empty"):
        fail("latent_mode 只能是 'encoder'（用编码器输出 2，画布跟 image_1）或 'empty'（EmptyLatentImage），收到 %r"
             % (latent_mode,))
    width = height = None
    if mode == "empty":
        if size is None:
            fail("latent_mode=empty 需要显式 size（EmptyLatentImage 宽高）；或改用 latent_mode=encoder 让画布跟随 image_1",
                 fix="传 size=(w, h)（16 倍数，贴近 image_1 重采样后尺寸）")
        width, height = validate_size(size, multiple=16, label="qwen_edit.size")
        if min_mp is not None:
            validate_mp((width, height), min_mp=min_mp, label="qwen_edit.size")
        if width % 32 or height % 32:
            warnings.append("qwen 尺寸 %d×%d 非 32 倍数（16 是硬底线、32 是推荐）" % (width, height))
    else:
        if size is not None:
            warnings.append("latent_mode=encoder 时忽略 size=%r（画布来自 TextEncodeQwenImage21 输出 2）"
                            % (list(size) if isinstance(size, (list, tuple)) else size,))

    ref_info = validate_image_refs(prompt, len(ref_paths))
    warnings.extend(ref_info["warnings"])
    negative_wired = cfg > 1.0
    if negative.strip() and not negative_wired:
        warnings.append("C12：cfg=%s≤1，negative 不生效（负向死）；约束写进正向，或 cfg>1 且 negative 接输出 1" % cfg)
    if negative_wired and not negative.strip():
        warnings.append("cfg=%s>1 但 negative 为空；负向为空串" % cfg)

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)

    ref_ids: list[str] = []
    for i, path in enumerate(ref_paths, 1):
        nid = "ref_%d" % i
        add_node(graph, nid, "LoadImage", image=path)
        ref_ids.append(nid)

    enc_inputs: dict[str, Any] = {
        "clip": link("clip"), "vae": link("vae"), "prompt": prompt,
        "negative_prompt": negative, "resolution": int(resolution),
    }
    for i, nid in enumerate(ref_ids, 1):
        enc_inputs["images.image_%d" % i] = link(nid)
    add_node(graph, "encoder", "TextEncodeQwenImage21", **enc_inputs)
    add_node(graph, "cache", "QwenImage21Cache", model=model_ref, device="auto", dtype="default")

    if mode == "empty":
        add_node(graph, "latent", "EmptyLatentImage", width=int(width), height=int(height), batch_size=1)
        latent_ref = link("latent")
    else:
        latent_ref = link("encoder", 2)
    negative_ref = link("encoder", 1) if negative_wired else link("encoder", 0)
    add_node(graph, "sampler", "KSampler",
             model=link("cache"), positive=link("encoder", 0), negative=negative_ref,
             latent_image=latent_ref, seed=seed, steps=steps, cfg=cfg,
             sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="qwen_edit", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[int(width), int(height)] if mode == "empty" else None,
        seed=seed, accelerator_kind="none", quality_profile=quality_profile,
        negative=negative, negative_wired=negative_wired, warnings=warnings,
        resolution=int(resolution), lora_ids=lora_ids,
        latent_mode=mode, latent_source=("EmptyLatentImage[0]" if mode == "empty"
                                         else "TextEncodeQwenImage21[2]"),
        refs=ref_paths, ref_count=len(ref_paths),
        image_ref_tags=ref_info["tags"], image_ref_mapping=ref_info["mapping"],
        edit_target="ref_1 (images.image_1)",
        negative_source="TextEncodeQwenImage21[1]" if negative_wired else "TextEncodeQwenImage21[0]",
        encoder_outputs={"positive": 0, "negative": 1, "latent": 2},
    )
    return graph, meta


__all__ = ["build_qwen_edit", "REQUIRED_NODES"]
