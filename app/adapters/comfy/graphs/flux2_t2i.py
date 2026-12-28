"""Flux-2 Klein 9B text-to-image builder (optional environment builder).

Wiring (verified local template)::

    UNETLoader(flux-2-klein-9b) → [optional LoRA chain] → KSampler
    CLIPLoader(qwen3vl_8b_int8_convrot, type=flux2)
    VAELoader(flux2-vae)
    CLIPTextEncode ×2 (positive / negative; negative dead at cfg=1)
    EmptyFlux2LatentImage(w, h)
    KSampler(4 steps / cfg 1.0 / euler / simple) → VAEDecode → SaveImage

Used for scene/environment structure (英文); 4 steps / cfg 1.0 / euler / simple.
Optional LoRAs are passed via ``loras``; none are attached by default.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, FLUX2_BASE, FLUX2_CLIP, FLUX2_VAE,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    check_lora_family, fail, link, min_steps_from_loras, norm_loras,
    require_prompt, require_seed, validate_choice, validate_cfg, validate_mp,
    validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "CLIPTextEncode",
    "EmptyFlux2LatentImage", "KSampler", "VAEDecode", "SaveImage",
]
OPTIONAL_NODES = ["LoraLoaderModelOnly"]


def build_flux2_t2i(prompt: str, *, seed: int | None = DEFAULT_SEED,
                    size: tuple[int, int] = (1280, 720),
                    negative: str = "", base: str = FLUX2_BASE,
                    clip: str = FLUX2_CLIP, clip_type: str = "flux2",
                    vae: str = FLUX2_VAE, loras: Iterable[Any] | None = None,
                    steps: int = 4, cfg: float = 1.0,
                    sampler: str = "euler", scheduler: str = "simple",
                    filename_prefix: str = "image/flux2_t2i",
                    min_mp: float | None = None,
                    allowed_steps: Iterable[int] | None = (4,),
                    allowed_clip_types: Iterable[str] | None = ("flux2",),
                    engine: str = "flux2_t2i", toolchain: str = "comfy",
                    quality_profile: str = "production",
                    validate: bool = True) -> tuple[dict, dict]:
    """Build Flux-2 Klein t2i graph (4 steps / cfg 1.0 / euler / simple)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    negative = negative if isinstance(negative, str) else str(negative or "")
    base_l = str(base).lower()
    if not any(t in base_l for t in ("flux-2-klein", "flux2", "flux-2")):
        fail("flux2_t2i 底模应为 flux-2-klein-9b（或 Flux2 Klein 变体），收到 %s" % base)
    if "qwen3vl_8b" not in str(clip).lower() and "qwen" not in str(clip).lower():
        fail("flux2 CLIP 应为 qwen3vl_8b_int8_convrot.safetensors（type=flux2），收到 %s" % clip)
    if allowed_clip_types is not None:
        validate_choice(clip_type, list(allowed_clip_types), label="flux2.clip_type")
    if "flux2-vae" not in str(vae).lower():
        fail("flux2 VAE 应为 flux2-vae.safetensors，收到 %s" % vae)

    lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "flux2")
    w, h = validate_size(size, multiple=16, label="flux2.size")
    if min_mp is not None:
        validate_mp((w, h), min_mp=min_mp, label="flux2.size")
    min_steps = max(1, min_steps_from_loras(lora_specs))
    steps = validate_steps(steps, allowed=allowed_steps, min_steps=min_steps,
                           label="flux2.steps")
    cfg = validate_cfg(cfg, min_value=1.0, max_value=20.0, label="flux2.cfg")
    sampler = validate_choice(sampler, ("euler",), label="flux2.sampler")
    scheduler = validate_choice(scheduler, ("simple",), label="flux2.scheduler")

    warnings: list[str] = []
    if w % 32 or h % 32:
        warnings.append("flux2 尺寸 %d×%d 非 32 倍数（16 是硬底线、32 是推荐）" % (w, h))
    negative_wired = cfg > 1.0
    if negative.strip() and not negative_wired:
        warnings.append("C12：flux2 cfg=%s≤1，negative 不生效；约束写进正向（cfg=1 时负向只是占位）" % cfg)
    if not negative.strip():
        warnings.append("flux2 negative 为空；cfg=1 时负向不生效，约束写进正向")

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    add_node(graph, "positive", "CLIPTextEncode", text=prompt, clip=link("clip"))
    add_node(graph, "negative", "CLIPTextEncode", text=negative, clip=link("clip"))
    add_node(graph, "latent", "EmptyFlux2LatentImage", width=w, height=h, batch_size=1)
    add_node(graph, "sampler", "KSampler",
             model=model_ref, positive=link("positive"), negative=link("negative"),
             latent_image=link("latent"), seed=seed, steps=steps, cfg=cfg,
             sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="flux2_t2i", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative=negative,
        negative_wired=negative_wired, warnings=warnings,
        lora_ids=lora_ids, latent_source="EmptyFlux2LatentImage[0]",
        negative_source="CLIPTextEncode[0]",
        status="active", purpose="environment",
    )
    return graph, meta


__all__ = ["build_flux2_t2i", "REQUIRED_NODES", "OPTIONAL_NODES"]
