"""MOSS-Image text-to-image builder.

Wiring (verified local template)::

    UNETLoader(moss_image_sft_int8_convrot) → SkipLayerGuidanceDiTSimple(
        double_layers="", single_layers="22", start 0.0 → end 0.5) → KSampler
    CLIPLoader(qwen3.5_9b, type=moss_image) → CLIPTextEncode ×2 (pos / neg)
    VAELoader(flux2-vae_small) + EmptyFlux2LatentImage(w, h)
    KSampler(15 or 25 steps / cfg 2.5 / er_sde / simple)

Moss is the only image family here whose negative **really works** (cfg 2.5 >
1): the negative ``CLIPTextEncode`` is wired to ``KSampler.negative``.  cfg ≤ 1
is rejected (C12).  Moss is used for empty scenes only; 2.5D E (``d25_e``) is
the single documented exception for characters.  Moss edit is forbidden
(v9.16 / C23) — this builder only does t2i.
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, MOSS_BASE, MOSS_CLIP, MOSS_STEPS, MOSS_VAE,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    check_lora_family, fail, link, norm_loras, require_prompt, require_seed,
    validate_choice, validate_cfg, validate_mp, validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "CLIPTextEncode",
    "EmptyFlux2LatentImage", "SkipLayerGuidanceDiTSimple", "KSampler",
    "VAEDecode", "SaveImage",
]


def build_moss_t2i(prompt: str, *, seed: int | None = DEFAULT_SEED,
                   size: tuple[int, int] = (1280, 720),
                   negative: str = "", base: str = MOSS_BASE, clip: str = MOSS_CLIP,
                   clip_type: str = "moss_image", vae: str = MOSS_VAE,
                   loras: Iterable[Any] | None = None, steps: int = 15,
                   cfg: float = 2.5, sampler: str = "er_sde", scheduler: str = "simple",
                   slg_single_layers: str = "22", slg_double_layers: str = "",
                   slg_start: float = 0.0, slg_end: float = 0.5,
                   filename_prefix: str = "image/moss_t2i",
                   min_mp: float | None = None,
                   allowed_steps: Iterable[int] | None = MOSS_STEPS,
                   engine: str = "moss_t2i", toolchain: str = "comfy",
                   quality_profile: str = "production",
                   validate: bool = True) -> tuple[dict, dict]:
    """Build MOSS-Image t2i graph (negative effective at cfg 2.5)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    negative = negative if isinstance(negative, str) else str(negative or "")
    if "moss" not in str(base).lower():
        fail("moss_t2i 底模应为 moss_image_sft_int8_convrot（或 base），收到 %s" % base)
    if "qwen3.5_9b" not in str(clip).lower() and "qwen3.5" not in str(clip).lower():
        fail("moss CLIP 应为 qwen3.5_9b_int8_convrot.safetensors（type=moss_image），收到 %s" % clip)
    if str(clip_type) != "moss_image":
        fail("moss CLIPLoader type 必须为 moss_image（写错会静默走错编码），收到 %r" % (clip_type,))
    if "flux2-vae_small" not in str(vae).lower():
        fail("moss VAE 应为 flux2-vae_small.safetensors，收到 %s" % vae)
    lora_specs = norm_loras(loras) if loras is not None else []
    if lora_specs:
        check_lora_family(lora_specs, "moss")  # also rejects moss edit LoRA (C23)

    w, h = validate_size(size, multiple=16, label="moss.size")
    if min_mp is not None:
        validate_mp((w, h), min_mp=min_mp, label="moss.size")
    steps = validate_steps(steps, allowed=allowed_steps, label="moss.steps")
    if isinstance(cfg, bool) or not isinstance(cfg, (int, float)):
        fail("moss.cfg 必须是数字：%r" % (cfg,))
    if float(cfg) <= 1.0:
        fail("C12：moss 负向只在 cfg>1 时生效（本项目 2.5 / 官方 3.0）；cfg=%s 等于没有负向" % cfg,
             fix="cfg 改 2.5（或 3.0）；负向写 CLIPTextEncode 并接 KSampler.negative")
    cfg = validate_cfg(cfg, min_value=1.0, max_value=6.0, label="moss.cfg")
    sampler = validate_choice(sampler, ("er_sde", "euler"), label="moss.sampler")
    scheduler = validate_choice(scheduler, ("simple",), label="moss.scheduler")
    try:
        slg_start_f, slg_end_f = float(slg_start), float(slg_end)
    except (TypeError, ValueError):
        fail("SLG start/end 必须是数字：%r / %r" % (slg_start, slg_end))
    if not (0.0 <= slg_start_f < slg_end_f <= 1.0):
        fail("SLG 区间必须 0 ≤ start < end ≤ 1，收到 %s → %s" % (slg_start_f, slg_end_f))

    warnings: list[str] = []
    if w % 32 or h % 32:
        warnings.append("moss 尺寸 %d×%d 非 32 倍数（16 是硬底线、32 是推荐）" % (w, h))
    if cfg > 4.0:
        warnings.append("moss cfg=%.2f 偏高（官方 guidance >6 易过饱和发脏；建议 2.5–3.0）" % cfg)
    if not negative.strip():
        warnings.append("moss 负向为空；空镜建议写排除项（人物/文字/水印）")
    if "qwen3.5" in str(clip).lower():
        pass

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    add_node(graph, "slg", "SkipLayerGuidanceDiTSimple",
             model=model_ref, double_layers=str(slg_double_layers),
             single_layers=str(slg_single_layers),
             start_percent=slg_start_f, end_percent=slg_end_f)
    add_node(graph, "positive", "CLIPTextEncode", text=prompt, clip=link("clip"))
    add_node(graph, "negative", "CLIPTextEncode", text=negative, clip=link("clip"))
    add_node(graph, "latent", "EmptyFlux2LatentImage", width=w, height=h, batch_size=1)
    add_node(graph, "sampler", "KSampler",
             model=link("slg"), positive=link("positive"), negative=link("negative"),
             latent_image=link("latent"), seed=seed, steps=steps, cfg=cfg,
             sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="moss_t2i", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative=negative, negative_wired=True,
        warnings=warnings, lora_ids=lora_ids,
        slg={"single_layers": str(slg_single_layers), "double_layers": str(slg_double_layers),
             "start_percent": slg_start_f, "end_percent": slg_end_f},
        negative_source="CLIPTextEncode[0]",
        scene_policy="environment_clean_only (d25_e is the sole character exception)",
        status="active",
    )
    return graph, meta


__all__ = ["build_moss_t2i", "REQUIRED_NODES"]
