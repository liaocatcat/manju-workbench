"""MiniMax H3 Image edit (img2img / multi-reference) builder — ``h3img_edit``.

Real wiring (verified against live ComfyUI 0.45.0 ``/object_info`` and the
official H3-Image edit workflows, no fabricated edit node):

* There is **no separate H3-Image edit node** on 8188.  The edit track is the
  same ``MiniMaxH3ImageConditioning`` node with its ``images`` autogrow slots
  wired: ``images.image_1`` = the picture to edit (``<Picture 1>``),
  ``images.image_2`` … = additional references (``<Picture 2>`` …).
  Node tooltip: *"Reference picture, <Picture n> in the prompt; image_1 is the
  picture to edit."*
* Evidence:
  - live ``/object_info`` (ComfyUI 0.45.0): ``MiniMaxH3ImageConditioning``
    optional ``images`` = ``COMFY_AUTOGROW_V3`` prefix ``image_`` min 0 max 100;
  - official workflows ``MiniMax-H3-Image_LowVRAM_edit.json`` (LoadImage →
    ``images.image_1``) and ``MiniMax-H3-Image_OutfitPose_edit.json`` (2 images);
  - prior real runs (LoadImage → ``images.image_1/image_2``,
    6 steps/cfg1/euler/simple).
* p-h3 edit (``PH3ImageConditioning``) is **banned** by project rule
  (keyframes edit only qwen_edit / h3img_edit on the minimax_h3_image base +
  32B TE), so a p-h3 base/clip/vae is rejected here.

Wiring::

    UNETLoader(minimax_h3_image_pruned_w4a8) → [optional LoRA chain] → KSampler
    CLIPLoader(qwen3vl_32b_minimax_h3_nvfp4_awq, type=minimax) + VAELoader(minimax_h3_image_vae_fp16)
    LoadImage ×N → MiniMaxH3ImageConditioning(clip, vae, prompt, width, height,
        images.image_1 … images.image_N) → positive[0] / latent[1]
    ConditioningZeroOut(conditioning[0]) → negative
    KSampler(6 steps / cfg 1.0 / euler / simple / denoise 1.0) → VAEDecode → SaveImage

Rules (``prompt_formats/h3image.json`` edit mode):

* prompt MUST name ``<Picture 1>`` (H3-EDIT-PIC) — plain
  ``MiniMaxH3ImageConditioning`` does not auto-prepend ``Edit <Picture 1>.``;
* ``image_1`` is the edit target; reference order reversed has hung >9 min
  (H3-EDIT failure mode) — keep ``refs[0]`` as the base picture;
* refs 1–9 (node max); practical ≤4 (1 scene board + ≤3 character refs) →
  warning above 4; 2 refs at 1088×1920 has a >9 min hang risk → 240s watchdog;
* PE off (PE turned 752s edit into a diluted caption); cfg=1.0 → negative is
  dead (``ConditioningZeroOut``); denoise MUST be 1.0 (<1.0 shatters the image);
* 32-multiple size; explicit size checked against per-asset ``min_mp``
  (keyframe ≥2.09MP); ``size=None`` → ``width=0, height=0`` so the node uses
  image_1's scaled size (node: "0 uses the width of image_1…").
"""
from __future__ import annotations

import re
from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, H3_IMAGE_BASE, H3_IMAGE_CLIP, H3_IMAGE_MIN_MP, H3_IMAGE_SIZES,
    H3_IMAGE_VAE,
    add_image_output, add_load_images, add_node, assert_valid_graph, build_meta,
    build_model_chain, check_lora_family, fail, link, norm_loras, require_prompt,
    require_seed, validate_cfg, validate_choice, validate_mp, validate_picture_refs,
    validate_refs, validate_size, validate_steps,
)
from .h3_single_video import normalize_image_path

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly", "LoadImage",
    "MiniMaxH3ImageConditioning", "ConditioningZeroOut", "KSampler",
    "VAEDecode", "SaveImage",
]
OPTIONAL_NODES = ["ImageHistogramMatch+"]  # workflow node ④, bypassed in API graph

EDIT_STEPS = (6,)
EDIT_MAX_REFS = 9
EDIT_WARN_REFS = 4
DEFAULT_WATCHDOG_SECONDS = 240
_BASE_ROLES = ("scene_board", "character_sheet")

# H3-EDIT-OLD-TAG: old reference syntaxes that confuse the edit model.
_OLD_TAG_RE = re.compile(r"<image\s*\d+>|\bimage_\d+\b|\b图\s*\d+", re.I)
# H3-EDIT-KEEP: a retain/keep clause is what stops the model from re-creating people.
_KEEP_RE = re.compile(r"保留|保持|不变|keep|unchanged|preserve", re.I)


def _image_paths(refs: Any, *, max_refs: int) -> list[str]:
    """Normalise ``refs`` (str / dict / list) preserving order; empty → fail."""
    if refs is None:
        fail("h3img_edit 至少需要 1 张参考图（refs[0] = image_1 = 被编辑图 / <Picture 1>）",
             fix="传 refs=[base_image, ...]（image_1 固定为被编辑图；参考图顺序反置实测挂死）")
    raw = refs if isinstance(refs, (list, tuple)) else [refs]
    paths: list[str] = []
    for i, item in enumerate(raw):
        p = normalize_image_path(item, label="refs[%d]" % i)
        if not p:
            fail("refs[%d] 为空路径：%r" % (i, item))
        paths.append(p)
    if not paths:
        fail("h3img_edit 至少需要 1 张参考图（refs[0] = image_1 = 被编辑图 / <Picture 1>）")
    return validate_refs(paths, min_refs=1, max_refs=int(max_refs), label="h3img_edit.refs")


def _resolve_edit_size(size: Any, asset_kind: str, *, sizes: dict | None, min_mp: Any,
                       min_mp_map: dict | None, max_mp: float | None) -> dict:
    """Validate explicit size (32-multiple, per-asset ``min_mp``) or allow 0×0."""
    warnings: list[str] = []
    merged_sizes = dict(H3_IMAGE_SIZES)
    merged_sizes.update(sizes or {})
    merged_min = dict(H3_IMAGE_MIN_MP)
    merged_min.update(min_mp_map or {})
    if asset_kind not in merged_sizes and asset_kind not in merged_min:
        fail("未知 asset_kind=%r（可用 %s；H3 Image 分资产 min_mp：portrait 4.0 / fourview 2.36 / keyframe 2.09）"
             % (asset_kind, sorted(set(merged_sizes) | set(merged_min))))
    if size is None:
        return {"size": [0, 0], "size_source": "image_1", "min_mp": None,
                "megapixels": None, "warnings": warnings}
    w, h = validate_size(size, multiple=32, label="h3img_edit.size")
    if isinstance(min_mp, dict):
        threshold = float(min_mp.get(asset_kind, merged_min.get(asset_kind, 2.09)))
    elif min_mp is not None:
        threshold = float(min_mp)
    else:
        threshold = float(merged_min.get(asset_kind, 2.09))
    info = validate_mp((w, h), min_mp=threshold, max_mp=max_mp, label="h3img_edit.size")
    mp = info["megapixels"]
    if mp < 4.0:
        warnings.append("H3 图像官方编辑轨建议 4MP（4–20MP 有效）；当前 %d×%d=%.2fMP 低于 4MP"
                        "（按 asset_kind=%s 的 C10 下限 %.2fMP 放行，画质可能降 1–2 档）"
                        % (w, h, mp, asset_kind, threshold))
    return {"size": [w, h], "size_source": "explicit", "min_mp": threshold,
            "megapixels": mp, "warnings": warnings}


def build_h3_image_edit(prompt: str, *, refs: Any, seed: int | None = DEFAULT_SEED,
                        size: tuple[int, int] | None = None,
                        asset_kind: str = "keyframe",
                        sizes: dict | None = None, min_mp: Any = None,
                        min_mp_map: dict | None = None, max_mp: float | None = 20.0,
                        base: str = H3_IMAGE_BASE, clip: str = H3_IMAGE_CLIP,
                        clip_type: str = "minimax", vae: str = H3_IMAGE_VAE,
                        loras: Iterable[Any] | None = None,
                        steps: int = 6, cfg: float = 1.0,
                        sampler: str = "euler", scheduler: str = "simple",
                        denoise: float = 1.0,
                        filename_prefix: str = "image/h3img_edit",
                        negative: str = "", pe: bool = False,
                        require_lora: bool = False, require_picture1: bool = True,
                        max_refs: int = EDIT_MAX_REFS, warn_refs: int = EDIT_WARN_REFS,
                        base_role: str | None = None,
                        watchdog_seconds: int = DEFAULT_WATCHDOG_SECONDS,
                        allowed_steps: Iterable[int] | None = EDIT_STEPS,
                        quality_profile: str = "production",
                        engine: str = "h3img_edit", toolchain: str = "comfy",
                        validate: bool = True) -> tuple[dict, dict]:
    """Build the H3 Image edit graph (``MiniMaxH3ImageConditioning`` + image slots).

    Returns ``(graph, meta)``; ``meta["edit_mode"]="h3img_edit"`` and
    ``meta["edit_node"]="MiniMaxH3ImageConditioning.images.image_N"`` record the
    real wiring.  Raises :class:`GraphValidationError` on rule violations
    (missing ``<Picture 1>``, p-h3 base, denoise<1, non-32 size, bad LoRA…).
    """
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    if toolchain != "comfy":
        fail("h3img_edit 仅 ComfyUI 路径（tela 不支持 H3 图像编辑）")
    if pe:
        fail("H3 编辑轨 PE 必须关闭（H3-EDIT failure mode：PE 开着 752s 且稀释指令）")
    base_l = str(base or "").lower()
    clip_l = str(clip or "").lower()
    vae_l = str(vae or "").lower()
    if "p-h3" in base_l or "ph3" in base_l:
        fail("C23/P3-EDIT-BAN：p-h3 编辑轨禁用（本项目编辑轨只在 h3img_edit[miniMax] 与 qwen_edit 之间选）；"
             "收到 base=%s" % base,
             fix="h3img_edit 用 minimax_h3_image_pruned_w4a8 + qwen3vl_32b_minimax_h3_nvfp4_awq + "
                 "minimax_h3_image_vae_fp16；p-h3 只作 t2i candidate")
    if "minimax_h3_image" not in base_l:
        fail("h3img_edit 底模必须是 minimax_h3_image_pruned_w4a8（H3 Image），收到 %s" % base)
    if "p-h3" in clip_l or "ph3" in clip_l:
        fail("h3img_edit 不得混 p-h3 4B TE；需 qwen3vl_32b_minimax_h3_nvfp4_awq，收到 %s" % clip)
    if "qwen3vl_32b" not in clip_l or "minimax_h3" not in clip_l:
        fail("h3img_edit 需要 H3 32B CLIP（qwen3vl_32b_minimax_h3_nvfp4_awq），收到 %s" % clip)
    if str(clip_type or "").lower() != "minimax":
        fail("h3img_edit CLIPLoader type 必须为 minimax，收到 %r" % (clip_type,))
    if "minimax_h3_image_vae" not in vae_l:
        fail("h3img_edit 需要 minimax_h3_image_vae_fp16（编辑时必须接 VAE 才把参考图锚成 reference latents），"
             "收到 %s" % vae)

    # LoRAs are recipe-driven; no private LoRA is attached implicitly.
    lora_specs = norm_loras(loras) if loras is not None else []
    if not lora_specs:
        if require_lora:
            fail("H3 Image 编辑要求注入 LoRA，但 loras 为空",
                 fix="传入 loras=[{'name': '<your-h3-image-lora>.safetensors', 'strength': 0.85}]，"
                     "或显式 require_lora=False 做裸底模对照")
        lora_specs = []
    else:
        check_lora_family(lora_specs, "h3_image")

    steps = validate_steps(steps, allowed=allowed_steps, label="h3img_edit.steps")
    cfg = validate_cfg(cfg, allowed=(1.0,), label="h3img_edit.cfg")
    sampler = validate_choice(sampler, ("euler",), label="h3img_edit.sampler")
    scheduler = validate_choice(scheduler, ("simple",), label="h3img_edit.scheduler")
    if isinstance(denoise, bool) or not isinstance(denoise, (int, float)):
        fail("h3img_edit.denoise 必须是数字：%r" % (denoise,))
    if abs(float(denoise) - 1.0) > 1e-9:
        fail("H3 图像编辑 denoise 必须恒为 1.0，收到 %s（实测降到 0.6 会把画面炸成碎片；"
             "H3 编辑不是 img2img 强度模型，latent 由条件节点给）" % denoise,
             fix="denoise=1.0；编辑强度靠指令与参考图，不靠降噪")

    ref_paths = _image_paths(refs, max_refs=max_refs)
    warnings: list[str] = []
    if len(ref_paths) > int(warn_refs):
        warnings.append("参考图 %d 张 >%d：耗时失控风险（第 43/53 条：单图 ~75s；≤4 张=1 场景板+≤3 角色；"
                        "2 图 1088×1920 实测 >9 分钟不出图）" % (len(ref_paths), int(warn_refs)))

    size_info = _resolve_edit_size(size, asset_kind, sizes=sizes, min_mp=min_mp,
                                   min_mp_map=min_mp_map, max_mp=max_mp)
    w, h = size_info["size"]
    warnings.extend(size_info["warnings"])

    # ---- prompt / <Picture N> rules (H3-EDIT-PIC / OLD-TAG / KEEP)
    pinfo = validate_picture_refs(prompt, len(ref_paths))
    warnings.extend(pinfo["warnings"])
    if require_picture1 and 1 not in pinfo["tags"]:
        fail("编辑指令没有点名被编辑的图（缺 <Picture 1>；H3-EDIT-PIC）。plain MiniMaxH3ImageConditioning "
             "不会自动加 Edit <Picture 1>. 前缀，不点名模型不知道改哪张；image_1=被编辑图",
             fix="在 prompt 里写 <Picture 1>（被编辑图）、<Picture 2>… 指代其余参考图；"
                 "不要用 <image1>/image_1/图1（那是 qwen/moss 旧写法）")
    if _OLD_TAG_RE.search(prompt or ""):
        warnings.append("H3 图像编辑只认 <Picture N>；正文出现 <imageN>/image_N/图N 旧写法（H3-EDIT-OLD-TAG），"
                        "会被当正文描述")
    if not _KEEP_RE.search(prompt or ""):
        warnings.append("编辑指令未写保留清单（H3-EDIT-KEEP：保留/保持/不变/keep/unchanged/preserve）；"
                        "不逐项照图写保留，人物会被按文字重造（SWEEP8188：脸 2/5 vs 3/5、衣 2/5 vs 4.5/5）")
    if base_role is not None:
        base_role = validate_choice(base_role, _BASE_ROLES, label="h3img_edit.base_role")
    if int(watchdog_seconds) <= 0:
        fail("watchdog_seconds 必须 > 0：%r" % (watchdog_seconds,))

    negative = negative if isinstance(negative, str) else str(negative or "")
    if negative.strip():
        warnings.append("H3 编辑 cfg=1.0 负向不生效（H3-EDIT-NEG：无负向插槽，官方用 ConditioningZeroOut 占位）；"
                        "约束写进正向，不要写否定句")
    warnings.append("H3 图像编辑真实接线：MiniMaxH3ImageConditioning.images.image_1…N（image_1=被编辑图；"
                    "无独立 edit 节点）；与官方 LowVRAM/OutfitPose edit 工作流同构")
    if len(ref_paths) >= 2:
        warnings.append("多参考编辑：2 图（1088×1920）实测 >9 分钟不出图风险 → %ds 看门狗；"
                        "image_1 固定为被编辑图，顺序反置实测挂死 9.6 分钟" % int(watchdog_seconds))

    # ---- graph
    graph: dict = {}
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type="minimax", device="default")
    add_node(graph, "vae", "VAELoader", vae_name=vae)
    model_ref, lora_ids = build_model_chain(graph, "unet", lora_specs)

    ref_ids = add_load_images(graph, ref_paths, prefix="ref")
    cond_inputs: dict[str, Any] = {
        "clip": link("clip"), "vae": link("vae"), "prompt": prompt,
        "width": int(w), "height": int(h),
    }
    for i, rid in enumerate(ref_ids, 1):
        cond_inputs["images.image_%d" % i] = link(rid)
    add_node(graph, "conditioning", "MiniMaxH3ImageConditioning", **cond_inputs)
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
        builder="h3_image_edit", engine=engine, toolchain=toolchain,
        base=base, clip=clip, clip_type="minimax", vae=vae, loras=lora_specs,
        steps=steps, cfg=cfg, sampler=sampler, scheduler=scheduler,
        denoise=1.0, size=[w, h], size_source=size_info["size_source"],
        seed=seed, accelerator_kind="none", quality_profile=quality_profile,
        negative="", negative_wired=False, warnings=warnings, pe=False,
        lora_ids=lora_ids, refs=ref_paths, ref_count=len(ref_paths),
        edit_target="ref_1 (images.image_1)",
        picture_tags=pinfo["tags"], picture_mapping=pinfo["mapping"],
        edit_mode="h3img_edit",
        edit_node="MiniMaxH3ImageConditioning.images.image_N",
        latent_source="MiniMaxH3ImageConditioning[1]",
        conditioning_output="MiniMaxH3ImageConditioning[0]",
        asset_kind=asset_kind, min_mp=size_info["min_mp"],
        megapixels=size_info["megapixels"], base_role=base_role,
        watchdog_seconds=int(watchdog_seconds),
        watchdog_note="2 图（1088×1920）实测 >9 分钟不出图风险；image_1 固定为被编辑图；单任务 %ds 看门狗"
                      % int(watchdog_seconds),
        status="candidate",
        notes=("H3 Image 编辑轨无独立节点：真实接线 = MiniMaxH3ImageConditioning + "
               "images.image_1…N（image_1=被编辑图）+ ConditioningZeroOut + KSampler(6/cfg1/euler/simple/"
               "denoise1.0)；PE 关；p-h3 编辑禁用；可选 ImageHistogramMatch+ 旁路未进 API 图。"),
    )
    return graph, meta


# short alias (BUILDERS registers both h3img_edit / h3_image_edit)
build_h3img_edit = build_h3_image_edit

__all__ = [
    "build_h3_image_edit", "build_h3img_edit", "REQUIRED_NODES", "OPTIONAL_NODES",
    "EDIT_STEPS", "EDIT_MAX_REFS", "EDIT_WARN_REFS", "DEFAULT_WATCHDOG_SECONDS",
]
