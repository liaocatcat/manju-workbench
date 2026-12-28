"""Qwen-Image 2.1 text-to-image builder.

Wiring::

    UNETLoader(qwen image base) → [LoraLoaderModelOnly chain] → QwenImage21Cache → KSampler
    CLIPLoader(qwen3vl_8b, type=qwen_image) + VAELoader(qwen_image_2.1_vae_bf16)
    TextEncodeQwenImage21(clip, vae, prompt, negative_prompt, resolution=1024)
        outputs: 0=positive, 1=negative, 2=latent
    EmptyLatentImage(w, h) → KSampler.latent_image
    KSampler.negative = encoder[1] **only when cfg > 1**; at cfg=1 the negative
    is dead (official note: "negative_prompt unused while cfg is 1") so the
    official template wires encoder[0] instead.  ``meta["negative_wired"]``
    records which branch was used.

Default 2.5D / anime recipe: 18 steps / cfg 1.0 / euler / simple; sizes
1280×720 / 1088×1920; 16-multiple (32 recommended).  Other recipes may use
higher steps/cfg (e.g. 24 steps / cfg 1.6+); the registry recipe declares the
exact values, and this builder accepts them when ``allowed_*`` is overridden.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, QWEN_BASE, QWEN_CLIP, QWEN_SAMPLERS, QWEN_SCHEDULERS,
    QWEN_T2I_CFGS, QWEN_T2I_STEPS, QWEN_VAE,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    check_lora_family, fail, link, norm_loras, require_prompt, require_seed,
    validate_cfg, validate_choice, validate_mp, validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "TextEncodeQwenImage21",
    "QwenImage21Cache", "EmptyLatentImage", "KSampler", "VAEDecode", "SaveImage",
]

_QWEN_BASE_TOKENS = ("qwen",)


def validate_qwen_common(base: str, clip: str, clip_type: str, vae: str,
                         loras: Iterable[Any] | None, *, engine: str = "qwen") -> list[dict]:
    """Shared C09 checks for Qwen image builders; returns normalised LoRAs."""
    base_l = str(base or "").lower()
    clip_l = str(clip or "").lower()
    vae_l = str(vae or "").lower()
    if not any(tok in base_l for tok in _QWEN_BASE_TOKENS):
        fail("%s 底模应为 Qwen 系（名称含 qwen，如 qwen_image_*），收到 %s"
             % (engine, base), fix="换 Qwen 底模；H3/Moss/Flux2/ZImage 各有专用 builder")
    if "minimax" in clip_l or "qwen3.5_9b" in clip_l or "qwen_3_4b" in clip_l:
        fail("%s CLIP 应为 qwen3vl_8b_int8_convrot（type=qwen_image），收到 %s" % (engine, clip),
             fix="qwen 图配 qwen3vl_8b_int8_convrot.safetensors；不要混 H3 32B / moss / zimage TE")
    if "qwen" not in clip_l:
        fail("%s CLIP 应为 Qwen 系，收到 %s" % (engine, clip))
    if "qwen_image_2.1_vae" not in vae_l and "qwen" not in vae_l:
        fail("%s VAE 应为 qwen_image_2.1_vae_bf16.safetensors，收到 %s" % (engine, vae))
    if str(clip_type) != "qwen_image":
        fail("%s CLIPLoader type 必须为 qwen_image，收到 %r" % (engine, clip_type))
    specs = norm_loras(loras)
    if specs:
        check_lora_family(specs, "qwen_image")
    return specs


def build_qwen_t2i(prompt: str, *, seed: int | None = DEFAULT_SEED,
                   size: tuple[int, int] = (1088, 1920),
                   base: str = QWEN_BASE, clip: str = QWEN_CLIP,
                   clip_type: str = "qwen_image", vae: str = QWEN_VAE,
                   loras: Iterable[Any] | None = None, steps: int = 18,
                   cfg: float = 1.0, sampler: str = "euler", scheduler: str = "simple",
                   resolution: int = 1024, filename_prefix: str = "image/qwen_t2i",
                   negative: str = "", min_mp: float | None = None,
                   allowed_steps: Iterable[int] | None = QWEN_T2I_STEPS,
                   allowed_cfgs: Iterable[float] | None = QWEN_T2I_CFGS,
                   require_lora: bool = False, engine: str = "qw_t2i",
                   toolchain: str = "comfy", quality_profile: str = "production",
                   validate: bool = True) -> tuple[dict, dict]:
    """Build Qwen 2.1 t2i graph."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    lora_specs = validate_qwen_common(base, clip, clip_type, vae, loras, engine=engine)
    if require_lora and not lora_specs:
        fail("%s 要求注入 LoRA，但 loras 为空" % engine)
    w, h = validate_size(size, multiple=16, label="qwen.size")
    if min_mp is not None:
        validate_mp((w, h), min_mp=min_mp, label="qwen.size")
    if not isinstance(resolution, int) or isinstance(resolution, bool) or resolution < 0 or resolution > 4096 or resolution % 32:
        fail("TextEncodeQwenImage21.resolution 必须是 0–4096 的 32 倍数，收到 %r" % (resolution,))
    steps = validate_steps(steps, allowed=allowed_steps, label="qwen.steps")
    cfg = validate_cfg(cfg, allowed=allowed_cfgs, label="qwen.cfg")
    sampler = validate_choice(sampler, QWEN_SAMPLERS, label="qwen.sampler")
    scheduler = validate_choice(scheduler, QWEN_SCHEDULERS, label="qwen.scheduler")
    negative = negative if isinstance(negative, str) else str(negative or "")

    warnings: list[str] = []
    if w % 32 or h % 32:
        warnings.append("qwen 尺寸 %d×%d 非 32 倍数（16 是硬底线、32 是推荐）" % (w, h))
    negative_wired = cfg > 1.0
    if negative.strip() and not negative_wired:
        warnings.append("C12：cfg=%s≤1，negative 不生效（负向死）；约束写进正向，或 cfg>1 并把 "
                        "KSampler.negative 接到 TextEncodeQwenImage21 输出 1" % cfg)
    if negative_wired and not negative.strip():
        warnings.append("cfg=%s>1 但 negative 为空；负向为空串" % cfg)

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    add_node(graph, "encoder", "TextEncodeQwenImage21",
             clip=link("clip"), vae=link("vae"), prompt=prompt,
             negative_prompt=negative, resolution=int(resolution))
    add_node(graph, "cache", "QwenImage21Cache", model=model_ref, device="auto", dtype="default")
    add_node(graph, "latent", "EmptyLatentImage", width=w, height=h, batch_size=1)
    negative_ref = link("encoder", 1) if negative_wired else link("encoder", 0)
    add_node(graph, "sampler", "KSampler",
             model=link("cache"), positive=link("encoder", 0), negative=negative_ref,
             latent_image=link("latent"), seed=seed, steps=steps, cfg=cfg,
             sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="qwen_t2i", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative=negative,
        negative_wired=negative_wired, warnings=warnings,
        resolution=int(resolution), lora_ids=lora_ids,
        negative_source="TextEncodeQwenImage21[1]" if negative_wired else "TextEncodeQwenImage21[0]",
        encoder_outputs={"positive": 0, "negative": 1, "latent": 2},
    )
    return graph, meta


__all__ = ["build_qwen_t2i", "validate_qwen_common", "REQUIRED_NODES"]
