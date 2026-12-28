"""Shared helpers for ComfyUI API-graph builders.

Everything in this module is pure (no network / no disk).  Builders return
``(graph, meta)`` where ``graph`` is a ComfyUI API graph (``node_id ->
{"class_type", "inputs"}``) and ``meta`` records the execution parameters for
the manifest / combo hash / regression.

Hard rules encoded here:

* C01 — Pika LoRA / ``accelerator_kind=pika`` never coexists with an accelerated
  base (``*TURBO*``/``*Fast*``/``*8turbo*``/``*8step*``/``*merge*``) or an
  accelerated LoRA.
* C02 — steps must be ≥ the declared steps of the base/LoRA; Pika lcm6 = 6
  steps (``ManualSigmas`` 7 points), Pika euler ≥ 8; accelerated bases/LoRAs
  declare their minimum via the registry/name (8step → 8, 4step → 4).
* C09 — LoRA architecture/family checks (H3 video LoRA ≠ Qwen image, H3 image
  LoRA ≠ H3 video, etc.).  Families are inferred from generic name tokens.
* C10 — H3 32-multiple; qwen/moss/flux2/zimage 16-multiple; H3 Image per-asset
  ``min_mp`` (portrait 4.0 / fourview 2.36 / keyframe 2.09); video ≥ 0.7MP.
* C14 — request frames = ``ceil(duration*24)``; model snaps to the 17k+5 grid;
  record both ``requested_frames`` and ``snapped_frames``; snapped ≤ 362.
* C12 — cfg≤1 means negative is dead: H3 image uses ``ConditioningZeroOut``;
  qwen wires negative to encoder output 1 only when ``cfg > 1``; moss requires
  ``cfg > 1`` to keep its ``CLIPTextEncode`` negative effective.
"""
from __future__ import annotations

import copy
import math
import re
from typing import Any, Iterable, Sequence

from app.errors import ValidationError

BUILDER_VERSION = "1"
DEFAULT_SEED = 20261222
FPS = 24.0
MAX_VIDEO_FRAMES = 362
MIN_VIDEO_MP = 0.7
SNAP_STEP = 17
SNAP_OFFSET = 5

# --------------------------------------------------------------------------- model defaults
H3_CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"
H3_VIDEO_VAE = "minimax_h3_video_vae_fp16.safetensors"
H3_AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"
H3_REF2VA_BASE = "minimax_h3_ref2va_pruned_int8_convrot.safetensors"
H3_FL2VA_BASE = "minimax_h3_fl2va_pruned_int8_convrot.safetensors"

H3_IMAGE_BASE = "minimax_h3_image_pruned_w4a8.safetensors"
H3_IMAGE_CLIP = H3_CLIP
H3_IMAGE_VAE = "minimax_h3_image_vae_fp16.safetensors"
# Optional H3 Image LoRA; no private LoRA is attached implicitly.  Recipes
# declare their own ``image.loras`` (the public starter uses a neutral style LoRA).
H3_IMAGE_LORA = ""
H3_IMAGE_LORA_STRENGTH = 0.85
H3_IMAGE_SIZES = {
    "portrait": (1760, 2368),
    "landscape": (2496, 1664),
    "fourview": (2048, 1152),
    "keyframe": (1088, 1920),
}
H3_IMAGE_MIN_MP = {"portrait": 4.0, "landscape": 4.0, "fourview": 2.36, "keyframe": 2.09}

PH3_IMAGE_BASE = "p-h3-image_w4a8.safetensors"
PH3_IMAGE_CLIP = "p-h3-image_text_encoder_w4a8.safetensors"
PH3_IMAGE_VAE = "p-h3-image_vae_int8_convrot.safetensors"
PH3_SIZES = {"square": (2048, 2048), "portrait": (1824, 2432), "landscape": (2432, 1824)}
PH3_MIN_MP = {"square": 4.0, "portrait": 4.0, "landscape": 4.0}
PH3_MANUAL_SIGMAS = "1.0, 0.984753, 0.967905, 0.951688, 0.925372, 0.881923, 0.810083, 0.528718, 0.0"

QWEN_BASE = ""
QWEN_CLIP = "qwen3vl_8b_int8_convrot.safetensors"
QWEN_VAE = "qwen_image_2.1_vae_bf16.safetensors"
QWEN_T2I_STEPS = (8, 18, 24, 25, 50)
QWEN_T2I_CFGS = (1.0, 1.6, 2.0, 2.5, 3.0)
QWEN_EDIT_STEPS = (14, 20, 24, 25, 50)
QWEN_EDIT_CFGS = (1.0, 1.6, 2.0, 2.5, 3.0)
QWEN_SAMPLERS = ("euler", "er_sde", "res_multistep")
QWEN_SCHEDULERS = ("simple", "beta", "normal", "karras", "sgm_uniform", "exponential")

MOSS_BASE = "moss_image_sft_int8_convrot.safetensors"
MOSS_CLIP = "qwen3.5_9b_int8_convrot.safetensors"
MOSS_VAE = "flux2-vae_small.safetensors"
MOSS_STEPS = (15, 25, 50)

# Z-Image is an optional draft family; the public starter ships no Z-Image
# recipe, so no private base/CLIP filename is assumed.  Pass both explicitly.
ZIMAGE_BASE = ""
ZIMAGE_CLIP = ""
ZIMAGE_VAE = "ae.safetensors"

FLUX2_BASE = "flux-2-klein-9b.safetensors"
FLUX2_CLIP = "qwen3vl_8b_int8_convrot.safetensors"
FLUX2_VAE = "flux2-vae.safetensors"

PIKA_REF2VA_LORA = "pika_h3_flex_ref2va_v1_bf16.safetensors"
PIKA_FL2VA_LORA = "pika_h3_flex_fl2va_v1_bf16.safetensors"
PIKA_MANUAL_SIGMAS = "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"
PIKA_MIN_MP = 0.7          # hard floor C03
PIKA_TARGET_MP = 0.8       # reference workflow target
PIKA_DEFAULT_SIZE = (1216, 672)
VIDEO_DEFAULT_SIZE = (1152, 640)
VIDEO_STEPS = (8, 10, 20, 24, 25)
VIDEO_SAMPLERS = ("euler", "res_multistep")
VIDEO_SCHEDULERS = ("simple",)

H3_CORRECTOR_FILE = "h3_corrector.safetensors"
DEFAULT_REFMOD = "characters/character_a"
REFMOD_MAX_SLOTS = 8
DEFAULT_SHIFT = (12.0, 3.0)

# --------------------------------------------------------------------------- token sets (C01/C09)
ACCEL_KINDS = {"turbo", "fast", "8turbo", "8step", "merged_turbo"}
H3_VIDEO_LORA_TOKENS = (
    "h3_combat", "motion_repair", "motionrepair", "speed_slider",
    "speed-slider", "spatial_physics", "pika_h3_flex", "minimax_h3_ref2v",
    "minimax_h3_fl2v", "h3_r2anime", "minimax_h3_lms", "action_logic",
    "h3_video", "h3-video", "minimax_h3_video",
)
QWEN_IMAGE_LORA_TOKENS = (
    "qwen21", "qwen2", "qwen-image", "qwen_image", "qwen3vl_8b",
    "posestudio", "pose_studio", "viggle",
)
H3_IMAGE_LORA_TOKENS = ("h3-image", "h3_image", "h3img", "minimax-h3-image",
                        "minimax_h3_image")
# Generic 18+/restricted filename signals (used only to flag cross-family misuse).
_RESTRICTED_TOKENS = ("restricted", "explicit", "erotic")

PICTURE_RE = re.compile(r"<Picture\s+(\d+)>")
IMAGE_REF_RE = re.compile(r"<image\s*(\d+)>", re.I)
_LORA_STEP_RE = re.compile(r"(\d+)\s*(?:step|步)", re.I)

# --------------------------------------------------------------------------- errors / node helpers
class GraphValidationError(ValidationError, ValueError):
    """Builder/validation failure.

    Subclasses both ``app.errors.ValidationError`` (API ``E_VALIDATION`` / 422)
    and ``ValueError`` so callers/tests can catch either.
    """

    def __init__(self, message: str, *, fix: str | None = None,
                 errors: list | None = None, warns: list | None = None):
        ValidationError.__init__(self, message, fix=fix, errors=errors, warns=warns)


def fail(message: str, *, fix: str | None = None, errors: list | None = None,
         warns: list | None = None) -> "None":
    raise GraphValidationError(message, fix=fix, errors=errors, warns=warns)


def node(class_type: str, **inputs: Any) -> dict:
    """Build one graph node ``{class_type, inputs}``."""
    return {"class_type": class_type, "inputs": dict(inputs)}


def add_node(graph: dict, nid: str, class_type: str, **inputs: Any) -> str:
    nid = str(nid)
    graph[nid] = node(class_type, **inputs)
    return nid


def link(nid: str, slot: int = 0) -> list:
    """Reference ``[node_id, output_slot]``."""
    return [str(nid), int(slot)]


def save_video_inputs(create_ref: Sequence, filename_prefix: str, *, format: str = "auto",
                      codec: str = "auto") -> dict:
    """Inputs for ``SaveVideo`` on ComfyUI 0.45.0.

    ``format`` is a ``COMFY_DYNAMICCOMBO_V3`` whose nested ``codec`` input is
    required (``format.codec``).  The legacy top-level ``codec`` is kept too so
    older servers keep working.
    """
    return {
        "video": [str(create_ref[0]), int(create_ref[1])],
        "filename_prefix": str(filename_prefix),
        "format": str(format),
        "format.codec": str(codec),
        "codec": str(codec),
    }


def add_save_video(graph: dict, create_id: str, filename_prefix: str, *,
                   save_id: str = "save_video", format: str = "auto",
                   codec: str = "auto") -> str:
    add_node(graph, save_id, "SaveVideo", **save_video_inputs(link(create_id), filename_prefix,
                                                              format=format, codec=codec))
    return str(save_id)


def add_video_output(graph: dict, *, latent_ref: Sequence, video_vae_ref: Sequence,
                     audio_vae_ref: Sequence | None = None, fps: float = FPS,
                     filename_prefix: str = "video/h3",
                     ids: tuple[str, str, str, str] = ("decode_video", "decode_audio",
                                                       "create_video", "save_video")) -> dict:
    """Wire VAEDecode(+VAEDecodeAudio) → CreateVideo → SaveVideo."""
    dec_id, dec_a_id, create_id, save_id = ids
    add_node(graph, dec_id, "VAEDecode", samples=link(latent_ref[0], latent_ref[1]),
             vae=link(video_vae_ref[0], video_vae_ref[1]))
    audio_ref = None
    if audio_vae_ref is not None:
        add_node(graph, dec_a_id, "VAEDecodeAudio", samples=link(latent_ref[0], latent_ref[1]),
                 vae=link(audio_vae_ref[0], audio_vae_ref[1]))
        audio_ref = link(dec_a_id)
    create_inputs: dict[str, Any] = {"images": link(dec_id), "fps": float(fps)}
    if audio_ref is not None:
        create_inputs["audio"] = audio_ref
    add_node(graph, create_id, "CreateVideo", **create_inputs)
    add_save_video(graph, create_id, filename_prefix, save_id=save_id)
    return {"decode_video": dec_id, "decode_audio": dec_a_id if audio_ref else None,
            "create_video": create_id, "save_video": save_id}


def add_image_output(graph: dict, *, latent_ref: Sequence, vae_ref: Sequence,
                     filename_prefix: str = "image/h3",
                     ids: tuple[str, str] = ("decode_video", "save_image")) -> dict:
    """Wire VAEDecode → SaveImage."""
    dec_id, save_id = ids
    add_node(graph, dec_id, "VAEDecode", samples=link(latent_ref[0], latent_ref[1]),
             vae=link(vae_ref[0], vae_ref[1]))
    add_node(graph, save_id, "SaveImage", images=link(dec_id), filename_prefix=str(filename_prefix))
    return {"decode": dec_id, "save": save_id}


# --------------------------------------------------------------------------- LoRA helpers
def norm_loras(loras: Iterable[Any] | None) -> list[dict]:
    """Normalise LoRA specs to ``[{name, strength, ...}]`` preserving extra keys."""
    out: list[dict] = []
    for item in loras or []:
        if isinstance(item, str):
            name = item.strip()
            if not name:
                fail("LoRA 名不能为空")
            out.append({"name": name, "strength": 1.0})
        elif isinstance(item, dict):
            name = str(item.get("name") or item.get("lora_name") or "").strip()
            if not name:
                fail("LoRA 缺 name：%r" % (item,))
            try:
                strength = float(item.get("strength", item.get("strength_model", 1.0)))
            except (TypeError, ValueError):
                fail("LoRA %s 的 strength 非法：%r" % (name, item.get("strength")))
            d = dict(item)
            d["name"] = name
            d["strength"] = strength
            out.append(d)
        else:
            fail("LoRA 必须是 str 或 dict，收到 %r" % (item,))
    return out


def lora_names(loras: Iterable[Any] | None) -> list[str]:
    return [item["name"] for item in norm_loras(loras)]


def is_pika_lora(name: str) -> bool:
    return "pika" in str(name or "").lower()


def min_steps_from_loras(loras: Iterable[Any] | None) -> int:
    """Declared minimum steps from LoRA names (C02).

    Recognises ``*_8step_*``/``*8turbo*``/``pdd_acc_8step`` → 8,
    ``*_4step_*`` → 4, Pika → 6 (lcm; euler is enforced separately), generic
    ``Nstep`` and Chinese ``N步``.
    """
    steps: list[int] = []
    for name in lora_names(loras):
        low = name.lower()
        if "pika" in low:
            steps.append(6)
        if "pdd_acc_8step" in low or "8step" in low or "8-step" in low or "8turbo" in low:
            steps.append(8)
        if "4step" in low or "4-step" in low:
            steps.append(4)
        for m in _LORA_STEP_RE.finditer(name):
            steps.append(int(m.group(1)))
    return max(steps) if steps else 0


def build_model_chain(graph: dict, unet_id: str, loras: Iterable[Any] | None, *,
                      prefix: str = "lora", start: int = 1) -> tuple[list, list[str]]:
    """Insert a ``LoraLoaderModelOnly`` chain after ``UNETLoader``; return (model_ref, ids)."""
    ref = link(unet_id)
    ids: list[str] = []
    for i, lora in enumerate(norm_loras(loras), start):
        nid = "%s_%d" % (prefix, i)
        add_node(graph, nid, "LoraLoaderModelOnly", model=ref, lora_name=lora["name"],
                 strength_model=float(lora["strength"]))
        ref = link(nid)
        ids.append(nid)
    return ref, ids


def inject_loras(graph: dict, loras: Iterable[Any] | None, *, unet_id: str | None = None,
                 target_consumers: Sequence[tuple[str, str]] | None = None,
                 prefix: str = "lora") -> dict:
    """Insert a LoRA chain into an existing template graph.

    Finds the ``UNETLoader`` (or uses ``unet_id``) and rewires every consumer
    of ``[unet_id, 0]`` (or ``target_consumers``) through ``LoraLoaderModelOnly``
    nodes.  Mirrors the old runner's ``_inject_loras``; used for template-based
    graphs and regression tests.
    """
    specs = norm_loras(loras)
    if not specs:
        return graph
    if unet_id is None:
        for nid, n in graph.items():
            if isinstance(n, dict) and n.get("class_type") == "UNETLoader":
                unet_id = str(nid)
                break
    if unet_id is None:
        fail("inject_loras：graph 里没有 UNETLoader，无法注入 LoRA")
    consumers: list[tuple[str, str]] = []
    if target_consumers is not None:
        consumers = [(str(a), str(b)) for a, b in target_consumers]
    else:
        for nid, n in graph.items():
            for key, value in ((n or {}).get("inputs") or {}).items():
                if (isinstance(value, (list, tuple)) and len(value) == 2
                        and str(value[0]) == str(unet_id) and int(value[1]) == 0):
                    consumers.append((str(nid), str(key)))
    if not consumers:
        fail("inject_loras：没有节点消费 UNETLoader 输出")
    prev = str(unet_id)
    for i, lora in enumerate(specs, 1):
        nid = "%s_%d" % (prefix, i)
        while nid in graph:
            nid += "_"
        add_node(graph, nid, "LoraLoaderModelOnly", model=link(prev), lora_name=lora["name"],
                 strength_model=float(lora["strength"]))
        prev = nid
    for nid, key in consumers:
        graph[nid]["inputs"][key] = link(prev)
    return graph


# --------------------------------------------------------------------------- basic validation
def require_prompt(prompt: Any, *, label: str = "prompt", allow_empty: bool = False) -> str:
    if not isinstance(prompt, str):
        fail("%s 必须是字符串" % label)
    if not prompt.strip() and not allow_empty:
        fail("%s 不能为空" % label)
    return prompt


def require_seed(seed: Any, *, default: int = DEFAULT_SEED) -> int:
    if seed is None:
        return int(default)
    if isinstance(seed, bool) or not isinstance(seed, (int, float)):
        fail("seed 必须是整数：%r" % (seed,))
    value = int(seed)
    if value < 0:
        fail("seed 不能为负：%r" % (seed,))
    return value


def as_size(size: Any, *, label: str = "size") -> tuple[int, int]:
    if not isinstance(size, (list, tuple)) or len(size) != 2:
        fail("%s 必须是 [width, height]，收到 %r" % (label, size))
    try:
        w, h = int(size[0]), int(size[1])
    except (TypeError, ValueError):
        fail("%s 宽高必须是整数：%r" % (label, size))
    if isinstance(size[0], bool) or isinstance(size[1], bool) or w <= 0 or h <= 0:
        fail("%s 宽高必须为正整数：%r" % (label, size))
    return w, h


def megapixels(size: Any) -> float:
    w, h = as_size(size)
    return w * h / 1_000_000.0


def validate_size(size: Any, *, multiple: int, label: str = "size") -> tuple[int, int]:
    w, h = as_size(size, label=label)
    if w % multiple or h % multiple:
        fail("%s=%d×%d 不是 %d 的倍数（H3 32；qwen/moss/flux2/zimage 16）"
             % (label, w, h, multiple),
             fix="按 32/16 倍数吸附（如 1152×640、1760×2368、1280×720）")
    return w, h


def validate_mp(size: Any, *, min_mp: float | None = None, max_mp: float | None = None,
                label: str = "size") -> dict:
    w, h = as_size(size, label=label)
    mp = w * h / 1_000_000.0
    # Thresholds in the spec are rounded to 2 decimals (keyframe 1088×1920 =
    # 2.08896MP vs min 2.09; fourview 2048×1152 = 2.359296MP vs min 2.36), so
    # compare on the 2-decimal value to avoid false-killing the canonical sizes.
    mp2 = round(mp, 2)
    if min_mp is not None and mp2 + 1e-9 < float(min_mp):
        fail("%s=%d×%d 约 %.2fMP < 最低 %.2fMP" % (label, w, h, mp, float(min_mp)),
             fix="提高尺寸/分辨率；H3 Image 分资产：portrait≥4MP、fourview≥2.36MP、keyframe≥2.09MP；视频≥0.7MP")
    if max_mp is not None and mp2 - 1e-9 > float(max_mp):
        fail("%s=%d×%d 约 %.2fMP > 上限 %.2fMP" % (label, w, h, mp, float(max_mp)))
    return {"size": [w, h], "megapixels": round(mp, 4), "min_mp": min_mp, "max_mp": max_mp}


def validate_steps(steps: Any, *, allowed: Iterable[int] | None = None,
                   min_steps: int = 1, max_steps: int = 200,
                   label: str = "steps") -> int:
    if isinstance(steps, bool) or not isinstance(steps, (int, float)):
        fail("%s 必须是整数：%r" % (label, steps))
    value = int(steps)
    if value != steps:
        fail("%s 必须是整数：%r" % (label, steps))
    if allowed is not None:
        allowed_list = [int(x) for x in allowed]
        if value not in allowed_list:
            fail("%s=%d 不在允许档位 %s 中" % (label, value, allowed_list),
                 fix="按 recipe 显式步数；不要自创步数")
    if value < min_steps:
        fail("%s=%d < 最低 %d（C02）" % (label, value, min_steps),
             fix="提高 steps 到 ≥ 加速 LoRA/底模声明步数")
    if value > max_steps:
        fail("%s=%d > 上限 %d" % (label, value, max_steps))
    return value


def validate_choice(value: Any, allowed: Iterable[Any], *, label: str = "value") -> Any:
    allowed_list = list(allowed)
    if value not in allowed_list:
        fail("%s=%r 不在允许值 %s 中" % (label, value, allowed_list))
    return value


def validate_cfg(cfg: Any, *, allowed: Iterable[float] | None = None,
                 min_value: float = 0.0, max_value: float = 100.0,
                 label: str = "cfg") -> float:
    if isinstance(cfg, bool) or not isinstance(cfg, (int, float)):
        fail("%s 必须是数字：%r" % (label, cfg))
    value = float(cfg)
    if allowed is not None:
        allowed_list = [float(x) for x in allowed]
        if not any(abs(value - a) < 1e-9 for a in allowed_list):
            fail("%s=%s 不在允许档位 %s 中" % (label, cfg, allowed_list))
    if value < min_value or value > max_value:
        fail("%s=%s 超出范围 [%s, %s]" % (label, cfg, min_value, max_value))
    return value


def normalize_shift(shift: Any, *, default: Sequence[float] = DEFAULT_SHIFT,
                    label: str = "shift") -> tuple[float, float]:
    if shift is None:
        shift = default
    if isinstance(shift, dict):
        video = shift.get("video", shift.get("shift_video"))
        audio = shift.get("audio", shift.get("shift_audio"))
        if video is None or audio is None:
            fail("%s dict 需要 video/audio：%r" % (label, shift))
        shift = (video, audio)
    if not isinstance(shift, (list, tuple)) or len(shift) != 2:
        fail("%s 必须是 [video, audio]，收到 %r" % (label, shift))
    try:
        sv, sa = float(shift[0]), float(shift[1])
    except (TypeError, ValueError):
        fail("%s 必须是数字对：%r" % (label, shift))
    if not (0.01 <= sv <= 100.0 and 0.01 <= sa <= 100.0):
        fail("%s=(%s, %s) 超出 MiniMaxH3SigmaShift 范围 0.01–100" % (label, sv, sa))
    return sv, sa


# --------------------------------------------------------------------------- frame tools
def frames_for(duration_sec: float, fps: float = FPS) -> int:
    """Requested ComfyUI frames: ``ceil(duration * fps)``."""
    return int(math.ceil(float(duration_sec) * float(fps) - 1e-9))


def snap_frames(nominal: int, *, fps: float = FPS) -> int:
    """Snap a requested frame count up to the H3 17k+5 grid (min 5)."""
    n = int(nominal)
    if n <= SNAP_OFFSET:
        return SNAP_OFFSET
    k = int(math.ceil((n - SNAP_OFFSET) / float(SNAP_STEP)))
    return SNAP_STEP * k + SNAP_OFFSET


def resolve_frames(*, frames: int | None = None, duration_sec: float | None = None,
                   fps: float = FPS, max_frames: int = MAX_VIDEO_FRAMES,
                   label: str = "frames") -> dict:
    """Resolve requested/snapped frames and duration (v2 §7.3 / C14).

    The request is ``ceil(dur*24)``; the model snaps internally to 17k+5.  Both
    numbers are recorded and ``snapped_frames`` must stay ≤ 362 (15.08s).
    """
    fps = float(fps)
    if fps <= 0:
        fail("fps 必须 > 0：%r" % (fps,))
    if frames is None and duration_sec is None:
        fail("必须提供 frames 或 duration_sec")
    if frames is not None:
        if isinstance(frames, bool) or not isinstance(frames, (int, float)):
            fail("frames 必须是整数：%r" % (frames,))
        requested = int(frames)
        if duration_sec is None:
            dur = requested / fps
        else:
            dur = float(duration_sec)
            if dur <= 0:
                fail("duration_sec 必须 > 0：%r" % (duration_sec,))
            expected = frames_for(dur, fps)
            if requested != expected:
                fail("frames=%d 与 ceil(duration_sec*fps)=%d 不一致" % (requested, expected),
                     fix="ComfyUI 请求帧数用 ceil(dur*24)；模型内部吸附 17k+5；两者分开记录")
    else:
        dur = float(duration_sec)
        if dur <= 0:
            fail("duration_sec 必须 > 0：%r" % (duration_sec,))
        requested = frames_for(dur, fps)
    if requested < 5:
        fail("帧数 %d < 5（H3 最小 5 帧）" % requested)
    snapped = snap_frames(requested, fps=fps)
    if requested > max_frames:
        fail("请求帧数 %d > %d（%.2fs 上限）" % (requested, max_frames, max_frames / fps),
             fix="缩短段长；动作默认 ≤10s，high_dynamic ≤15.08s")
    if snapped > max_frames:
        fail("吸附帧数 %d（17k+5）> %d；请求 %d 帧在吸附后超出上限" % (snapped, max_frames, requested),
             fix="请求 ≤362 帧（15.08s）；ComfyUI 请求 ceil(dur*24)，模型内部吸附 17k+5")
    return {"requested_frames": int(requested), "snapped_frames": int(snapped),
            "duration_sec": round(dur, 3), "fps": fps, "max_frames": int(max_frames)}


# --------------------------------------------------------------------------- reference helpers
def validate_refs(refs: Any, *, min_refs: int = 0, max_refs: int = 9,
                  label: str = "refs") -> list[str]:
    if refs is None:
        items: list[Any] = []
    elif isinstance(refs, (str, dict)):
        items = [refs]
    elif isinstance(refs, (list, tuple)):
        items = list(refs)
    else:
        fail("%s 必须是列表：%r" % (label, refs))
    out: list[str] = []
    for item in items:
        if isinstance(item, str):
            path = item.strip()
        elif isinstance(item, dict):
            path = str(item.get("path") or item.get("file") or item.get("image") or "").strip()
        else:
            path = ""
        if not path:
            fail("%s 含空路径：%r" % (label, item))
        out.append(path)
    if len(out) < min_refs:
        fail("%s 至少需要 %d 张，当前 %d 张" % (label, min_refs, len(out)))
    if len(out) > max_refs:
        fail("%s 最多 %d 张，当前 %d 张（超出会稀释身份/触发克隆）" % (label, max_refs, len(out)))
    return out


def validate_picture_refs(prompt: str, count: int, *, label: str = "<Picture N>",
                          require: bool = False) -> dict:
    """Validate H3 ``<Picture N>`` tags against the number of reference images.

    ``<Picture N>`` maps to ref slot ``N-1`` (scene board is slot 0 / Picture 1).
    """
    tags = sorted({int(m) for m in PICTURE_RE.findall(prompt or "")})
    warnings: list[str] = []
    if tags and max(tags) > int(count):
        fail("提示词引用了 <Picture %d>，但只挂了 %d 张参考图（<Picture N> 对应槽位 N-1）"
             % (max(tags), int(count)),
             fix="补齐参考图或修正 <Picture N> 编号；槽位顺序即 Picture 编号顺序")
    if count and not tags:
        msg = "提示词未出现 <Picture N>；H3 r2v/i2v 建议显式引用（场景板 <Picture 1>）"
        if require:
            fail(msg)
        warnings.append(msg)
    return {"tags": tags, "count": int(count), "warnings": warnings,
            "mapping": {n: n - 1 for n in tags}}


def validate_image_refs(prompt: str, count: int, *, label: str = "<imageN>") -> dict:
    """Validate Qwen edit ``<imageN>`` tags (``<image1>`` = edit target slot 0)."""
    tags = sorted({int(m) for m in IMAGE_REF_RE.findall(prompt or "")})
    warnings: list[str] = []
    if tags and max(tags) > int(count):
        fail("提示词引用了 <image%d>，但只挂了 %d 张参考图（<imageN> 对应槽位 N-1）"
             % (max(tags), int(count)),
             fix="补齐参考图或修正 <imageN>；image_1 必须是编辑目标")
    if count and not tags:
        warnings.append("提示词未写 <imageN>（散文式可接受：按槽位顺序喂图，image_1=编辑目标）")
    return {"tags": tags, "count": int(count), "warnings": warnings,
            "mapping": {n: n - 1 for n in tags}}


def normalize_refmods(refmods: Any, *, max_slots: int = REFMOD_MAX_SLOTS) -> list[dict]:
    """Normalise RefMod specs: ``[{name, strength, copies}]``; names like ``characters/character_a``."""
    if refmods is None:
        return []
    if isinstance(refmods, (str, dict)):
        items: list[Any] = [refmods]
    elif isinstance(refmods, (list, tuple)):
        items = list(refmods)
    else:
        fail("refmods 必须是列表：%r" % (refmods,))
    out: list[dict] = []
    for item in items:
        if isinstance(item, str):
            raw_name, strength, copies = item, 1.0, 1
        elif isinstance(item, dict):
            raw_name = str(item.get("name") or item.get("file") or "")
            strength = item.get("strength", 1.0)
            copies = item.get("copies", 1)
        else:
            fail("refmods 项必须是 str 或 dict：%r" % (item,))
        name = raw_name.strip().replace("\\", "/")
        if name.endswith(".safetensors"):
            name = name[: -len(".safetensors")]
        if not name or name == "(none)":
            continue
        try:
            st = float(strength)
            cp = int(copies)
        except (TypeError, ValueError):
            fail("RefMod %s 的 strength/copies 非法：%r/%r" % (name, strength, copies))
        if not (0.0 <= st <= 1.0):
            fail("RefMod %s 的 strength=%s 超出 0–1" % (name, st))
        if not (1 <= cp <= 10):
            fail("RefMod %s 的 copies=%s 超出 1–10" % (name, cp))
        out.append({"name": name, "strength": st, "copies": cp})
    if len(out) > max_slots:
        fail("RefMod 最多 %d 个槽位，当前 %d 个" % (max_slots, len(out)))
    return out


def refmod_loader_inputs(items: Sequence[dict], *, max_total_tokens: int = 0,
                         show_info: bool = False) -> dict:
    """Inputs for ``MiniMaxH3RefModsLoader`` (8 slots, unused slots = ``(none)``)."""
    out: dict[str, Any] = {"show_info": bool(show_info), "max_total_tokens": int(max_total_tokens)}
    for i in range(1, REFMOD_MAX_SLOTS + 1):
        if i <= len(items):
            it = items[i - 1]
            nm, st, cp = it["name"], float(it["strength"]), int(it.get("copies", 1))
        else:
            nm, st, cp = "(none)", 1.0, 1
        out["mod_%d" % i] = nm
        out["strength_%d" % i] = st
        out["copies_%d" % i] = cp
        out["components_%d" % i] = "All"
    return out


CURVE_DIRECTIONS = ("constant", "concept_at_start", "concept_at_middle", "concept_at_end", "concept_at_ends")
CURVE_SHAPES = ("linear", "ease", "sigmoid", "tanh", "quadratic", "cubic", "exponential", "stair", "elastic", "bump", "dip")
# Default base for the optional corrector builder.  The public starter ships no
# corrector recipe, so callers must pass the base they actually trained on.
H3_MERGE_BASE = ""


def add_refmod_loader(graph: dict, items: Sequence[dict], *, nid: str = "refmod_loader",
                      max_total_tokens: int = 0, show_info: bool = False) -> str:
    """Add ``MiniMaxH3RefModsLoader`` for normalised RefMod items."""
    add_node(graph, nid, "MiniMaxH3RefModsLoader",
             **refmod_loader_inputs(items, max_total_tokens=max_total_tokens, show_info=show_info))
    return str(nid)


def validate_refmod_curve(*, retention: float = 1.0, curve_direction: str = "constant",
                          curve_shape: str = "linear", curve_value: float = 1.0,
                          scramble_seed: int = -1) -> dict:
    try:
        ret = float(retention)
        val = float(curve_value)
        seed = int(scramble_seed)
    except (TypeError, ValueError):
        fail("RefMod curve 参数非法：retention=%r curve_value=%r scramble_seed=%r"
             % (retention, curve_value, scramble_seed))
    if not (0.0 <= ret <= 1.0):
        fail("RefMod retention=%s 超出 0–1（1.0 全保留 / 0.7 部分 / 0.4 属性 / 0.15 弱 / 0 关闭）" % ret)
    if not (0.0 <= val <= 1.0):
        fail("RefMod curve_value=%s 超出 0–1" % val)
    direction = validate_choice(curve_direction, CURVE_DIRECTIONS, label="refmod.curve_direction")
    shape = validate_choice(curve_shape, CURVE_SHAPES, label="refmod.curve_shape")
    if seed < -1:
        fail("RefMod scramble_seed 必须 ≥ -1，收到 %s" % seed)
    return {"retention": ret, "curve_direction": direction, "curve_shape": shape,
            "curve_value": val, "scramble_seed": seed}


def wire_refmod_bridge(graph: dict, model_ref: Sequence, items: Sequence[dict], *,
                       retention: float = 1.0, curve_direction: str = "constant",
                       curve_shape: str = "linear", curve_value: float = 1.0,
                       scramble_seed: int = -1, enable: bool = True,
                       max_total_tokens: int = 0,
                       loader_id: str = "refmod_loader",
                       bridge_id: str = "refmod_bridge") -> tuple[list, str]:
    """Series RefMod wiring: ``RefModsLoader → ContinuumBridge → Director.model``."""
    if not items:
        fail("wire_refmod_bridge：refmods 不能为空")
    curve = validate_refmod_curve(retention=retention, curve_direction=curve_direction,
                                  curve_shape=curve_shape, curve_value=curve_value,
                                  scramble_seed=scramble_seed)
    loader = add_refmod_loader(graph, items, nid=loader_id, max_total_tokens=max_total_tokens)
    add_node(graph, bridge_id, "MiniMaxH3RefModContinuumBridge",
             model=[str(model_ref[0]), int(model_ref[1])], mods=link(loader),
             enable=bool(enable), **curve)
    return link(bridge_id), loader


def normalize_corrector(corrector: Any, *, default_file: str = H3_CORRECTOR_FILE) -> dict | None:
    """Normalise a corrector spec to ``{file, strength, budget_fraction, ...}``."""
    if not corrector:
        return None
    if isinstance(corrector, str):
        spec: dict = {"file": corrector}
    elif isinstance(corrector, dict):
        spec = dict(corrector)
    else:
        fail("corrector 必须是 str 或 dict：%r" % (corrector,))
    file = str(spec.get("file") or spec.get("name") or spec.get("corrector") or default_file).strip()
    if not file:
        fail("corrector 缺 file（需显式指定 corrector 权重文件）")
    try:
        strength = float(spec.get("strength", 1.0))
        budget = float(spec.get("budget_fraction", 0.5))
        floor = float(spec.get("velocity_floor", 0.001))
        start_step = int(spec.get("start_step", 0))
        end_step = int(spec.get("end_step", -1))
    except (TypeError, ValueError):
        fail("corrector 参数非法：%r" % (spec,))
    if not (0.0 <= strength <= 2.0):
        fail("corrector strength=%s 超出 0–2" % strength)
    if not (0.05 <= budget <= 1.0):
        fail("corrector budget_fraction=%s 超出 0.05–1.0（常用 0.5）" % budget)
    if not (0.0001 <= floor <= 1.0):
        fail("corrector velocity_floor=%s 超出 0.0001–1.0" % floor)
    if start_step < 0 or start_step > 1000 or end_step < -1 or end_step > 1000:
        fail("corrector start_step/end_step 非法：%s/%s" % (start_step, end_step))
    return {"file": file, "strength": strength, "budget_fraction": budget,
            "velocity_floor": floor, "start_step": start_step, "end_step": end_step}


def add_corrector_nodes(graph: dict, model_ref: Sequence, corrector: Any, *,
                        loader_id: str = "corrector_load",
                        apply_id: str = "corrector_apply") -> tuple[list, dict | None]:
    """``LoadH3Corrector → ApplyH3Corrector(model)`` (place after SigmaShift / before guider)."""
    spec = normalize_corrector(corrector)
    if spec is None:
        return [str(model_ref[0]), int(model_ref[1])], None
    add_node(graph, loader_id, "LoadH3Corrector", corrector=spec["file"])
    add_node(graph, apply_id, "ApplyH3Corrector",
             model=[str(model_ref[0]), int(model_ref[1])], corrector=link(loader_id),
             strength=spec["strength"], budget_fraction=spec["budget_fraction"],
             velocity_floor=spec["velocity_floor"], start_step=spec["start_step"],
             end_step=spec["end_step"])
    return link(apply_id), spec


# --------------------------------------------------------------------------- H3 video graph helpers
DIRECTOR_TASK_TYPES = {
    "t2v": "t2v — 文生视频(Text to Video)",
    "i2v": "i2v — 图生视频(Image to Video)",
    "fl2v": "fl2v — 首尾帧生视频(First-Last Frame)",
    "r2v": "r2v — 参考主体生视频(Reference to Video)",
    "mixed": "mixed — 混合模式(Mixed Segments)",
}


def task_type_for(kinds: Iterable[str]) -> str:
    """Pick ``MiniMaxH3Director.task_type`` from segment/group kinds."""
    uniq = set(str(k) for k in kinds)
    if not uniq:
        fail("没有 group，无法决定 Director task_type")
    if uniq == {"r2v"}:
        return DIRECTOR_TASK_TYPES["r2v"]
    if uniq == {"i2v"}:
        return DIRECTOR_TASK_TYPES["i2v"]
    if uniq == {"fl2v"}:
        return DIRECTOR_TASK_TYPES["fl2v"]
    if uniq == {"t2v"}:
        return DIRECTOR_TASK_TYPES["t2v"]
    return DIRECTOR_TASK_TYPES["mixed"]


def add_h3_loaders(graph: dict, *, base: str, clip: str, vae: str, audio_vae: str,
                   clip_type: str = "minimax", loras: Iterable[Any] | None = None,
                   prefix: str = "lora") -> tuple[list, list[str]]:
    """Add UNET/CLIP/video-VAE/audio-VAE + LoRA chain; return (model_ref, lora_ids)."""
    add_node(graph, "unet", "UNETLoader", unet_name=base, weight_dtype="default")
    add_node(graph, "clip", "CLIPLoader", clip_name=clip, type=clip_type, device="default")
    add_node(graph, "vae_video", "VAELoader", vae_name=vae)
    add_node(graph, "vae_audio", "VAELoader", vae_name=audio_vae)
    return build_model_chain(graph, "unet", loras, prefix=prefix)


def add_h3_shift(graph: dict, model_ref: Sequence, shift: Sequence[float],
                 *, nid: str = "sigma_shift") -> list:
    """Add ``MiniMaxH3SigmaShift`` after LoRA and before guider/corrector."""
    sv, sa = normalize_shift(shift)
    add_node(graph, nid, "MiniMaxH3SigmaShift",
             model=[str(model_ref[0]), int(model_ref[1])], shift_video=sv, shift_audio=sa)
    return link(nid)


def add_load_images(graph: dict, paths: Sequence[str], *, prefix: str = "img") -> list[str]:
    """Add one ``LoadImage`` per unique path (dedup) and return node ids in order."""
    ids: list[str] = []
    by_path: dict[str, str] = {}
    for path in paths:
        p = str(path)
        if p in by_path:
            ids.append(by_path[p])
            continue
        nid = "%s_%d" % (prefix, len(by_path) + 1)
        add_node(graph, nid, "LoadImage", image=p)
        by_path[p] = nid
        ids.append(nid)
    return ids


def add_h3_reference_video(graph: dict, *, prompt: str, width: int, height: int,
                           length: int, ref_ids: Sequence[str],
                           ref_image_size: str = "match", nid: str = "reference_to_video",
                           clip_id: str = "clip", vae_id: str = "vae_video",
                           audio_vae_id: str = "vae_audio") -> dict:
    """``MiniMaxH3ReferenceToVideo`` (positive=[nid,0], latent=[nid,1])."""
    if not ref_ids:
        fail("MiniMaxH3ReferenceToVideo 至少需要 1 张参考图")
    if len(ref_ids) > 9:
        fail("MiniMaxH3ReferenceToVideo 最多 9 张参考图，当前 %d 张" % len(ref_ids))
    inputs: dict[str, Any] = {
        "clip": link(clip_id), "vae": link(vae_id), "audio_vae": link(audio_vae_id),
        "prompt": prompt, "width": int(width), "height": int(height),
        "length": int(length), "ref_image_size": str(ref_image_size),
    }
    for i, rid in enumerate(ref_ids):
        inputs["ref_images.ref_image_%d" % i] = link(rid)
    add_node(graph, nid, "MiniMaxH3ReferenceToVideo", **inputs)
    return {"node": nid, "positive": link(nid, 0), "latent": link(nid, 1)}


def add_h3_image_to_video(graph: dict, *, prompt: str, width: int, height: int,
                          length: int, first_id: str | None = None,
                          last_id: str | None = None, nid: str = "image_to_video",
                          clip_id: str = "clip", vae_id: str = "vae_video") -> dict:
    """``MiniMaxH3ImageToVideo`` (positive=[nid,0], latent=[nid,1])."""
    inputs: dict[str, Any] = {
        "clip": link(clip_id), "vae": link(vae_id), "prompt": prompt,
        "width": int(width), "height": int(height), "length": int(length),
    }
    if first_id:
        inputs["first_frame"] = link(first_id)
    if last_id:
        inputs["last_frame"] = link(last_id)
    add_node(graph, nid, "MiniMaxH3ImageToVideo", **inputs)
    return {"node": nid, "positive": link(nid, 0), "latent": link(nid, 1)}


def add_h3_guides(graph: dict, *, positive_ref: Sequence, latent_ref: Sequence,
                  first_id: str | None = None, last_id: str | None = None,
                  nid: str = "add_guide", vae_id: str = "vae_video") -> list:
    """Optional ``MiniMaxH3AddGuide`` chain (frame_idx=0 first / -1 last).

    The current ``MiniMaxH3ImageToVideo`` already accepts ``first_frame`` /
    ``last_frame`` directly; this helper exists for legacy/experimental wiring
    (``use_add_guide=True``) and mirrors the old ``i2va_guide`` template.
    """
    pos = [str(positive_ref[0]), int(positive_ref[1])]
    if first_id:
        add_node(graph, nid, "MiniMaxH3AddGuide", positive=pos, latent=link(latent_ref[0], latent_ref[1]),
                 vae=link(vae_id), image=link(first_id), frame_idx=0)
        pos = link(nid)
        nid = nid + "_last"
    if last_id:
        add_node(graph, nid, "MiniMaxH3AddGuide", positive=pos, latent=link(latent_ref[0], latent_ref[1]),
                 vae=link(vae_id), image=link(last_id), frame_idx=-1)
        pos = link(nid)
    return pos



# --------------------------------------------------------------------------- accelerator policy (C01/C02)
def infer_base_accel_kind(base: str | None) -> str:
    """Classify a video base into ``none|turbo|fast|8turbo|8step|merged_turbo``."""
    n = str(base or "").lower()
    if not n:
        return "none"
    if "merge" in n:
        return "merged_turbo"
    if "8turbo" in n:
        return "8turbo"
    if "8step" in n or "8-step" in n:
        return "8step"
    if "fast" in n:
        return "fast"
    if "turbo" in n:
        return "turbo"
    return "none"


def infer_lora_accel_kind(loras: Iterable[Any] | None) -> str:
    """Classify LoRA acceleration: ``none|pika|8step|4step|turbo``."""
    names = [n.lower() for n in lora_names(loras)]
    joined = " ".join(names)
    if "pika" in joined:
        return "pika"
    if any(t in joined for t in ("8step", "8-step", "8turbo", "pdd_acc")):
        return "8step"
    if any(t in joined for t in ("4step", "4-step")):
        return "4step"
    if "turbo" in joined:
        return "turbo"
    return "none"


def min_steps_for_base(base: str | None, base_accel_kind: str | None = None) -> int:
    """Minimum steps implied by an accelerated base (8 for turbo/fast/8step/merge)."""
    kind = base_accel_kind or infer_base_accel_kind(base)
    if kind in ACCEL_KINDS:
        return 8
    return 1


def _accel_loras(loras: Iterable[Any] | None) -> list[str]:
    out = []
    for name in lora_names(loras):
        low = name.lower()
        if "pika" in low:
            continue
        if any(t in low for t in ("turbo", "8step", "8-step", "8turbo", "4step", "4-step",
                                  "pdd_acc")):
            out.append(name)
    return out


def check_accelerator_policy(base: str | None, loras: Iterable[Any] | None, *,
                             accelerator_kind: str | None = None,
                             steps: int | None = None,
                             pika_mode: str = "lcm6",
                             fl2va: bool | None = None,
                             require_pika_lora: bool = True,
                             label: str = "video") -> dict:
    """Enforce C01 (Pika vs accel) and C02 (steps ≥ declared) for video graphs.

    Returns ``{accelerator_kind, base_accel_kind, lora_accel_kind, pika,
    pika_loras, min_steps, pika_mode}``.  Raises :class:`GraphValidationError`.
    """
    names = lora_names(loras)
    pika_loras = [n for n in names if is_pika_lora(n)]
    accel_loras = _accel_loras(loras)
    base_kind = infer_base_accel_kind(base)
    lora_kind = infer_lora_accel_kind(loras)
    declared = str(accelerator_kind).strip().lower() if accelerator_kind else None
    if declared == "":
        declared = None
    pika_on = declared == "pika" or bool(pika_loras)

    # ---------------- C01: Pika × accelerated base / LoRA
    if pika_on:
        if base_kind != "none":
            fail("C01：Pika 与加速底模互斥——base=%s（%s）+ pika LoRA=%s；"
                 "turbo/fast/merge/8step 等加速底模不配 Pika"
                 % (base, base_kind, pika_loras),
                 fix="去掉 Pika，或换非加速底模（ref2va_pruned / fl2va_pruned 等）")
        if accel_loras:
            fail("C01：Pika 与加速 LoRA 互斥——pika=%s 同挂加速 LoRA=%s"
                 % (pika_loras, accel_loras),
                 fix="Pika 路径只挂 pika + style/action LoRA，不挂 turbo/8step LoRA")
        if declared in ACCEL_KINDS:
            fail("C01：accelerator_kind=%s 与 pika 冲突" % declared)
        if require_pika_lora and not pika_loras:
            fail("accelerator_kind=pika 但 loras 里没有 pika LoRA",
                 fix="挂 pika_h3_flex_ref2va_v1_bf16.safetensors@1.0（fl2va/i2va 用 fl2va 版）")
        if len(pika_loras) > 1:
            fail("只能挂 1 个 pika LoRA，收到 %s" % pika_loras)
        if pika_loras and fl2va is not None:
            want = "fl2va" if fl2va else "ref2va"
            other = "ref2va" if fl2va else "fl2va"
            if want not in pika_loras[0].lower():
                fail("Pika LoRA 与底模/模式不匹配：%s 模式需要 *pika_h3_flex_%s*，收到 %s"
                     % (want, want, pika_loras[0]),
                     fix="ref2va 用 pika_h3_flex_ref2va_v1_bf16.safetensors；fl2va/i2va 用 pika_h3_flex_fl2va_v1_bf16.safetensors（pilot）")
            if other in pika_loras[0].lower():
                fail("Pika LoRA 与底模/模式不匹配：%s 模式误用了 %s" % (want, pika_loras[0]))
        min_steps = 6 if pika_mode == "lcm6" else 8
        if steps is not None:
            s = int(steps)
            if pika_mode == "lcm6":
                if s != 6:
                    fail("C02：Pika lcm6 档 steps 必须 = 6（ManualSigmas 7 点 = 6 步），收到 %d" % s,
                         fix="accelerator_mode=lcm6 + steps=6 + ManualSigmas 7 点")
            elif s < 8:
                fail("C02：Pika euler 档 steps 必须 ≥ 8，收到 %d" % s,
                     fix="Pika 走 lcm6（6 步）或 euler≥8")
        return {"accelerator_kind": "pika", "base_accel_kind": base_kind,
                "lora_accel_kind": "pika", "pika": True, "pika_loras": pika_loras,
                "min_steps": min_steps, "pika_mode": pika_mode, "declared": declared}

    # ---------------- non-Pika consistency
    if declared == "none" and base_kind != "none":
        fail("accelerator_kind=none 与底模不一致：%s 属 %s；按 registry 填 accelerator_kind 或换底模"
             % (base, base_kind))
    if declared in ACCEL_KINDS:
        if base_kind == "none" and not accel_loras:
            fail("accelerator_kind=%s 但底模与 LoRA 均无加速来源：base=%s" % (declared, base),
                 fix="检查 recipe 的 base/loras 与 accelerator_kind 是否一致")
        if declared == "merged_turbo" and base_kind != "merged_turbo":
            fail("accelerator_kind=merged_turbo 只能用于 Merge 底模，收到 base=%s（%s）" % (base, base_kind))
        if declared == "8turbo" and base_kind != "8turbo" and not any("8turbo" in n.lower() for n in names):
            fail("accelerator_kind=8turbo 与 base/LoRA 不一致：%s" % base)
        if declared == "fast" and base_kind != "fast":
            fail("accelerator_kind=fast 与底模不一致：%s（%s）" % (base, base_kind))
        if declared == "8step" and base_kind != "8step" and not any("8step" in n.lower() for n in names):
            fail("accelerator_kind=8step 与 base/LoRA 不一致：%s" % base)
        if declared == "turbo" and base_kind not in ("turbo", "merged_turbo") \
                and not any(t in " ".join(names).lower() for t in ("turbo", "8step", "4step")):
            fail("accelerator_kind=turbo 与 base/LoRA 不一致：%s" % base)
    eff = declared if declared in ACCEL_KINDS else (lora_kind if lora_kind != "none" else base_kind)
    lora_min = min_steps_from_loras(loras)
    min_steps = max(min_steps_for_base(base, base_kind), lora_min)
    if steps is not None and int(steps) < min_steps:
        fail("C02：步数 %d < 最低 %d（底模 %s 属 %s，需 ≥%d；LoRA 声明 ≥%d）"
             % (int(steps), min_steps, base, base_kind,
                min_steps_for_base(base, base_kind), lora_min),
             fix="按 recipe 显式步数：加速底模/8step LoRA ≥8、4step LoRA ≥4")
    return {"accelerator_kind": eff, "base_accel_kind": base_kind,
            "lora_accel_kind": lora_kind, "pika": False, "pika_loras": [],
            "min_steps": min_steps, "pika_mode": None, "declared": declared}


def ensure_pika_lora(loras: Iterable[Any] | None, *, fl2va: bool = False,
                     pika_lora: str | None = None,
                     require: bool = True) -> list[dict]:
    """Return LoRA list with the Pika adapter first (Pika before style/action).

    ``loras`` holds style/action LoRAs; a Pika LoRA may be included explicitly
    or is prepended automatically.  Mismatched variants raise.
    """
    specs = norm_loras(loras)
    default = PIKA_FL2VA_LORA if fl2va else PIKA_REF2VA_LORA
    pika = [s for s in specs if is_pika_lora(s["name"])]
    rest = [s for s in specs if not is_pika_lora(s["name"])]
    if pika_lora:
        pika = [{"name": str(pika_lora), "strength": 1.0}] + [p for p in pika if p["name"] != pika_lora]
    if len(pika) > 1:
        fail("只能挂 1 个 pika LoRA，收到 %s" % [p["name"] for p in pika])
    if not pika:
        if not require:
            return rest
        pika = [{"name": default, "strength": 1.0}]
    name = pika[0]["name"].lower()
    want = "fl2va" if fl2va else "ref2va"
    if want not in name or (("ref2va" if fl2va else "fl2va") in name):
        fail("Pika LoRA 与模式不匹配：%s 模式需要 *pika_h3_flex_%s*，收到 %s"
             % (want, want, pika[0]["name"]),
             fix="ref2va 用 pika_h3_flex_ref2va_v1_bf16.safetensors；fl2va/i2va 用 pika_h3_flex_fl2va_v1_bf16.safetensors（pilot）")
    return pika + rest


# --------------------------------------------------------------------------- LoRA family checks (C09)
def check_lora_family(loras: Iterable[Any] | None, family: str, *,
                      context: str = "image") -> list[str]:
    """Reject cross-family LoRAs (C09).  Returns the list of LoRA names."""
    names = lora_names(loras)
    joined = " ".join(names).lower()

    def hits(tokens: Iterable[str]) -> list[str]:
        toks = [t.lower() for t in tokens]
        return [n for n in names if any(t in n.lower() for t in toks)]

    if family == "h3_image":
        bad = hits(H3_VIDEO_LORA_TOKENS)
        if bad:
            fail("C09：H3 Image 不能挂 H3 视频/动作 LoRA：%s" % bad,
                 fix="图像只用图像 LoRA；视频/动作/质感 LoRA 不用于图像")
        bad = hits(QWEN_IMAGE_LORA_TOKENS)
        if bad:
            fail("C09：H3 Image 不能挂 Qwen 图 LoRA：%s" % bad,
                 fix="H3 Image 用 H3 图像 LoRA；Qwen LoRA 配 Qwen 底模")
        bad = hits(("moss_image", "klein", "z-image", "zit"))
        if bad:
            fail("C09：H3 Image 不能挂其他家族 LoRA：%s" % bad)
    elif family == "h3_video":
        bad = hits(QWEN_IMAGE_LORA_TOKENS)
        if bad:
            fail("C09：H3 视频不能挂 Qwen 图 LoRA：%s" % bad,
                 fix="视频只用 H3 视频 LoRA；Qwen 图 LoRA 配 Qwen 底模")
        bad = hits(H3_IMAGE_LORA_TOKENS)
        if bad:
            fail("C09：H3 视频不能挂 H3 图像 LoRA：%s" % bad)
        bad = hits(("moss_image", "klein", "z-image", "zit"))
        if bad:
            fail("C09：H3 视频不能挂其他家族 LoRA：%s" % bad)
    elif family == "qwen_image":
        bad = hits(H3_VIDEO_LORA_TOKENS)
        if bad:
            fail("C09：Qwen 图不能挂 H3 视频 LoRA：%s" % bad,
                 fix="Qwen 图只用 Qwen 兼容 LoRA；H3 视频 LoRA 配 H3 视频底模")
        bad = hits(H3_IMAGE_LORA_TOKENS)
        if bad:
            fail("C09：Qwen 图不能挂 H3 图像 LoRA：%s" % bad)
        bad = hits(("moss_image", "klein", "z-image", "zit"))
        if bad:
            fail("C09：Qwen 图不能挂其他家族 LoRA：%s" % bad)
    elif family == "moss":
        bad = hits(H3_VIDEO_LORA_TOKENS) + hits(("pika", "qwen21", "klein"))
        if bad:
            fail("C09：moss 不能挂 H3/Qwen/其他家族 LoRA：%s" % bad)
        bad = hits(("moss_image_edit",))
        if bad:
            fail("C23：moss 编辑轨全禁，t2i 不挂编辑 LoRA：%s" % bad,
                 fix="moss 只做文生图；关键帧编辑走 qwen_edit / h3img_edit")
    elif family == "flux2":
        bad = hits(H3_VIDEO_LORA_TOKENS) + hits(("moss_image", "pika"))
        if bad:
            fail("C09：flux2 不能挂 H3/其他家族 LoRA：%s" % bad)
    elif family == "zimage":
        bad = hits(H3_VIDEO_LORA_TOKENS) + hits(("moss_image", "pika"))
        if bad:
            fail("C09：zimage 不能挂 H3/其他家族 LoRA：%s" % bad)
    return names


# --------------------------------------------------------------------------- meta
_META_DEFAULTS: dict[str, Any] = {
    "builder": "",
    "builder_version": BUILDER_VERSION,
    "engine": "",
    "toolchain": "comfy",
    "base": None,
    "clip": None,
    "clip_type": None,
    "vae": None,
    "audio_vae": None,
    "loras": [],
    "steps": None,
    "cfg": None,
    "sampler": None,
    "scheduler": None,
    "shift": None,
    "size": None,
    "frames": None,
    "requested_frames": None,
    "snapped_frames": None,
    "duration_sec": None,
    "fps": None,
    "seed": None,
    "accelerator_kind": "none",
    "quality_profile": "production",
    "negative": "",
    "negative_wired": False,
    "warnings": [],
}


def build_meta(**fields: Any) -> dict:
    """Build a standard metadata dict (manifest / combo_hash friendly)."""
    meta = copy.deepcopy(_META_DEFAULTS)
    for key, value in fields.items():
        if key in ("loras", "warnings"):
            meta[key] = list(value or [])
        elif key == "size" and value is not None:
            meta[key] = [int(value[0]), int(value[1])]
        elif key == "shift" and value is not None:
            meta[key] = [float(value[0]), float(value[1])]
        else:
            meta[key] = value
    return meta


# --------------------------------------------------------------------------- graph validation
LINK_TYPES = {
    "MODEL", "CLIP", "VAE", "CONDITIONING", "LATENT", "IMAGE", "AUDIO", "MASK",
    "SIGMAS", "SAMPLER", "NOISE", "GUIDER", "H3_CORRECTOR", "H3_REF_MODS",
    "MMX_DIR_GROUP", "VIDEO", "COMFY_MATCHTYPE_V3", "MINIMAX_H3_COND",
}
MODEL_ENUM_KEYS = {"unet_name", "clip_name", "vae_name", "lora_name", "corrector"}
_SKIP_ENUM_KEYS = {"image", "file", "video", "audio", "folder"}


def _spec_type(spec: Any) -> Any:
    if isinstance(spec, (list, tuple)) and spec:
        return spec[0]
    return None


def _spec_opts(spec: Any) -> dict:
    if isinstance(spec, (list, tuple)) and len(spec) > 1 and isinstance(spec[1], dict):
        return spec[1]
    return {}


def _autogrow_slot_type(spec: Any) -> str:
    tpl = _spec_opts(spec).get("template") or {}
    req = (tpl.get("input") or {}).get("required") or {}
    for _name, ispec in req.items():
        st = _spec_type(ispec)
        if isinstance(st, str):
            return st
    return ""


def _check_link(problems: list[str], graph: dict, object_info: dict | None,
                nid: str, cls: str, key: str, value: Any, expected: str) -> None:
    if not (isinstance(value, (list, tuple)) and len(value) == 2
            and isinstance(value[0], (str, int)) and not isinstance(value[0], bool)
            and isinstance(value[1], int) and not isinstance(value[1], bool)):
        problems.append("节点 %s(%s) 的 %s 不是合法链接 [node_id, slot]：%r" % (nid, cls, key, value))
        return
    target_id, slot = str(value[0]), int(value[1])
    target = graph.get(target_id)
    if not isinstance(target, dict):
        problems.append("节点 %s(%s) 的 %s 引用了不存在的节点 %s" % (nid, cls, key, target_id))
        return
    if object_info is None:
        return
    tinfo = object_info.get(target.get("class_type"))
    if not isinstance(tinfo, dict):
        return
    outs = tinfo.get("output") or []
    if outs and (slot < 0 or slot >= len(outs)):
        problems.append("节点 %s(%s) 的 %s 引用 %s[%d]，但 %s 只有 %d 个输出"
                        % (nid, cls, key, target_id, slot, target.get("class_type"), len(outs)))
        return
    if not outs or expected in ("COMFY_MATCHTYPE_V3", "*", "", None):
        return
    received = outs[slot]
    if received in ("COMFY_MATCHTYPE_V3", "*"):
        return
    if received == expected:
        return
    if expected == "CONDITIONING" and received in ("CONDITIONING", "MINIMAX_H3_COND"):
        return
    if expected in ("H3_REF_MODS",) and received == "H3_REF_MODS":
        return
    problems.append("类型不匹配：节点 %s(%s).%s 需要 %s，但 %s(%s)[%d] 输出 %s"
                    % (nid, cls, key, expected, target_id, target.get("class_type"), slot, received))


def _check_scalar(problems: list[str], nid: str, cls: str, key: str, spec: Any, value: Any) -> None:
    st = _spec_type(spec)
    opts = _spec_opts(spec)
    if st == "COMBO" or isinstance(st, list):
        options = st if isinstance(st, list) else (opts.get("options") or [])
        if options and value not in options:
            if key.split(".")[-1] in MODEL_ENUM_KEYS:
                problems.append("节点 %s(%s) 的 %s=%r 不在服务器可选模型/枚举中" % (nid, cls, key, value))
            else:
                problems.append("节点 %s(%s) 的 %s=%r 不在允许枚举中" % (nid, cls, key, value))
    elif st in ("INT", "FLOAT"):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            problems.append("节点 %s(%s) 的 %s 应为 %s，收到 %r" % (nid, cls, key, st, value))
        else:
            if "min" in opts and value < opts["min"]:
                problems.append("节点 %s(%s) 的 %s=%s < min %s" % (nid, cls, key, value, opts["min"]))
            if "max" in opts and value > opts["max"]:
                problems.append("节点 %s(%s) 的 %s=%s > max %s" % (nid, cls, key, value, opts["max"]))
    elif st == "BOOLEAN":
        if not isinstance(value, bool):
            problems.append("节点 %s(%s) 的 %s 应为 BOOLEAN，收到 %r" % (nid, cls, key, value))
    elif st == "STRING":
        if not isinstance(value, str):
            problems.append("节点 %s(%s) 的 %s 应为 STRING，收到 %r" % (nid, cls, key, value))


def _check_dynamic(problems: list[str], graph: dict, object_info: dict | None,
                   nid: str, cls: str, key: str, spec: Any, value: Any,
                   inputs: dict, path: str) -> None:
    opts = _spec_opts(spec)
    options = [o for o in (opts.get("options") or []) if isinstance(o, dict)]
    keys = [o.get("key") for o in options]
    if keys and value not in keys:
        problems.append("节点 %s(%s) 的 %s=%r 不在允许选项 %s 中" % (nid, cls, path, value, keys))
        return
    selected = next((o for o in options if o.get("key") == value), None)
    if selected is None:
        return
    nested = selected.get("inputs") or {}
    nested_req = nested.get("required") or {}
    nested_opt = nested.get("optional") or {}
    for nk, nspec in nested_req.items():
        full = "%s.%s" % (path, nk)
        if full not in inputs:
            problems.append("节点 %s(%s) 缺必填输入 %s（%s=%r 的嵌套输入）" % (nid, cls, full, path, value))
            continue
        nst = _spec_type(nspec)
        if nst == "COMFY_DYNAMICCOMBO_V3":
            _check_dynamic(problems, graph, object_info, nid, cls, nk, nspec, inputs[full], inputs, full)
        elif isinstance(nst, str) and nst in LINK_TYPES:
            _check_link(problems, graph, object_info, nid, cls, full, inputs[full], nst)
        else:
            _check_scalar(problems, nid, cls, full, nspec, inputs[full])
    for full in [k for k in inputs if k.startswith(path + ".")]:
        nk = full[len(path) + 1:]
        nspec = nested_req.get(nk) or nested_opt.get(nk)
        if nspec is None:
            problems.append("节点 %s(%s) 有未知嵌套输入 %s" % (nid, cls, full))
            continue
        if full == "%s.%s" % (path, nk) and nk in nested_req:
            continue  # already checked above
        nst = _spec_type(nspec)
        if nst == "COMFY_DYNAMICCOMBO_V3":
            _check_dynamic(problems, graph, object_info, nid, cls, nk, nspec, inputs[full], inputs, full)
        elif isinstance(nst, str) and nst in LINK_TYPES:
            _check_link(problems, graph, object_info, nid, cls, full, inputs[full], nst)
        else:
            _check_scalar(problems, nid, cls, full, nspec, inputs[full])


def _check_spec(problems: list[str], graph: dict, object_info: dict | None,
                nid: str, cls: str, key: str, spec: Any, inputs: dict, *,
                required: bool) -> None:
    st = _spec_type(spec)
    opts = _spec_opts(spec)
    if st == "COMFY_AUTOGROW_V3":
        tpl = opts.get("template") or {}
        min_slots = int(tpl.get("min") or 0)
        if min_slots > 0:
            prefix = tpl.get("prefix")
            names = tpl.get("names") or []
            present = 0
            for k in inputs:
                if not k.startswith(key + "."):
                    continue
                slot = k.split(".", 1)[1]
                if names:
                    ok = slot in names
                elif prefix:
                    ok = slot.startswith(prefix)
                else:
                    ok = True
                if ok:
                    present += 1
            if present < min_slots:
                problems.append("节点 %s(%s) 的 %s 至少需要 %d 个槽位，当前 %d 个"
                                % (nid, cls, key, min_slots, present))
        return
    if key not in inputs:
        if required:
            problems.append("节点 %s(%s) 缺必填输入 %s" % (nid, cls, key))
        return
    value = inputs[key]
    if st == "COMFY_DYNAMICCOMBO_V3":
        _check_dynamic(problems, graph, object_info, nid, cls, key, spec, value, inputs, key)
        return
    if isinstance(st, str) and st in LINK_TYPES:
        _check_link(problems, graph, object_info, nid, cls, key, value, st)
        return
    if st == "COMBO" or isinstance(st, list):
        if cls in ("LoadImage", "LoadAudio", "LoadVideo") and key in _SKIP_ENUM_KEYS:
            return
        _check_scalar(problems, nid, cls, key, spec, value)
        return
    _check_scalar(problems, nid, cls, key, spec, value)


def validate_graph(graph: dict, object_info: dict | None = None, *,
                   allow_missing_nodes: bool = False) -> list[str]:
    """Validate a ComfyUI API graph against ``/object_info`` (dry-run, no GPU).

    Checks: node class exists, required inputs present (autogrow min=0 exempt),
    link shape/targets/output types, model/LoRA/VAE enums, dynamic-combo nested
    required inputs (e.g. SaveVideo ``format.codec``), scalar ranges, and
    unknown inputs.  Returns a list of human-readable problems (empty = OK).
    """
    problems: list[str] = []
    if not isinstance(graph, dict) or not graph:
        return ["graph 必须是非空 dict"]
    for nid, n in graph.items():
        if not isinstance(n, dict) or not n.get("class_type"):
            problems.append("节点 %s 缺 class_type" % nid)
        elif not isinstance(n.get("inputs"), dict):
            problems.append("节点 %s(%s) 的 inputs 必须是 dict" % (nid, n.get("class_type")))
    if problems:
        return problems
    oi = object_info if isinstance(object_info, dict) and object_info else None
    for nid, n in graph.items():
        nid = str(nid)
        cls = str(n["class_type"])
        inputs = n["inputs"]
        if oi is None:
            # structural link checks only
            for key, value in inputs.items():
                if isinstance(value, (list, tuple)):
                    _check_link(problems, graph, None, nid, cls, key, value, "")
            continue
        info = oi.get(cls)
        if info is None:
            if not allow_missing_nodes:
                problems.append("节点 %s 的 class_type %s 不在目标服务器 /object_info 中" % (nid, cls))
            continue
        in_spec = info.get("input") or {}
        required = in_spec.get("required") or {}
        optional = in_spec.get("optional") or {}
        known = set(required) | set(optional)
        for key, spec in required.items():
            _check_spec(problems, graph, oi, nid, cls, key, spec, inputs, required=True)
        for key, spec in optional.items():
            if key in inputs:
                _check_spec(problems, graph, oi, nid, cls, key, spec, inputs, required=False)
        for key, value in inputs.items():
            if key in known:
                continue
            base = key.split(".", 1)[0]
            if base not in known:
                problems.append("节点 %s(%s) 有未知输入 %s" % (nid, cls, key))
                continue
            spec = required.get(base) or optional.get(base)
            if _spec_type(spec) == "COMFY_AUTOGROW_V3":
                slot_type = _autogrow_slot_type(spec)
                _check_link(problems, graph, oi, nid, cls, key, value, slot_type)
            # dotted keys of dynamic combos are validated in _check_dynamic
    return problems


def assert_valid_graph(graph: dict, object_info: dict | None = None, *,
                       allow_missing_nodes: bool = False) -> dict:
    """Raise :class:`GraphValidationError` if :func:`validate_graph` finds issues."""
    problems = validate_graph(graph, object_info, allow_missing_nodes=allow_missing_nodes)
    if problems:
        raise GraphValidationError(
            "graph 校验失败（%d 项）：%s" % (len(problems), "；".join(problems[:8])),
            fix="按问题清单修节点/输入/模型名；graph 必须能被目标 ComfyUI 的 /object_info 接受",
            errors=problems,
        )
    return graph


def graph_classes(graph: dict) -> list[str]:
    return [str((n or {}).get("class_type") or "") for n in (graph or {}).values()]


def graph_nodes_of(graph: dict, class_type: str) -> list[tuple[str, dict]]:
    return [(str(nid), n) for nid, n in (graph or {}).items()
            if isinstance(n, dict) and n.get("class_type") == class_type]
