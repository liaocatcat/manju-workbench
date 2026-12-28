"""H3 Pika builder — pure ref2va, lcm6, ManualSigmas 7 points.

Reference facts:

* ``minimax_h3_ref2va_pruned_int8_convrot`` + ``pika_h3_flex_ref2va_v1_bf16@1.0``
  (+ optional style/action LoRA after Pika);
* ``KSamplerSelect(lcm)`` + ``ManualSigmas`` 7 points
  ``1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0`` (6 steps) +
  ``BasicGuider`` + ``SamplerCustomAdvanced``; ``MiniMaxH3SigmaShift(12, 3)``;
* 0.8MP (default 1216×672; 1152×640 is the legal 0.7MP alternative), 24 fps;
* Pika is normally paired with the H3 32B awq CLIP; other H3 32B CLIPs are
  accepted with a warning;
* ``PikaH3Flex*`` are API nodes; ``YL_Steps``/``AddGuide``/``YL_Keyframe``/
  ``VRAMCleanup`` were dead nodes — none are copied here;
* **pure ref2va** (fl2va Pika is an extrapolated pilot, not this builder);
* **no turbo / accelerated base or LoRA** — C01 enforced (Pika × turbo/fast/
  merge/8step → reject).

Optional low-VRAM chain (``low_vram=True``): ``ModelAttentionBackend →
MiniMaxChunkFeedForward → MiniMaxLowVRAMAttention → ReservedVRAMSetter`` between
``MiniMaxH3SigmaShift`` and ``BasicGuider.model`` (mirrors the workflow).
"""
from __future__ import annotations

from typing import Any, Iterable

from .base import (
    DEFAULT_SEED, FPS, H3_AUDIO_VAE, H3_CLIP, H3_REF2VA_BASE, H3_VIDEO_VAE,
    PIKA_DEFAULT_SIZE, PIKA_MANUAL_SIGMAS, PIKA_REF2VA_LORA, PIKA_TARGET_MP,
    assert_valid_graph, check_lora_family, ensure_pika_lora,
    fail, normalize_shift, require_prompt, require_seed,
    validate_picture_refs, validate_refs,
)
from .h3_single_video import build_h3_single_video, check_h3_clip, resolve_video_frames, resolve_video_size

REQUIRED_NODES = [
    "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly",
    "MiniMaxH3SigmaShift", "MiniMaxH3ReferenceToVideo", "LoadImage",
    "BasicGuider", "SamplerCustomAdvanced", "RandomNoise", "KSamplerSelect",
    "ManualSigmas", "VAEDecode", "VAEDecodeAudio", "CreateVideo", "SaveVideo",
]
OPTIONAL_NODES = ["ModelAttentionBackend", "MiniMaxChunkFeedForward",
                  "MiniMaxLowVRAMAttention", "ReservedVRAMSetter"]

# Dead / API nodes from the reference Pika workflows that must never appear here.
FORBIDDEN_NODES = {
    "PikaH3FlexVideoNode", "PikaH3FlexReferenceVideoNode", "VRAMCleanup",
    "YL_Steps", "YL_Keyframe", "YL_Prompt", "YL_Duration", "YL_FPS", "YL_Seed",
    "YL_Resolution", "YL_ImageFeed", "YL_VideoFeed", "YL_AudioFeed",
    "MiniMaxH3AddGuide", "MiniMaxH3ImageToVideo", "MiniMaxH3TurboLoRA",
}
_FORBIDDEN_PREFIXES = ("YL_", "PikaH3Flex")


def assert_no_dead_nodes(graph: dict) -> None:
    """Guard: Pika builder must not copy dead nodes or API nodes from the workflows."""
    for nid, node in graph.items():
        cls = str((node or {}).get("class_type") or "")
        if cls in FORBIDDEN_NODES or cls.startswith(_FORBIDDEN_PREFIXES):
            fail("h3_pika 图里出现死节点/API 节点 %s(%s)；Pika 只用 LoRA + 标准节点"
                 % (nid, cls),
                 fix="删除 YL_*/PikaH3Flex*/VRAMCleanup/AddGuide 等；标准节点见 REQUIRED_NODES")


def build_h3_pika(prompt: str, *, refs: Any, seed: int | None = DEFAULT_SEED,
                  size: tuple[int, int] | None = PIKA_DEFAULT_SIZE,
                  frames: int | None = None, duration_sec: float | None = None,
                  fps: float = FPS,
                  base: str = H3_REF2VA_BASE, clip: str = H3_CLIP,
                  clip_type: str = "minimax", vae: str = H3_VIDEO_VAE,
                  audio_vae: str = H3_AUDIO_VAE,
                  loras: Iterable[Any] | None = None,
                  pika_lora: str | None = None,
                  steps: int = 6, cfg: float = 1.0, shift: Any = (12.0, 3.0),
                  ref_image_size: str = "match",
                  low_vram: bool = False,
                  quality_profile: str = "production",
                  filename_prefix: str = "video/h3_pika",
                  toolchain: str = "comfy",
                  first_frame: Any = None, last_frame: Any = None,
                  mode: str = "ref2va",
                  validate: bool = True) -> tuple[dict, dict]:
    """Build the Pika pure-ref2va graph (lcm6 + ManualSigmas 7 points + shift 12/3)."""
    prompt = require_prompt(prompt)
    seed = require_seed(seed)
    if str(mode or "ref2va").strip().lower() not in ("ref2va", "r2v", "ref2v"):
        fail("h3_pika 是纯 ref2va；fl2va/i2va 的 Pika 属外推 pilot，请走 h3_single_video(mode='fl2va')")
    if first_frame or last_frame:
        fail("h3_pika 是纯 ref2va，不接 first_frame/last_frame；i2va/fl2va 请用 h3_single_video",
             fix="Pika 8/8 工作流均为纯 ref2va；fl2va Pika 未实测（外推 pilot）")
    if toolchain != "comfy":
        fail("Pika 仅 ComfyUI 路径（tela 不支持 Pika 工作流）")
    if "fl2va" in str(base).lower():
        fail("h3_pika 纯 ref2va，不接 fl2va 底模；fl2va Pika 属外推 pilot（h3_single_video mode='fl2va'）")
    # C01 is enforced inside build_h3_single_video; fail early with a Pika-specific message
    base_low = str(base).lower()
    if any(t in base_low for t in ("turbo", "fast", "8turbo", "8step", "merge")):
        fail("C01：Pika 与加速底模互斥——base=%s（turbo/fast/merge/8step 均属加速类）" % base,
             fix="Pika 用非加速底模（ref2va_pruned / fl2va_pruned 等）")
    # TE: any H3 32B minimax CLIP is accepted; awq is recommended for Pika.
    check_h3_clip(clip, clip_type, pika=True, engine="h3_pika")
    warnings_te: list[str] = []
    if "awq" not in str(clip).lower():
        warnings_te.append("Pika 参考路径常用 awq 版 H3 CLIP；当前 %s 未含 awq，先 1 段验证" % clip)

    ref_paths = validate_refs(refs, min_refs=1, max_refs=9, label="pika.refs")
    ref_info = validate_picture_refs(prompt, len(ref_paths))

    # LoRA order: Pika first (pika@1.0), then style/action LoRAs
    lora_specs = ensure_pika_lora(loras, fl2va=False, pika_lora=pika_lora)
    if len([s for s in lora_specs if "pika" in s["name"].lower()]) != 1:
        fail("h3_pika 必须且只能挂 1 个 pika LoRA（pika_h3_flex_ref2va_v1_bf16@1.0）")
    if any("fl2va" in s["name"].lower() for s in lora_specs if "pika" in s["name"].lower()):
        fail("h3_pika 纯 ref2va 必须用 pika_h3_flex_ref2va_v1_bf16，不能用 fl2va 版 Pika LoRA")
    if lora_specs:
        check_lora_family(lora_specs, "h3_video")
    pika_strength = float(next(s["strength"] for s in lora_specs if "pika" in s["name"].lower()))
    if abs(pika_strength - 1.0) > 1e-6:
        fail("Pika LoRA 强度固定 1.0（8/8 工作流 pika@1.0），收到 %s" % pika_strength)

    # C02: lcm6 = 6 steps exactly
    try:
        steps_i = int(steps)
    except (TypeError, ValueError):
        fail("h3_pika steps 必须是 6：%r" % (steps,))
    if steps_i != 6:
        fail("C02：Pika lcm6 档 steps 必须 = 6（ManualSigmas 7 点 = 6 步），收到 %r" % (steps,),
             fix="steps=6 + KSamplerSelect(lcm) + ManualSigmas 7 点；euler alt 用 h3_single_video(accelerator_mode='euler')")

    sv, sa = normalize_shift(shift, default=(12.0, 3.0))
    if abs(sv - 12.0) > 1e-6 or abs(sa - 3.0) > 1e-6:
        fail("Pika 参考工作流固定 shift=12/3，收到 %s/%s；其他 shift 需显式走 h3_single_video" % (sv, sa),
             fix="shift=[12.0, 3.0]（Pika 参考工作流 12/3；其他档位走 h3_single_video）")

    # fps 24 (workflow 24fps; H3 trained at 24)
    try:
        fps_f = float(fps)
    except (TypeError, ValueError):
        fail("h3_pika fps 必须是 24：%r" % (fps,))
    if abs(fps_f - 24.0) > 1e-6:
        fail("Pika 工作流固定 24fps（H3 训练于 24），收到 %r" % (fps,))

    # size: default 0.8MP (1216×672); hard floor 0.7MP (1152×640 allowed with warning)
    size_info = resolve_video_size(size, quality_profile=quality_profile, pika=True,
                                   label="h3_pika.size")
    w, h = size_info["size"]
    frame_info = resolve_video_frames(frames, duration_sec, fps=24.0,
                                      label="h3_pika.frames", default_duration=5.0)
    requested_frames = frame_info["requested_frames"]

    graph, meta = build_h3_single_video(
        prompt, mode="ref2va", refs=ref_paths, size=(w, h),
        frames=requested_frames, fps=24.0, seed=seed,
        base=base, clip=clip, clip_type=clip_type, vae=vae, audio_vae=audio_vae,
        loras=lora_specs, steps=6, cfg=cfg, sampler="lcm", scheduler="simple",
        shift=(sv, sa), accelerator_kind="pika", accelerator_mode="lcm6",
        quality_profile=quality_profile, ref_image_size=ref_image_size,
        filename_prefix=filename_prefix, low_vram=bool(low_vram),
        allowed_steps=(6,), engine="h3_pika", toolchain=toolchain,
        validate=validate,
    )
    assert_no_dead_nodes(graph)
    if validate:
        assert_valid_graph(graph)

    warnings = list(meta.get("warnings") or [])
    warnings.extend(ref_info["warnings"])
    warnings.extend(warnings_te)
    warnings.extend([
        "Pika 只用 LoRA + 标准节点；PikaH3Flex* 是 API 节点、YL_*/AddGuide/VRAMCleanup 是死节点，均未复制",
        "纯 ref2va；无 turbo/加速 base 或 LoRA（C01）；lcm6 + ManualSigmas 7 点 = 6 步；0.8MP 目标",
    ])
    if abs(w * h / 1_000_000.0 - PIKA_TARGET_MP) > 1e-6 and w * h / 1_000_000.0 < PIKA_TARGET_MP:
        warnings.append("当前 %d×%d=%.3fMP < 0.8MP 目标（仍 ≥0.7MP 硬底线；1152×640 属合法档）"
                        % (w, h, w * h / 1_000_000.0))
    meta.update({
        "builder": "h3_pika",
        "engine": "h3_pika",
        "pika": True,
        "pika_mode": "lcm6",
        "accelerator_mode": "lcm6",
        "accelerator_kind": "pika",
        "pure_ref2va": True,
        "te_replaced": False,
        "pika_lora": PIKA_REF2VA_LORA,
        "pika_strength": pika_strength,
        "manual_sigmas": PIKA_MANUAL_SIGMAS,
        "manual_sigmas_points": len([x for x in PIKA_MANUAL_SIGMAS.split(",") if x.strip()]),
        "shift": [sv, sa],
        "target_mp": PIKA_TARGET_MP,
        "megapixels": round(w * h / 1_000_000.0, 4),
        "dead_nodes_absent": True,
        "low_vram": bool(low_vram),
        "status": "active",
        "warnings": warnings,
    })
    return graph, meta


__all__ = ["build_h3_pika", "assert_no_dead_nodes", "REQUIRED_NODES", "OPTIONAL_NODES", "FORBIDDEN_NODES"]
