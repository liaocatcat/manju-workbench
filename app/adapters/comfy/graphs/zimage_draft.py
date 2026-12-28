"""Z-Image draft builder (optional draft family).

Wiring::

    UNETLoader(<zimage base>)
    CLIPLoader(<qwen_3_4b CLIP>.safetensors, type=lumina2)   # type configurable
    VAELoader(ae.safetensors) + EmptySD3LatentImage(w, h)
    [optional LoRA chain, e.g. distill / style LoRAs]
    CLIPTextEncode positive; negative = CLIPTextEncode when cfg > 1 else
        ConditioningZeroOut (cfg 1 = negative dead)
    [optional ModelSamplingAuraFlow(shift)]
    KSampler(4 steps / cfg 1.0 / res_multistep / simple) → VAEDecode → SaveImage

Draft-only engine (``quality_profile=draft`` by default in meta).  The public
starter registry ships no Z-Image recipe, so base and CLIP must be supplied
explicitly by a recipe.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, ZIMAGE_BASE, ZIMAGE_CLIP, ZIMAGE_VAE,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    check_lora_family, fail, link, norm_loras, require_prompt, require_seed,
    validate_choice, validate_cfg, validate_mp, validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "EmptySD3LatentImage",
    "CLIPTextEncode", "ConditioningZeroOut", "KSampler", "VAEDecode", "SaveImage",
]
OPTIONAL_NODES = ["LoraLoaderModelOnly", "ModelSamplingAuraFlow"]


def build_zimage_draft(prompt: str, *, seed: int | None = DEFAULT_SEED,
                       size: tuple[int, int] = (720, 1280),
                       negative: str = "", base: str = ZIMAGE_BASE,
                       clip: str = ZIMAGE_CLIP, clip_type: str = "lumina2",
                       vae: str = ZIMAGE_VAE, loras: Iterable[Any] | None = None,
                       steps: int = 4, cfg: float = 1.0,
                       sampler: str = "res_multistep", scheduler: str = "simple",
                       aura_flow_shift: float | None = None,
                       filename_prefix: str = "image/zimage_draft",
                       min_mp: float | None = None,
                       allowed_steps: Iterable[int] | None = (4,),
                       allowed_clip_types: Iterable[str] | None = ("lumina2",),
                       engine: str = "zimage_draft", toolchain: str = "comfy",
                       quality_profile: str = "draft",
                       validate: bool = True) -> tuple[dict, dict]:
    """Build the Z-Image draft t2i graph (4 steps / res_multistep / simple)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    negative = negative if isinstance(negative, str) else str(negative or "")
    if not any(t in str(base).lower() for t in ("zimage", "z-image")):
        fail("zimage_draft 底模应为 Z-Image 系（名称含 zimage / z-image），收到 %s" % base)
    if "qwen_3_4b" not in str(clip).lower() and "qwen" not in str(clip).lower():
        fail("zimage CLIP 应为 qwen_3_4b 系（type=lumina2），收到 %s" % clip)
    if allowed_clip_types is not None:
        validate_choice(clip_type, list(allowed_clip_types), label="zimage.clip_type")
    if "ae." not in str(vae).lower() and "flux2-vae" not in str(vae).lower():
        fail("zimage VAE 应为 ae.safetensors（或 flux2-vae），收到 %s" % vae)

    lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "zimage")
    w, h = validate_size(size, multiple=16, label="zimage.size")
    if min_mp is not None:
        validate_mp((w, h), min_mp=min_mp, label="zimage.size")
    steps = validate_steps(steps, allowed=allowed_steps, label="zimage.steps")
    cfg = validate_cfg(cfg, min_value=0.5, max_value=20.0, label="zimage.cfg")
    sampler = validate_choice(sampler, ("res_multistep", "euler"), label="zimage.sampler")
    scheduler = validate_choice(scheduler, ("simple",), label="zimage.scheduler")
    if aura_flow_shift is not None:
        try:
            aura_flow_shift = float(aura_flow_shift)
        except (TypeError, ValueError):
            fail("aura_flow_shift 必须是数字：%r" % (aura_flow_shift,))
        if aura_flow_shift < 0:
            fail("aura_flow_shift 不能为负：%r" % (aura_flow_shift,))

    warnings: list[str] = ["Z-Image 仅草稿档（R-IMG-ZIMAGE-DRAFT reference）；不用于定稿/身份验收"]
    if w % 32 or h % 32:
        warnings.append("zimage 尺寸 %d×%d 非 32 倍数（16 是硬底线、32 是推荐）" % (w, h))
    negative_wired = cfg > 1.0
    if negative.strip() and not negative_wired:
        warnings.append("C12：zimage cfg=%s≤1，negative 不生效（ConditioningZeroOut 占位）；约束写进正向" % cfg)

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    if aura_flow_shift is not None:
        add_node(graph, "aura_flow", "ModelSamplingAuraFlow", model=model_ref, shift=aura_flow_shift)
        model_ref = link("aura_flow")
    add_node(graph, "positive", "CLIPTextEncode", text=prompt, clip=link("clip"))
    if negative_wired:
        add_node(graph, "negative", "CLIPTextEncode", text=negative, clip=link("clip"))
        negative_ref = link("negative")
    else:
        add_node(graph, "negative_zero", "ConditioningZeroOut", conditioning=link("positive"))
        negative_ref = link("negative_zero")
    add_node(graph, "latent", "EmptySD3LatentImage", width=w, height=h, batch_size=1)
    add_node(graph, "sampler", "KSampler",
             model=model_ref, positive=link("positive"), negative=negative_ref,
             latent_image=link("latent"), seed=seed, steps=steps, cfg=cfg,
             sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="zimage_draft", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative=negative,
        negative_wired=negative_wired, warnings=warnings,
        lora_ids=lora_ids, aura_flow_shift=aura_flow_shift,
        latent_source="EmptySD3LatentImage[0]",
        negative_source="CLIPTextEncode[0]" if negative_wired else "ConditioningZeroOut[0]",
        status="reference", purpose="draft",
    )
    return graph, meta


__all__ = ["build_zimage_draft", "REQUIRED_NODES", "OPTIONAL_NODES"]
