"""MiniMax H3 Image text-to-image builders.

Two model families:

* ``build_h3_image_t2i`` — **default** ``minimax_h3_image_pruned_w4a8`` +
  ``qwen3vl_32b_minimax_h3_nvfp4_awq`` + ``minimax_h3_image_vae_fp16``.
  6 steps / cfg 1.0 / euler / simple; PE off; 32-multiple; per-asset
  ``min_mp`` (portrait ≥4.0 / fourview ≥2.36 / keyframe ≥2.09).  A LoRA chain
  is injected between UNET and KSampler when the recipe declares ``loras``
  (the public starter uses a neutral style LoRA; the base works without one).
  Negative is ``ConditioningZeroOut`` because cfg=1.
* ``build_ph3_image_t2i`` — **candidate** ``p-h3-image_w4a8`` + p-h3 4B TE +
  p-h3 VAE + ``PH3ImageConditioning`` + ``MiniMaxH3SigmaShift(1, 1)`` +
  ``BasicGuider`` + ``ManualSigmas`` (9 points) + ``KSamplerSelect(euler)`` +
  ``SamplerCustomAdvanced``; 8 steps; no cfg / no negative slot; never mix the
  32B H3 TE.  The live p-h3 workflow uses ``MiniMaxH3SigmaShift(1, 1)`` (the
  old ``ModelSamplingMiniMaxH3`` node does not exist on 8188 / 0.45.0).
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, H3_IMAGE_BASE, H3_IMAGE_CLIP, H3_IMAGE_MIN_MP, H3_IMAGE_SIZES,
    H3_IMAGE_VAE, PH3_IMAGE_BASE, PH3_IMAGE_CLIP, PH3_IMAGE_VAE,
    PH3_MANUAL_SIGMAS, PH3_MIN_MP, PH3_SIZES,
    add_image_output, add_node, assert_valid_graph, build_meta, build_model_chain,
    check_lora_family, fail, link, norm_loras, require_prompt, require_seed,
    validate_cfg, validate_choice, validate_mp, validate_size, validate_steps,
)

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3ImageConditioning", "ConditioningZeroOut", "KSampler",
    "VAEDecode", "SaveImage",
]
PH3_REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "PH3ImageConditioning", "MiniMaxH3SigmaShift", "BasicGuider", "ManualSigmas",
    "KSamplerSelect", "RandomNoise", "SamplerCustomAdvanced", "VAEDecode", "SaveImage",
]


def _image_lora_specs(loras: Iterable[Any] | None, *, require_lora: bool) -> list[dict]:
    # No private LoRA is attached implicitly: recipes declare their own LoRAs
    # (the public starter ships a neutral style LoRA).
    specs = norm_loras(loras) if loras is not None else []
    if not specs:
        if require_lora:
            fail("H3 Image 要求注入 LoRA，但 loras 为空",
                 fix="传入 loras=[{'name': '<your-h3-image-lora>.safetensors', 'strength': 0.85}]，"
                     "或显式 require_lora=False 做裸底模对照")
        return []
    check_lora_family(specs, "h3_image")
    return specs


def _resolve_image_size(size: Any, asset_kind: str, sizes: dict, min_mp_map: dict,
                        min_mp: Any, max_mp: float | None, *, label: str) -> dict:
    merged_sizes = dict(H3_IMAGE_SIZES)
    merged_sizes.update(sizes or {})
    merged_min = dict(H3_IMAGE_MIN_MP)
    merged_min.update(min_mp_map or {})
    if size is None:
        if asset_kind not in merged_sizes:
            fail("未知 asset_kind=%r；可用 %s" % (asset_kind, sorted(merged_sizes)))
        size = merged_sizes[asset_kind]
    w, h = validate_size(size, multiple=32, label=label)
    if isinstance(min_mp, dict):
        threshold = float(min_mp.get(asset_kind, merged_min.get(asset_kind, 4.0)))
    elif min_mp is not None:
        threshold = float(min_mp)
    else:
        threshold = float(merged_min.get(asset_kind, 4.0))
    info = validate_mp((w, h), min_mp=threshold, max_mp=max_mp, label=label)
    info["asset_kind"] = asset_kind
    info["size"] = [w, h]
    return info


def build_h3_image_t2i(prompt: str, *, seed: int | None = DEFAULT_SEED,
                       size: tuple[int, int] | None = None,
                       asset_kind: str = "portrait",
                       sizes: dict | None = None, min_mp: Any = None,
                       min_mp_map: dict | None = None, max_mp: float | None = 20.0,
                       base: str = H3_IMAGE_BASE, clip: str = H3_IMAGE_CLIP,
                       clip_type: str = "minimax", vae: str = H3_IMAGE_VAE,
                       loras: Iterable[Any] | None = None, steps: int = 6,
                       cfg: float = 1.0, sampler: str = "euler", scheduler: str = "simple",
                       filename_prefix: str = "image/h3img_t2i", negative: str = "",
                       pe: bool = False, require_lora: bool = False,
                       engine: str = "h3img_t2i", toolchain: str = "comfy",
                       quality_profile: str = "production",
                       allowed_steps: Iterable[int] = (6,),
                       validate: bool = True) -> tuple[dict, dict]:
    """Build the H3 Image t2i graph (``minimax_h3_image`` family)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    if pe:
        fail("H3 Image 的 PE（提示词扩写器）必须关闭（不接 p-h3-image_prompt_upsampler）")
    if "minimax_h3_image" not in str(base).lower():
        fail("h3_image_t2i 默认分支需要 minimax_h3_image 底模；p-h3 请用 build_ph3_image_t2i / base_kind='ph3'")
    if "minimax" not in str(clip_type).lower():
        fail("H3 Image CLIPLoader type 必须为 minimax，收到 %r" % (clip_type,))
    if "qwen3vl_32b" not in str(clip).lower() and "minimax_h3" not in str(clip).lower():
        fail("H3 Image 需要 H3 32B CLIP（qwen3vl_32b_minimax_h3_nvfp4_awq），收到 %s" % clip,
             fix="不要混 p-h3 4B TE 或 qwen3vl_8b")
    if "minimax_h3_image_vae" not in str(vae).lower():
        fail("H3 Image 需要 minimax_h3_image_vae_fp16，收到 %s" % vae)

    steps = validate_steps(steps, allowed=allowed_steps, label="h3_image.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3_image.cfg")
    sampler = validate_choice(sampler, ("euler",), label="h3_image.sampler")
    scheduler = validate_choice(scheduler, ("simple",), label="h3_image.scheduler")
    lora_specs = _image_lora_specs(loras, require_lora=require_lora)
    size_info = _resolve_image_size(size, asset_kind, sizes or {}, min_mp_map or {},
                                    min_mp, max_mp, label="h3_image.size")
    w, h = size_info["size"]

    warnings: list[str] = []
    if negative and negative.strip():
        warnings.append("H3 Image cfg=1：负向不生效（ConditioningZeroOut 占位）；约束请写进正向 prompt（C12）")
    if size_info["megapixels"] > 1.05 and asset_kind == "portrait":
        pass  # 4MP portrait is expected; no warning
    if size_info["megapixels"] < 2.0:
        warnings.append("H3 Image 分辨率 %.2fMP 偏低（keyframe 下限 2.09MP；portrait 目标 4MP）"
                        % size_info["megapixels"])

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    add_node(graph, "conditioning", "MiniMaxH3ImageConditioning",
             clip=link("clip"), vae=link("vae"), prompt=prompt, width=w, height=h)
    add_node(graph, "negative_zero", "ConditioningZeroOut", conditioning=link("conditioning", 0))
    add_node(graph, "sampler", "KSampler",
             model=model_ref, positive=link("conditioning", 0),
             negative=link("negative_zero"), latent_image=link("conditioning", 1),
             seed=seed, steps=steps, cfg=cfg, sampler_name=sampler,
             scheduler=scheduler, denoise=1.0)
    add_image_output(graph, latent_ref=link("sampler"), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="h3_image_t2i", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, pe=False, asset_kind=asset_kind,
        min_mp=size_info["min_mp"], megapixels=size_info["megapixels"],
        lora_ids=lora_ids, latent_source="MiniMaxH3ImageConditioning[1]",
        conditioning_output="MiniMaxH3ImageConditioning[0]",
        requires_lora=True, base_model_family="minimax_h3_image",
    )
    return graph, meta


def build_ph3_image_t2i(prompt: str, *, seed: int | None = DEFAULT_SEED,
                        size: tuple[int, int] | None = None,
                        asset_kind: str = "square",
                        sizes: dict | None = None, min_mp: Any = None,
                        min_mp_map: dict | None = None, max_mp: float | None = 20.0,
                        base: str = PH3_IMAGE_BASE, clip: str = PH3_IMAGE_CLIP,
                        clip_type: str = "minimax", vae: str = PH3_IMAGE_VAE,
                        loras: Iterable[Any] | None = None, steps: int = 8,
                        sampler: str = "euler", scheduler: str | None = None,
                        filename_prefix: str = "image/ph3_image",
                        negative: str = "", pe: bool = False,
                        require_lora: bool = False, engine: str = "ph3_t2i",
                        toolchain: str = "comfy", quality_profile: str = "production",
                        allowed_steps: Iterable[int] = (8,),
                        validate: bool = True) -> tuple[dict, dict]:
    """Build the p-h3-image candidate graph (8 steps, ManualSigmas, no cfg)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    if negative and negative.strip():
        fail("p-h3 没有负向插槽（BasicGuider 无 negative / 无 cfg），negative 必须为空",
             fix="把约束写进正向；负向只能走 minimax_h3_image 或 qwen/moss")
    if pe:
        fail("p-h3 的 PE（prompt upsampler）默认关闭；若启用请另建实验函数")
    base_l = str(base).lower()
    clip_l = str(clip).lower()
    vae_l = str(vae).lower()
    if "p-h3" not in base_l and "ph3" not in base_l:
        fail("ph3_image_t2i 需要 p-h3-image_w4a8 底模，收到 %s" % base)
    if "p-h3" not in clip_l and "ph3" not in clip_l:
        fail("p-h3 必须配 p-h3 4B TE（p-h3-image_text_encoder_w4a8），不得混 32B H3 TE：%s" % clip)
    if "qwen3vl_32b" in clip_l or "minimax_h3" in clip_l:
        fail("p-h3 不得混 32B H3 TE：%s" % clip)
    if "p-h3" not in vae_l and "ph3" not in vae_l:
        fail("p-h3 必须配 p-h3 独立 VAE（p-h3-image_vae_int8_convrot），与 H3-Image VAE 不通用：%s" % vae)
    ct_in = str(clip_type or "").strip().lower()
    if ct_in not in ("", "minimax", "ph3_image", "p-h3_image", "p_h3_image"):
        fail("p-h3 CLIPLoader type 必须为 minimax（registry 的 ph3_image 别名映射到 minimax），收到 %r"
             % (clip_type,))
    loader_clip_type = "minimax"
    sched_in = str(scheduler or "manual_sigmas").strip().lower()
    if sched_in not in ("simple", "manual_sigmas"):
        fail("p-h3 采样走 ManualSigmas（9 点），scheduler 只能是 manual_sigmas/simple，收到 %r" % (scheduler,))

    steps = validate_steps(steps, allowed=allowed_steps, label="ph3.steps")
    sampler = validate_choice(sampler, ("euler",), label="ph3.sampler")
    lora_specs = _image_lora_specs(loras, require_lora=require_lora)
    size_info = _resolve_image_size(size, asset_kind, {**PH3_SIZES, **(sizes or {})},
                                    {**PH3_MIN_MP, **(min_mp_map or {})},
                                    min_mp, max_mp, label="ph3.size")
    w, h = size_info["size"]

    warnings: list[str] = [
        "p-h3-image 仅 candidate/alt_unet（画风易跑偏，不进正式链）；先 1–3 张 pilot",
        "p-h3 无 cfg/负向（BasicGuider）；约束只能写进正向；shift 用 MiniMaxH3SigmaShift(1,1)",
    ]

    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=loader_clip_type, device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)
    # Live p-h3 workflow: MiniMaxH3SigmaShift(1.0, 1.0) (ModelSamplingMiniMaxH3 not on 8188)
    add_node(graph, "shift", "MiniMaxH3SigmaShift", model=model_ref,
             shift_video=1.0, shift_audio=1.0)
    add_node(graph, "conditioning", "PH3ImageConditioning",
             clip=link("clip"), vae=link("vae"), prompt=prompt, width=w, height=h)
    add_node(graph, "guider", "BasicGuider", model=link("shift"),
             conditioning=link("conditioning", 0))
    add_node(graph, "sigmas", "ManualSigmas", sigmas=PH3_MANUAL_SIGMAS)
    add_node(graph, "sampler_select", "KSamplerSelect", sampler_name=sampler)
    add_node(graph, "noise", "RandomNoise", noise_seed=seed)
    add_node(graph, "sampler", "SamplerCustomAdvanced",
             noise=link("noise"), guider=link("guider"),
             sampler=link("sampler_select"), sigmas=link("sigmas"),
             latent_image=link("conditioning", 1))
    add_image_output(graph, latent_ref=link("sampler", 0), vae_ref=link("vae"),
                     filename_prefix=filename_prefix, ids=("decode", "save_image"))
    if validate:
        assert_valid_graph(graph)

    meta = build_meta(
        builder="ph3_image_t2i", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type=loader_clip_type, vae=vae, loras=lora_specs,
        steps=steps, cfg=None, sampler=sampler, scheduler="manual_sigmas",
        shift=[1.0, 1.0], size=[w, h], seed=seed, accelerator_kind="none",
        quality_profile=quality_profile, negative="", negative_wired=False,
        warnings=warnings, pe=False, asset_kind=asset_kind,
        min_mp=size_info["min_mp"], megapixels=size_info["megapixels"],
        lora_ids=lora_ids, sigmas=PH3_MANUAL_SIGMAS,
        latent_source="PH3ImageConditioning[1]", conditioning_output="PH3ImageConditioning[0]",
        requires_lora=True, base_model_family="p_h3_image", status="candidate",
        clip_type_requested=clip_type,
    )
    return graph, meta


def build_h3_image(prompt: str, *, base_kind: str = "minimax", **kwargs: Any) -> tuple[dict, dict]:
    """Dispatch between ``minimax_h3_image`` (default) and ``ph3`` (candidate)."""
    kind = str(base_kind or "minimax").strip().lower()
    if kind in ("ph3", "p-h3", "p_h3", "p-h3-image", "p_h3_image"):
        return build_ph3_image_t2i(prompt, **kwargs)
    if kind in ("minimax", "minimax_h3_image", "h3", "default"):
        return build_h3_image_t2i(prompt, **kwargs)
    fail("未知 base_kind=%r（可用 minimax / ph3）" % (base_kind,))


__all__ = ["build_h3_image_t2i", "build_ph3_image_t2i", "build_h3_image",
           "REQUIRED_NODES", "PH3_REQUIRED_NODES"]
