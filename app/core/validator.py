"""Compatibility / quality validator (v2 §5.7, C01–C25 executable subset).

Returns structured errors/warns.  Hard errors (C01/C02/C03/C04/C06/C07/C08/C09/
C10/C12/C13/C14/C18/C23) are not forceable; warnings (C05/C11/C16/C17/C22 and
non-blocking C12/C04) can be acknowledged via ``ack_warnings``.  Prompt/action/
asset gates (C20/C21/C24/C25) run at their own stages.
"""
from __future__ import annotations

import math
from typing import Any

from app.core.profiles import (
    ACTION_DEFAULT_MAX_SEC,
    ACTION_EXTENDED_MAX_SEC,
    DEFAULT_VIDEO_MAX_SEC,
    MAX_VIDEO_FRAMES,
    MIN_VIDEO_MP,
    PROFILES,
)
from app.registry.loader import Registry

HARD_CODES = {"C01", "C02", "C03", "C04", "C06", "C07", "C08", "C09", "C10",
              "C12", "C13", "C14", "C18", "C23"}
ACK_CODES = {"C05", "C11", "C16", "C17", "C22"}

# --------------------------------------------------------------------- tokens
# Generic compliance signals.  18+/restricted LoRAs are detected from registry
# metadata (``group == "restricted"``) or generic name tokens; no private model or
# LoRA filenames are hard-coded here.
_RESTRICTED_TOKENS = ("restricted", "explicit", "erotic")
_ACCEL_BASE_TOKENS = ("turbo", "fast", "8turbo", "8step", "merge")
_ACCEL_KINDS = {"turbo", "fast", "8turbo", "8step", "merged_turbo"}
_ACTION_LORA_TOKENS = ("combat", "motion_repair", "motionrepair", "speed_slider",
                       "speed-slider", "spatial_physics", "action_logic")
_H3_VIDEO_LORA_TOKENS = ("h3_combat", "motion_repair", "motionrepair", "speed_slider",
                         "speed-slider", "spatial_physics", "pika_h3_flex",
                         "minimax_h3_ref2v", "minimax_h3_fl2v", "h3_r2anime",
                         "minimax_h3_lms", "action_logic", "h3_video", "h3-video",
                         "minimax_h3_video")
_QWEN_IMAGE_LORA_TOKENS = ("qwen21", "qwen2", "qwen-image", "qwen_image",
                           "qwen3vl_8b", "posestudio", "pose_studio", "viggle")
_H3_IMAGE_LORA_TOKENS = ("h3-image", "h3_image", "h3img", "minimax-h3-image",
                         "minimax_h3_image")


def _err(code: str, message: str, fix: str, *, source: str = "", level: str = "error",
         blocking: bool = True, forceable: bool = False, ackable: bool = False,
         extra: dict | None = None) -> dict:
    item = {
        "code": code, "rule_id": code, "level": level, "blocking": blocking,
        "forceable": forceable, "ackable": ackable, "message": message,
        "fix": fix, "source": source or f"v2 §5.7 {code}",
    }
    if extra:
        item.update(extra)
    return item


def _warn(code: str, message: str, fix: str, *, ackable: bool = True, extra: dict | None = None) -> dict:
    return _err(code, message, fix, level="warn", blocking=False, forceable=True,
                ackable=ackable, extra=extra)


def _loras(block: dict | None) -> list[dict]:
    out = []
    for lora in (block or {}).get("loras") or []:
        if isinstance(lora, dict):
            out.append(lora)
        elif isinstance(lora, str):
            out.append({"name": lora, "strength": 1.0})
    return out


def _lora_names(block: dict | None) -> list[str]:
    return [str(x.get("name") or "") for x in _loras(block)]


def _strength(block: dict | None, token: str) -> float:
    for lora in _loras(block):
        if token in str(lora.get("name") or "").lower():
            try:
                return float(lora.get("strength", 1.0))
            except (TypeError, ValueError):
                return 1.0
    return 0.0


def _has_any(names: list[str], tokens: tuple[str, ...]) -> bool:
    joined = " ".join(names).lower()
    return any(tok.lower() in joined for tok in tokens)


def _lora_is_restricted(lora: dict) -> bool:
    """True when a LoRA is explicitly tagged ``group=restricted`` or uses a generic
    18+/restricted token in its filename."""
    if str(lora.get("group") or "").strip().lower() == "restricted":
        return True
    name = str(lora.get("name") or "").lower()
    return any(tok in name for tok in _RESTRICTED_TOKENS)


def _restricted_lora_names(block: dict | None) -> list[str]:
    return [str(x.get("name") or "") for x in _loras(block) if _lora_is_restricted(x)]


def _has_restricted_loras(block: dict | None) -> bool:
    return bool(_restricted_lora_names(block))


def _mp(size: Any) -> float | None:
    try:
        w, h = int(size[0]), int(size[1])
    except Exception:  # noqa: BLE001
        return None
    return w * h / 1_000_000.0


def _base_family(name: str | None, kind: str) -> str:
    n = str(name or "").lower()
    if not n:
        return "unknown"
    if kind == "video":
        # An image base passed in as video is reported as ``h3_image`` so the
        # caller can flag the misuse instead of treating it as an H3 video base.
        if any(t in n for t in ("minimax_h3_image", "h3_image", "h3-image", "p-h3", "ph3")):
            return "h3_image"
        if any(t in n for t in ("minimax_h3", "h3_video", "h3-video", "ref2va", "fl2va",
                                "i2va", "t2va", "h3_ref2v", "h3_fl2v", "merge", "turbo",
                                "fast", "8step", "8turbo")):
            return "h3"
        return "unknown"
    if any(t in n for t in ("minimax_h3_image", "h3_image", "h3-image", "p-h3", "ph3")):
        return "h3_image"
    if "moss" in n:
        return "moss"
    if any(t in n for t in ("flux-2-klein", "flux2", "flux-2")):
        return "flux2"
    if any(t in n for t in ("zimage", "z-image")):
        return "zimage"
    if "qwen" in n:
        return "qwen"
    return "unknown"


def _is_pika(block: dict | None) -> bool:
    names = _lora_names(block)
    if _has_any(names, ("pika",)):
        return True
    acc = str((block or {}).get("accelerator") or (block or {}).get("accelerator_kind") or "").lower()
    return "pika" in acc


def _is_accel_base(base: str | None, block: dict | None) -> bool:
    n = str(base or "").lower()
    acc = str((block or {}).get("accelerator_kind") or "").lower()
    if acc in _ACCEL_KINDS:
        return True
    return any(tok in n for tok in _ACCEL_BASE_TOKENS)


def _check_model(reg: Registry, name: str | None, where: str, errors: list, warns: list,
                 *, required: bool = True) -> None:
    if not name:
        return
    m = reg.model(name)
    if not m:
        msg = f"{where} 引用了 models_manual 未登记的模型：{name}"
        (warns if not required else errors).append(
            _err("C08", msg, "刷新模型清单/在 models_manual 登记该模型；或换用已登记 recipe",
                 extra={"model": name}) if required else _warn("C08", msg, "登记模型/刷新模型清单", extra={"model": name})
        )
        return
    if m.get("available") is False or m.get("status") in ("missing", "deprecated"):
        errors.append(_err("C08", f"{where} 的模型不可用（{m.get('status') or 'missing'}）：{name}",
                           "换用可用 recipe 或补齐权重（mw_models_refresh / doctor 查看缺件）",
                           extra={"model": name}))
    elif m.get("status") in ("candidate", "reference"):
        warns.append(_warn("C16", f"{where} 使用了 {m.get('status')} 模型：{name}",
                           "先小样 pilot 再批量", extra={"model": name}))


def validate_plan(reg: Registry, plan: dict, *, project: dict | None = None,
                  segment: dict | None = None, adult_consent: bool | None = None) -> dict:
    """Validate an effective plan.  Returns {ok, errors, warns, needs_adult_consent}."""
    errors: list[dict] = []
    warns: list[dict] = []
    project = project or {}
    segment = segment or {}

    image = plan.get("image") or {}
    video = plan.get("video") or {}
    keyframe = plan.get("keyframe") or {}
    finish = plan.get("finish") or {}

    profile = str(plan.get("profile") or "")
    content_rating = str(plan.get("content_rating") or "sfw")
    style_id = str(plan.get("style") or "")
    style = reg.style(style_id) or {}
    motion = str(plan.get("motion") or "dialogue")
    toolchain = str(plan.get("toolchain") or "comfy")
    quality_profile = str(plan.get("quality_profile") or "production")

    # ---------- recipe presence / status
    for kind, rid in (("image", plan.get("image_recipe")), ("video", plan.get("video_recipe")),
                      ("keyframe", plan.get("keyframe_recipe")), ("finish", plan.get("finish_recipe"))):
        if not rid:
            if kind in ("image", "video"):
                errors.append(_err("C16", f"未选择 {kind} recipe", "在项目默认/段覆盖中指定 recipe"))
            continue
        recipe = reg.recipe(rid)
        if not recipe:
            errors.append(_err("C16", f"{kind} recipe 不存在：{rid}", "检查 registry/_aliases 或改选有效 recipe"))
            continue
        status = recipe.get("status")
        if status == "missing":
            errors.append(_err("C16", f"{kind} recipe 状态为 missing：{rid}", "补齐模型/节点或换用可用 recipe"))
        elif status in ("candidate", "reference"):
            warns.append(_warn("C16", f"{kind} recipe 为 {status}（未实测/参考）：{rid}",
                               "先小样 pilot；不要当已验证批量"))

    # ---------- C01 Pika vs accelerated base / LoRA
    v_base = video.get("base")
    v_loras = _lora_names(video)
    pika = _is_pika(video)
    accel_base = _is_accel_base(v_base, video)
    # tela's code-defined "intimate" profile intentionally stacks Merge + Pika
    # in its own LoRA stack, so the ComfyUI exclusivity rule only applies to comfy.
    if pika and (accel_base or _has_any(v_loras, ("turbo", "8step", "8turbo", "fast"))) \
            and toolchain != "tela":
        errors.append(_err(
            "C01",
            f"Pika 与加速底模/加速 LoRA 同挂：base={v_base} loras={v_loras}",
            "去掉 Pika，或改用非加速底模；turbo/fast/merge/8step 等加速底模与加速 LoRA 不配 Pika",
        ))
    if video.get("accelerator_kind") == "pika" and not pika:
        warns.append(_warn("C01", "accelerator_kind=pika 但 loras 里没有 pika LoRA", "补齐 LoRA 或改 accelerator_kind"))

    # ---------- C02 steps
    steps = int(video.get("steps") or 0)
    required = 0
    for lname in v_loras:
        low = lname.lower()
        if "8step" in low or "8-step" in low or "pdd_acc_8step" in low:
            required = max(required, 8)
        if "4step" in low or "4-step" in low:
            required = max(required, 4)
    if required and steps < required:
        errors.append(_err("C02", f"视频步数 {steps} 小于加速 LoRA 声明步数 {required}",
                           f"steps 提到 ≥{required}，或去掉该加速 LoRA"))
    if pika:
        mode = str(video.get("accelerator_mode") or "").lower()
        sampler = str(video.get("sampler") or "").lower()
        if sampler == "lcm" and steps < 6:
            errors.append(_err("C02", f"Pika lcm 档步数 {steps} < 6", "lcm 6 步 + ManualSigmas 7 点；显式 accelerator_mode=lcm6"))
        if sampler != "lcm" and steps < 8:
            warns.append(_warn("C02", f"Pika 非 lcm 档步数 {steps} < 8", "建议 ≥8 步；或显式走 lcm6"))

    # ---------- C03 / C10 video size
    v_size = video.get("size")
    v_mp = _mp(v_size)
    if v_mp is not None:
        if v_mp < MIN_VIDEO_MP - 1e-6 and quality_profile != "draft":
            errors.append(_err("C03", f"视频分辨率 {v_size} 仅 {v_mp:.2f}MP < 0.7MP", "升到 0.7MP（1152×640/640×1152）或标 quality_profile=draft 且不用于身份验收"))
        if v_mp > 1.05:
            warns.append(_warn("C10", f"视频分辨率 {v_size} 约 {v_mp:.2f}MP >1.0MP", "20GB 卡风险高；建议 0.7–1.0MP 或先 pilot"))
        try:
            w, h = int(v_size[0]), int(v_size[1])
            if w % 32 or h % 32:
                errors.append(_err("C10", f"视频尺寸 {w}×{h} 不是 32 倍数", "H3 要求 32 倍数（如 1152×640/1376×768）"))
        except Exception:  # noqa: BLE001
            errors.append(_err("C10", f"视频尺寸格式非法：{v_size}", "用 [width, height]"))

    # ---------- C04 action LoRA rules
    action_loras = [n for n in v_loras if any(t in n.lower() for t in _ACTION_LORA_TOKENS)]
    if len(action_loras) > 2:
        errors.append(_err("C04", f"动作 LoRA 超过 2 个：{action_loras}", "最多 2 个（如 Combat+MotionRepair 或 Speed+Combat）"))
    mr = _strength(video, "motion_repair")
    cb = _strength(video, "combat")
    if mr and cb and mr > cb + 1e-6:
        errors.append(_err("C04", f"Motion_Repair({mr}) 强度 > Combat({cb})", "Motion_Repair ≤ Combat"))
    if cb and not video.get("passes") and not _strength(video, "speed") and not _strength(video, "motion"):
        warns.append(_warn("C04", f"Combat({cb}) 单用且未配置二采", "建议二采（pass2 卸动作 LoRA）或叠 Speed/Motion；否则易崩脸"))
    speed = _strength(video, "speed")
    if speed and (speed < 5 or speed > 10) and motion in ("action", "high_dynamic"):
        warns.append(_warn("C04", f"Speed Slider 强度 {speed} 不在 5–10（战斗档）", "战斗档 5–10；普通 0–2"))
    if toolchain == "tela" and any(
            _lora_is_restricted(x) and "_tela" not in str(x.get("name") or "").lower()
            for x in _loras(video)):
        errors.append(_err("C07", "tela 路线挂了未剥离的18+ 向 LoRA",
                           "改用该 LoRA 的 *_tela 剥离版，或换用 SFW LoRA"))

    # ---------- C06 / C07 RefMod + tela
    refmod = video.get("refmod")
    refmod_on = refmod is True or str(refmod).lower() in ("true", "auto", "on")
    if refmod_on:
        if quality_profile != "production":
            errors.append(_err("C06", f"RefMod 只允许 production 档（当前 {quality_profile}）", "改 quality_profile=production；draft 禁用 RefMod"))
        if toolchain == "tela":
            errors.append(_err("C06", "tela 不支持 RefMod", "改用 ComfyUI 路线或关闭 RefMod"))
        if v_mp is not None and v_mp < MIN_VIDEO_MP - 1e-6:
            errors.append(_err("C06", f"RefMod 视频 {v_mp:.2f}MP < 0.7MP", "升到 ≥0.7MP"))
    if toolchain == "tela" and refmod_on:
        errors.append(_err("C07", "tela 与 RefMod 冲突", "二选一"))
    if toolchain not in ("comfy", "tela"):
        errors.append(_err("C18", f"未知工具链 {toolchain}", "可用：comfy / tela"))

    # ---------- C08 model availability + C09 family/architecture
    image_base = image.get("base")
    image_loras = _lora_names(image)
    video_base = video.get("base")
    if image_base:
        _check_model(reg, image_base, "image.base", errors, warns)
        _check_model(reg, image.get("clip"), "image.clip", errors, warns)
        _check_model(reg, image.get("vae"), "image.vae", errors, warns)
        for n in image_loras:
            _check_model(reg, n, "image.loras", errors, warns)
    if video_base:
        _check_model(reg, video_base, "video.base", errors, warns)
        _check_model(reg, video.get("clip"), "video.clip", errors, warns)
        _check_model(reg, video.get("vae"), "video.vae", errors, warns)
        for n in v_loras:
            _check_model(reg, n, "video.loras", errors, warns)
    corr = video.get("corrector")
    if isinstance(corr, dict) and corr.get("file"):
        _check_model(reg, corr["file"], "video.corrector", errors, warns)

    if image_base:
        fam = _base_family(image_base, "image")
        clip = str(image.get("clip") or "").lower()
        if fam == "h3_image":
            ph3_native = "p-h3" in str(image_base).lower() or "ph3" in str(image_base).lower()
            if ph3_native:
                if "p-h3" not in clip and "ph3" not in clip:
                    errors.append(_err("C09", f"p-h3 图像底模配了非 p-h3 CLIP：{image.get('clip')}", "用 p-h3-image_text_encoder_w4a8.safetensors；禁止混 32B TE"))
            elif "minimax_h3" not in clip:
                errors.append(_err("C09", f"H3 Image 底模配了非 H3 CLIP：{image.get('clip')}", "用 qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"))
            if _has_any(image_loras, _H3_VIDEO_LORA_TOKENS):
                errors.append(_err("C09", f"H3 Image 挂了 H3 视频/动作 LoRA：{image_loras}",
                                   "图像只用图像 LoRA；视频/动作/质感 LoRA 不用于图像"))
        elif fam == "qwen":
            if "qwen3vl_8b" not in clip and "qwen" not in clip:
                errors.append(_err("C09", f"Qwen 底模配了非 Qwen CLIP：{image.get('clip')}", "用 qwen3vl_8b_int8_convrot.safetensors"))
            if _has_any(image_loras, _H3_VIDEO_LORA_TOKENS):
                errors.append(_err("C09", f"Qwen 图挂了 H3 视频 LoRA：{image_loras}",
                                   "Qwen 图只用 Qwen 兼容 LoRA；H3 视频 LoRA 不用于 Qwen 图"))
        elif fam == "moss":
            if "qwen3.5_9b" not in clip and "qwen3.5" not in clip:
                warns.append(_warn("C09", f"moss 底模 CLIP 看起来不是 qwen3.5_9b：{image.get('clip')}", "用 qwen3.5_9b_int8_convrot.safetensors (type=moss_image)"))
        elif fam == "flux2":
            if "qwen3vl_8b" not in clip and "qwen" not in clip:
                warns.append(_warn("C09", f"flux2 底模 CLIP 可能不匹配：{image.get('clip')}", "type=flux2 + qwen3vl_8b_int8_convrot"))
        elif fam == "zimage":
            if "qwen_3_4b" not in clip and "qwen" not in clip:
                warns.append(_warn("C09", f"zimage 草稿 CLIP 可能不匹配：{image.get('clip')}", "用 qwen_3_4b 系 CLIP (type=lumina2)"))
        if fam == "h3_image" and _has_any(image_loras, ("qwen", "pose", "controlnet")):
            errors.append(_err("C09", f"H3 Image 挂了 Qwen 图 LoRA：{image_loras}", "换用 H3 图像 LoRA 或改用 Qwen 底模"))
        if fam == "qwen" and _has_any(image_loras, _H3_IMAGE_LORA_TOKENS):
            errors.append(_err("C09", f"Qwen 底模挂了 H3 图像 LoRA：{image_loras}", "Qwen 图不用 H3 图像 LoRA"))

    if video_base:
        vfam = _base_family(video_base, "video")
        vclip = str(video.get("clip") or "").lower()
        if vfam == "h3" and "minimax_h3" not in vclip:
            errors.append(_err("C09", f"H3 视频底模配了非 H3 CLIP：{video.get('clip')}", "用 qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"))
        if _has_any(v_loras, _QWEN_IMAGE_LORA_TOKENS) and not any("pika" in n.lower() for n in v_loras):
            errors.append(_err("C09", f"H3 视频挂了 Qwen 图像 LoRA：{v_loras}", "视频只用 H3 视频 LoRA；Qwen 图 LoRA 配 Qwen 底模"))
        # p-h3 image base should not be used for video
        if "p-h3" in str(video_base).lower() or "minimax_h3_image" in str(video_base).lower():
            errors.append(_err("C09", f"视频底模误用了图像模型：{video_base}", "视频用 H3 视频底模（ref2va/fl2va 等）"))

    # ---------- C10 image sizes / min_mp
    if image_base:
        fam = _base_family(image_base, "image")
        multiple = int((image.get("constraints") or {}).get("multiple_of") or (32 if fam == "h3_image" else 16))
        min_mp = image.get("min_mp")
        sizes = image.get("sizes") or {}
        check_sizes: list[tuple[str, Any]] = []
        if image.get("size"):
            check_sizes.append(("size", image["size"]))
        for k, v in sizes.items():
            if v is None:
                continue  # e.g. a style may have no fourview asset yet
            check_sizes.append((str(k), v))
        for label, sz in check_sizes:
            if not isinstance(sz, (list, tuple)) or len(sz) != 2:
                errors.append(_err("C10", f"image.{label} 尺寸格式非法：{sz}", "用 [width, height]"))
                continue
            try:
                w, h = int(sz[0]), int(sz[1])
            except Exception:  # noqa: BLE001
                errors.append(_err("C10", f"image.{label} 尺寸非法：{sz}", "用整数 [width, height]"))
                continue
            if w % multiple or h % multiple:
                errors.append(_err("C10", f"image.{label}={w}×{h} 不是 {multiple} 的倍数", f"改为 {multiple} 的倍数（H3 32；qwen/moss 16/32）"))
            if isinstance(min_mp, dict) and label in min_mp:
                mp = w * h / 1_000_000.0
                # Thresholds are declared at 2 decimals (e.g. 2048×1152=2.359MP → 2.36)
                if round(mp, 2) + 1e-9 < float(min_mp[label]):
                    errors.append(_err("C10", f"image.{label}={w}×{h} 约 {mp:.2f}MP < 该资产最低 {min_mp[label]}MP", "提高尺寸或调整 recipe 的 min_mp/尺寸"))
            elif isinstance(min_mp, (int, float)):
                mp = w * h / 1_000_000.0
                if round(mp, 2) + 1e-9 < float(min_mp):
                    errors.append(_err("C10", f"image.{label}={w}×{h} 约 {mp:.2f}MP < {min_mp}MP", "提高尺寸"))
        if fam == "h3_image" and isinstance(min_mp, dict):
            # check declared sizes exist for known roles (portrait/fourview/keyframe)
            for role in ("portrait", "fourview", "keyframe"):
                if role in min_mp and role not in sizes and not image.get("size"):
                    warns.append(_warn("C10", f"H3 Image 未声明 {role} 尺寸", f"补 sizes.{role}"))

    # ---------- C11 language vs engine/style
    style_lang = str(style.get("prompt_language") or "").lower()
    image_lang = str(image.get("lang") or "").lower()
    if image_lang and style_lang and image_lang != style_lang:
        warns.append(_warn("C11", f"画风 {style_id} 语言 {style_lang} 与图片 recipe 语言 {image_lang} 不一致", "按画风/引擎语言生成；H3 Image 默认英文五段式；2.5D 禁英文五段式"))
    if style_id.startswith("d25_") and image_lang == "en" and _base_family(image_base, "image") == "qwen":
        warns.append(_warn("C11", "2.5D 档使用英文图片提示词", "2.5D 档用中文描述（英文五段式仅真人 A/B）"))

    # ---------- C12 negative / cfg
    for kind, block in (("image", image), ("video", video)):
        if not block:
            continue
        cfg = float(block.get("cfg") or 1.0)
        neg = block.get("negative")
        neg_s = str(neg).strip().lower() if isinstance(neg, str) else ""
        neg_on = bool(neg) and not (neg_s == "" or neg_s.startswith("none"))
        base = str(block.get("base") or "").lower()
        if neg_on and cfg <= 1.0 and "moss" not in base:
            warns.append(_warn("C12", f"{kind} cfg={cfg}≤1，负向不生效（{neg}）", "负向改成正向描述；或 cfg>1（如 moss 2.5 / qwen 1.6+）"))
        if kind == "image" and _base_family(base, "image") == "qwen" and cfg <= 1.0:
            restricted_task = content_rating == "adult" or _has_restricted_loras(block)
            if restricted_task and not _has_any(_lora_names(block), ("pose", "controlnet")):
                errors.append(_err("C12", f"Qwen 18+ 图 cfg={cfg}≤1，负向/分级 LoRA 效果被饿死", "cfg≥1.6（按 recipe）；negative 接 TextEncodeQwenImage21 输出 1"))

    # ---------- C13 content rating
    if content_rating not in ("sfw", "adult", "mixed"):
        errors.append(_err("C13", f"未知 content_rating：{content_rating}", "sfw/adult/mixed"))
    if content_rating == "sfw":
        all_loras = image_loras + v_loras
        restricted_loras = _restricted_lora_names(image) + _restricted_lora_names(video)
        if restricted_loras:
            errors.append(_err("C13", f"sfw 内容挂了 18+ 受限 LoRA：{restricted_loras}", "改 content_rating=adult（需 18+）或去掉 18+ 受限 LoRA"))
        if style_id in ("restricted_real", "restricted_anime"):
            errors.append(_err("C13", f"sfw 内容使用了18+ 画风 {style_id}", "换 SFW 画风或改 content_rating=adult"))
        if _has_any(all_loras, _RESTRICTED_TOKENS):
            errors.append(_err("C13", "sfw 内容包含18+ 模型/LoRA 标记", "确认内容分级或换模型"))
    if content_rating in ("adult", "mixed"):
        consent = adult_consent if adult_consent is not None else bool(project.get("adult_consent_at"))
        if not consent:
            errors.append(_err("C13", "18+ 内容缺少 18+ 同意记录", "确认 18+ 后写入 adult_consent（创建/切换/生成/交付四道）",
                               extra={"needs_adult_consent": True}))

    # ---------- C14 frames / duration
    dur = plan.get("segment_seconds")
    if segment.get("duration_sec") is not None:
        dur = segment["duration_sec"]
    try:
        dur = float(dur) if dur is not None else None
    except (TypeError, ValueError):
        dur = None
    if dur is not None:
        if dur < 4.0 - 1e-6 or dur > DEFAULT_VIDEO_MAX_SEC + 1e-6:
            errors.append(_err("C14", f"段时长 {dur}s 不在 4–15s", "改到 4–15s；空镜 2–3.9s 需显式白名单"))
        if motion in ("action", "high_dynamic") and dur > ACTION_DEFAULT_MAX_SEC + 1e-6:
            tpl = str(plan.get("prompt_template") or "").upper()
            allow_ext = motion == "high_dynamic" or any(t in tpl for t in ("ACTION", "HIGH_DYNAMIC", "EXTENDED"))
            if not allow_ext or dur > ACTION_EXTENDED_MAX_SEC + 1e-6:
                errors.append(_err("C14", f"动作段 {dur}s 超过默认 ≤10s（high_dynamic/动作模板上限 15.08s）", "缩到 ≤10s；或 motion=high_dynamic / 动作模板且 ≤15.08s"))
    frames = video.get("frames")
    if isinstance(frames, int):
        if frames > MAX_VIDEO_FRAMES:
            errors.append(_err("C14", f"视频帧数 {frames} > 362（15.08s）", "降到 17k+5 且 ≤362"))
        if dur is not None:
            req = math.ceil(dur * 24)
            if abs(frames - req) > 2:
                warns.append(_warn("C14", f"frames={frames} 与 ceil(dur*24)={req} 不一致", "记录 requested_frames/snapped_frames；ComfyUI 请求用 ceil24、模型内部吸附 17k+5"))

    # ---------- C05 style vs LoRA conflict
    stylized_loras = v_loras + image_loras
    realistic_or_adult = _has_any(stylized_loras, ("realistic", "photoreal", "film", "cinematic")) \
        or _has_any(stylized_loras, _RESTRICTED_TOKENS)
    if style_id.startswith("d25_") and realistic_or_adult:
        warns.append(_warn("C05", f"2.5D 画风 {style_id} 挂了写实/18+ 向 LoRA", "可能拉回写实；按画风取舍"))
    if style_id == "anime" and realistic_or_adult:
        warns.append(_warn("C05", "日漫赛璐璐挂了写实/18+ 向 LoRA", "可能破坏赛璐璐；确认或去掉"))
    if style_id == "restricted_real" and _has_any(v_loras, ("anime",)):
        warns.append(_warn("C05", "18+ 写实挂了二次元 LoRA", "可能拉向二次元；按画风取舍"))

    # ---------- C23 keyframe hard gate (v9.16)
    kf_engine = str(keyframe.get("engine") or "").lower()
    if "moss" in kf_engine:
        errors.append(_err("C23", "关键帧编辑轨用了 moss（v9.16 全禁）", "改用 qwen_edit 或 h3img_edit"))
    kf_policy = str(plan.get("keyframe_policy") or "keyframe_compose")
    if kf_policy not in ("keyframe_compose", "t2i_fallback"):
        errors.append(_err("C23", f"未知 keyframe_policy：{kf_policy}", "keyframe_compose（默认）或 t2i_fallback（显式应急）"))
    if kf_policy == "t2i_fallback":
        warns.append(_warn("C23", "关键帧使用 t2i_fallback（纯文生图），非 v9.15 默认", "正式生产改 keyframe_compose；记录原因"))

    # ---------- C17 license / provenance (warn)
    for kind, rid in (("image", plan.get("image_recipe")), ("video", plan.get("video_recipe"))):
        recipe = reg.recipe(rid) if rid else None
        prov = (recipe or {}).get("provenance") or {}
        lic = (prov.get("license") or prov.get("license_note") or prov.get("source")
               or (recipe or {}).get("license"))
        if recipe and not lic:
            warns.append(_warn("C17", f"{kind} recipe {rid} 未标许可/来源", "在 provenance 补 license/source；商用前核"))

    # ---------- profile sanity
    if profile and profile not in PROFILES:
        warns.append(_warn("C16", f"未知 profile：{profile}", "可用：red/huang/custom；按默认 red 处理"))

    needs_adult = content_rating in ("adult", "mixed") and not (
        adult_consent if adult_consent is not None else bool(project.get("adult_consent_at"))
    )
    errors = _dedup(errors)
    warns = _dedup(warns)
    return {"ok": not errors, "errors": errors, "warns": warns,
            "needs_adult_consent": bool(needs_adult)}


def _dedup(items: list[dict]) -> list[dict]:
    seen = set()
    out = []
    for item in items:
        key = (item.get("code"), item.get("message"))
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out
