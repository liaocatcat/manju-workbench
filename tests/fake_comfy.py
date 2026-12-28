#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Fake ComfyUI HTTP server for hermetic tests (M2 extended).

Implements the subset of the ComfyUI 0.45.0 HTTP API the workbench uses:
  GET  /system_stats
  GET  /queue
  GET  /history[/{prompt_id}]
  GET  /object_info[/{node}]
  GET  /models                (list of model kinds)
  GET  /models/<kind>         (list of model files)
  POST /prompt
  POST /interrupt             (optional targeted {"prompt_id": ...})
  POST /free
  POST /queue                 ({"clear": true} or {"delete": [ids]})
  POST /upload/image          (multipart: image + overwrite/type/subfolder)
  GET  /view?filename=&subfolder=&type=

No GPU, no torch, no external deps.  Behaviour is controllable through
``FakeComfy.behavior`` so tests can exercise success / failure / timeout /
reject / OOM / empty-output / cancel / busy-foreign / transient-5xx paths.

When ``tests/fixtures/comfy_object_info_subset.json`` exists its ``nodes``
(real ComfyUI 0.45.0 schemas, enums and model lists) are merged over the
built-in fallback schemas.  When ``tests/fixtures/media/`` exists, ``/view``
serves those real media bytes (PNG + MP4) instead of the tiny placeholders.

Usage (tests):
    with FakeComfy() as fake:
        url = fake.url            # http://127.0.0.1:<random port>
        fake.behavior["finish_after_polls"] = 2
        ... run client ...
        fake.state.requests       # recorded POST /prompt bodies
        fake.state.calls          # every (method, path, body) call

Usage (manual, for UI development; never bind 8188 in tests):
    python tests/fake_comfy.py --port 18188
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import re
import socketserver
import threading
import time
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# --------------------------------------------------------------------------- paths
TESTS_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = TESTS_DIR / "fixtures"
OBJECT_INFO_FIXTURE = FIXTURES_DIR / "comfy_object_info_subset.json"
MEDIA_DIR = FIXTURES_DIR / "media"

# 1x1 transparent PNG (fallback when no media fixture exists)
_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)
# Minimal placeholder bytes for video (fallback when no media fixture exists)
_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64


def _make_wav(seconds: float = 0.5, sr: int = 48000, channels: int = 2) -> bytes:
    """Tiny valid WAV (silence) used as the SaveAudio placeholder in tests."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(b"\x00\x00" * channels * int(sr * seconds))
    return buf.getvalue()


_AUDIO = _make_wav()

# --------------------------------------------------------------------------- model pool
# Neutral example model pool (public starter / test fixtures).  No private or
# adult model names are shipped; tests that need extra enums can extend this.
DEFAULT_MODELS = {
    "diffusion_models": [
        "minimax_h3_any_base.safetensors",
        "minimax_h3_merge_base.safetensors",
        "minimax_h3_turbo_base.safetensors",
        "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
        "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
        "minimax_h3_image_pruned_w4a8.safetensors",
        "qwen_image_2.1_base_int8.safetensors",
        "moss_image_sft_int8_convrot.safetensors",
        "acestep_v1.5_turbo.safetensors",
        "flux-2-klein-9b.safetensors",
        "missing_model.safetensors",
    ],
    "loras": [
        "action_combat_lora.safetensors",
        "action_motion_repair_lora.safetensors",
        "action_speed_slider_lora.safetensors",
        "minimax_h3_image_style_lora.safetensors",
        "pika_h3_flex_ref2va_v1_bf16.safetensors",
        "pika_h3_flex_fl2va_v1_bf16.safetensors",
        "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors",
        "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors",
        "QI2\\Viggle\\Qwen-Image-2.1-viggle-turbo-v0.2.1-6step-lora-r128.safetensors",
        "VNCCS_QI2_PoseStudioV1.1.safetensors",
        "qwen21-turbo-r128-comfy.safetensors",
        "h3_r2anime_v1.safetensors",
        "minimax_h3_lms_v1.0_r64.safetensors",
    ],
    "text_encoders": [
        "qwen3.5_9b_int8_convrot.safetensors",
        "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
        "qwen3vl_8b_int8_convrot.safetensors",
        "qwen_3_4b_heretic.safetensors",
        "p-h3-image_text_encoder_w4a8.safetensors",
        "qwen_4b_ace15.safetensors",
    ],
    "vae": [
        "ace_1.5_vae.safetensors",
        "ae.safetensors",
        "flux2-vae_small.safetensors",
        "minimax_h3_audio_vae_fp32.safetensors",
        "minimax_h3_image_vae_fp16.safetensors",
        "minimax_h3_video_vae_fp16.safetensors",
        "qwen_image_2.1_vae_bf16.safetensors",
    ],
    "model_patches": [
        "qwen_image_2.1_fun_controlnet_union_int8_convrot.safetensors",
        "minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors",
    ],
    "h3_correctors": ["h3_corrector.safetensors"],
    "latent_upscale_models": ["minimax_h3_latent_upscaler_3d_fp16.safetensors"],
    "upscale_models": [
        "4x-UltraSharp.pth",
        "minimax_h3_latent_upscaler_3d_conv_v1_bf16.safetensors",
    ],
    "vae_approx": [
        "taeh3.safetensors",
        "taesd3_decoder.safetensors",
        "taesd3_encoder.safetensors",
    ],
    "refmods": ["characters/character_a.safetensors"],
}

# --------------------------------------------------------------------------- node fallback schemas
# Only used when tests/fixtures/comfy_object_info_subset.json is absent; the
# fixture (live 0.45.0 schemas) overrides these entries when present.
_CLIP_TYPES = ["minimax", "qwen_image", "moss_image", "flux2", "lumina2", "stable_diffusion", "sd3", "wan"]
_SAMPLERS = ["euler", "res_multistep", "lcm", "er_sde", "dpmpp_2m", "euler_ancestral"]
_SCHEDULERS = ["simple", "beta", "normal", "karras", "sgm_uniform", "exponential"]
_DIRECTOR_TASK_TYPES = [
    "t2v — 文生视频(Text to Video)",
    "i2v — 图生视频(Image to Video)",
    "fl2v — 首尾帧生视频(First-Last Frame)",
    "r2v — 参考主体生视频(Reference to Video)",
    "v2v — 视频转视频(Video to Video)",
    "rv2v — 参考素材改视频(Reference Video Edit)",
    "mixed — 混合模式(Mixed Segments)",
]
_CURVE_DIRECTIONS = ["constant", "concept_at_start", "concept_at_middle", "concept_at_end", "concept_at_ends"]
_CURVE_SHAPES = ["linear", "ease", "sigmoid", "tanh", "quadratic", "cubic", "exponential", "stair", "elastic", "bump", "dip"]


def _refmod_enum() -> list[str]:
    out = ["(none)"]
    for p in DEFAULT_MODELS["refmods"]:
        name = p.replace("\\", "/")
        if name.endswith(".safetensors"):
            name = name[: -len(".safetensors")]
        out.append(name)
    return out


def _schema(required: dict | None = None, optional: dict | None = None,
            output: list | None = None, output_name: list | None = None) -> dict:
    return {
        "input": {"required": required or {}, "optional": optional or {}},
        "output": output or [],
        "output_name": output_name or [],
    }


def _autogrow(prefix: str = "", names: list[str] | None = None, *, min_slots: int = 0,
              max_slots: int = 9, template_type: str = "IMAGE") -> list:
    tpl: dict = {"input": {"required": {"item": [template_type, {}]}}, "min": min_slots}
    if names:
        tpl["names"] = names
    else:
        tpl["prefix"] = prefix
        tpl["max"] = max_slots
    return ["COMFY_AUTOGROW_V3", {"template": tpl}]


def _dyn_combo(options: list[str]) -> list:
    """Minimal COMFY_DYNAMICCOMBO_V3 with empty nested required inputs."""
    return ["COMFY_DYNAMICCOMBO_V3", {"options": [{"key": k, "inputs": {"required": {}}} for k in options]}]


def _default_node_schemas() -> dict:
    models = DEFAULT_MODELS
    refmod_enum = _refmod_enum()
    mod_required: dict = {"show_info": ["BOOLEAN", {"default": False}]}
    mod_optional: dict = {"max_total_tokens": ["INT", {"default": 0}]}
    for i in range(1, 9):
        mod_required[f"mod_{i}"] = [list(refmod_enum), {}]
        mod_required[f"strength_{i}"] = ["FLOAT", {"default": 1.0}]
        mod_required[f"copies_{i}"] = ["INT", {"default": 1}]
        mod_optional[f"components_{i}"] = [["All", "Visual", "Audio"], {"default": "All"}]
    save_video_codec = _dyn_combo(["auto", "h264", "av1", "prores"])
    save_video_format = ["COMFY_DYNAMICCOMBO_V3", {"options": [
        {"key": "auto", "inputs": {"required": {"codec": save_video_codec}}},
        {"key": "mp4", "inputs": {"required": {"codec": save_video_codec}}},
        {"key": "mkv", "inputs": {"required": {"codec": save_video_codec}}},
        {"key": "webm", "inputs": {"required": {"codec": save_video_codec}}},
        {"key": "mov", "inputs": {"required": {"codec": save_video_codec}}},
    ]}]
    return {
        "UNETLoader": _schema(
            {"unet_name": [list(models["diffusion_models"]), {}],
             "weight_dtype": [["default", "fp8_e4m3fn", "fp8_e4m3fn_fast", "fp8_e5m2"], {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "CLIPLoader": _schema(
            {"clip_name": [list(models["text_encoders"]), {}], "type": [list(_CLIP_TYPES), {}]},
            {"device": [["default", "cpu"], {}]},
            output=["CLIP"], output_name=["CLIP"]),
        "VAELoader": _schema(
            {"vae_name": [list(models["vae"]), {}]},
            output=["VAE"], output_name=["VAE"]),
        "LoraLoaderModelOnly": _schema(
            {"model": ["MODEL", {}], "lora_name": [list(models["loras"]), {}],
             "strength_model": ["FLOAT", {"default": 1.0}]},
            output=["MODEL"], output_name=["MODEL"]),
        "KSampler": _schema(
            {"model": ["MODEL", {}], "seed": ["INT", {}], "steps": ["INT", {}],
             "cfg": ["FLOAT", {}], "sampler_name": [list(_SAMPLERS), {}],
             "scheduler": [list(_SCHEDULERS), {}], "positive": ["CONDITIONING", {}],
             "negative": ["CONDITIONING", {}], "latent_image": ["LATENT", {}],
             "denoise": ["FLOAT", {}]},
            output=["LATENT"], output_name=["LATENT"]),
        "KSamplerSelect": _schema({"sampler_name": [list(_SAMPLERS), {}]},
                                  output=["SAMPLER"], output_name=["SAMPLER"]),
        "BasicScheduler": _schema(
            {"model": ["MODEL", {}], "scheduler": [list(_SCHEDULERS), {}],
             "steps": ["INT", {}], "denoise": ["FLOAT", {}]},
            output=["SIGMAS"], output_name=["SIGMAS"]),
        "BasicGuider": _schema(
            {"model": ["MODEL", {}], "conditioning": ["CONDITIONING", {}]},
            output=["GUIDER"], output_name=["GUIDER"]),
        "CFGGuider": _schema(
            {"model": ["MODEL", {}], "positive": ["CONDITIONING", {}],
             "negative": ["CONDITIONING", {}], "cfg": ["FLOAT", {}]},
            output=["GUIDER"], output_name=["GUIDER"]),
        "SamplerCustomAdvanced": _schema(
            {"noise": ["NOISE", {}], "guider": ["GUIDER", {}], "sampler": ["SAMPLER", {}],
             "sigmas": ["SIGMAS", {}], "latent_image": ["LATENT", {}]},
            output=["LATENT", "LATENT"], output_name=["output", "denoised_output"]),
        "RandomNoise": _schema({"noise_seed": ["INT", {}]}, output=["NOISE"], output_name=["NOISE"]),
        "ManualSigmas": _schema({"sigmas": ["STRING", {}]}, output=["SIGMAS"], output_name=["SIGMAS"]),
        "VAEDecode": _schema({"samples": ["LATENT", {}], "vae": ["VAE", {}]},
                             output=["IMAGE"], output_name=["IMAGE"]),
        "VAEDecodeAudio": _schema({"samples": ["LATENT", {}], "vae": ["VAE", {}]},
                                  output=["AUDIO"], output_name=["AUDIO"]),
        "SaveImage": _schema({"images": ["IMAGE", {}], "filename_prefix": ["STRING", {}]},
                             output=["IMAGE"], output_name=["images"]),
        "LoadImage": _schema({"image": [["P1.png", "P2.png"], {"image_upload": True}]},
                             output=["IMAGE", "MASK"], output_name=["IMAGE", "MASK"]),
        "CLIPTextEncode": _schema({"text": ["STRING", {}], "clip": ["CLIP", {}]},
                                  output=["CONDITIONING"], output_name=["CONDITIONING"]),
        "ConditioningZeroOut": _schema({"conditioning": ["CONDITIONING", {}]},
                                       output=["CONDITIONING"], output_name=["CONDITIONING"]),
        "EmptyLatentImage": _schema({"width": ["INT", {}], "height": ["INT", {}], "batch_size": ["INT", {}]},
                                    output=["LATENT"], output_name=["LATENT"]),
        "EmptySD3LatentImage": _schema({"width": ["INT", {}], "height": ["INT", {}], "batch_size": ["INT", {}]},
                                       output=["LATENT"], output_name=["LATENT"]),
        "EmptyFlux2LatentImage": _schema({"width": ["INT", {}], "height": ["INT", {}], "batch_size": ["INT", {}]},
                                         output=["LATENT"], output_name=["LATENT"]),
        "EmptyMiniMaxH3LatentAV": _schema({"width": ["INT", {}], "height": ["INT", {}], "length": ["INT", {}]},
                                          output=["LATENT"], output_name=["LATENT"]),
        "SkipLayerGuidanceDiTSimple": _schema(
            {"model": ["MODEL", {}], "double_layers": ["STRING", {}], "single_layers": ["STRING", {}],
             "start_percent": ["FLOAT", {}], "end_percent": ["FLOAT", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "ModelSamplingAuraFlow": _schema(
            {"model": ["MODEL", {}], "shift": ["FLOAT", {}]},
            {"sampling": [["flow", "img_to_img_velocity"], {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "MiniMaxH3ImageConditioning": _schema(
            {"clip": ["CLIP", {}], "prompt": ["STRING", {}], "width": ["INT", {}], "height": ["INT", {}]},
            {"vae": ["VAE", {}], "images": _autogrow("image_", max_slots=16)},
            output=["CONDITIONING", "LATENT"], output_name=["positive", "LATENT"]),
        "PH3ImageConditioning": _schema(
            {"clip": ["CLIP", {}], "prompt": ["STRING", {}], "width": ["INT", {}], "height": ["INT", {}]},
            {"vae": ["VAE", {}], "images": _autogrow(names=[f"image_{i}" for i in range(1, 10)], max_slots=9)},
            output=["CONDITIONING", "LATENT"], output_name=["positive", "LATENT"]),
        "MiniMaxH3ReferenceToVideo": _schema(
            {"clip": ["CLIP", {}], "prompt": ["STRING", {}], "width": ["INT", {}], "height": ["INT", {}],
             "length": ["INT", {}], "ref_image_size": [["match", "max"], {}]},
            {"vae": ["VAE", {}], "audio_vae": ["VAE", {}],
             "ref_images": _autogrow("ref_image_", max_slots=9)},
            output=["CONDITIONING", "LATENT"], output_name=["positive", "LATENT"]),
        "MiniMaxH3ImageToVideo": _schema(
            {"clip": ["CLIP", {}], "vae": ["VAE", {}], "prompt": ["STRING", {}],
             "width": ["INT", {}], "height": ["INT", {}], "length": ["INT", {}]},
            {"first_frame": ["IMAGE", {}], "last_frame": ["IMAGE", {}]},
            output=["CONDITIONING", "LATENT"], output_name=["positive", "LATENT"]),
        "MiniMaxH3AddGuide": _schema(
            {"positive": ["CONDITIONING", {}], "latent": ["LATENT", {}], "frame_idx": ["INT", {}]},
            {"vae": ["VAE", {}], "audio_vae": ["VAE", {}], "image": ["IMAGE", {}], "audio": ["AUDIO", {}]},
            output=["CONDITIONING"], output_name=["positive"]),
        "MiniMaxH3SigmaShift": _schema(
            {"model": ["MODEL", {}], "shift_video": ["FLOAT", {}], "shift_audio": ["FLOAT", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "MiniMaxH3Director": _schema(
            {"model": ["MODEL", {}], "video_vae": ["VAE", {}], "audio_vae": ["VAE", {}],
             "clip": ["CLIP", {}], "task_type": [list(_DIRECTOR_TASK_TYPES), {}],
             "global_prompt": ["STRING", {}], "bd_grp_sample": ["BDGROUP", {}],
             "cfg": ["FLOAT", {}], "seed": ["INT", {}], "frame_rate": ["FLOAT", {}],
             "width": ["INT", {}], "height": ["INT", {}], "ref_max_size": ["INT", {}],
             "total_frames": ["INT", {}], "timeline_data": ["STRING", {}]},
            {"i2v_groups": ["MMX_DIR_GROUP", {}], "r2v_groups": ["MMX_DIR_GROUP", {}],
             "refine": ["MMX_DIR_REFINE", {}], "bd_grp_advanced": ["BDGROUP", {}],
             "steps": ["INT", {}], "sampler": [list(_SAMPLERS), {}],
             "scheduler": [list(_SCHEDULERS), {}], "shift_video": ["FLOAT", {}],
             "shift_audio": ["FLOAT", {}], "bd_grp_perf": ["BDGROUP", {}],
             "clear_vram_between_segments": ["BOOLEAN", {}],
             "clear_vram_before_refine": ["BOOLEAN", {}],
             "export_source_images": ["BOOLEAN", {}], "sigmas": ["SIGMAS", {}]},
            output=["IMAGE", "AUDIO", "FLOAT", "INT", "IMAGE", "STRING", "IMAGE"],
            output_name=["images", "audio", "fps", "frame_count", "source_images", "report", "images_pre_refine"]),
        "MiniMaxH3DirectorGroupReferenceToVideo": _schema(
            {"prompt": ["STRING", {}], "duration_sec": ["FLOAT", {}],
             "ref_image_size": [["match", "1024", "1280", "1536", "max"], {}]},
            {"ref_images": _autogrow("ref_image_", max_slots=9)},
            output=["MMX_DIR_GROUP"], output_name=["group"]),
        "MiniMaxH3DirectorGroupImageToVideo": _schema(
            {"prompt": ["STRING", {}], "duration_sec": ["FLOAT", {}]},
            {"first_frame": ["IMAGE", {}], "last_frame": ["IMAGE", {}]},
            output=["MMX_DIR_GROUP"], output_name=["group"]),
        "MiniMaxH3DirectorGroupsCombine": _schema(
            {},
            {"groups": _autogrow("group_", max_slots=100, template_type="MMX_DIR_GROUP")},
            output=["MMX_DIR_GROUP"], output_name=["groups"]),
        "MiniMaxH3RefModsLoader": _schema(mod_required, mod_optional,
                                          output=["H3_REF_MODS", "STRING"], output_name=["mods", "prompt_hint"]),
        "MiniMaxH3RefModApply": _schema(
            {"conditioning": ["COMFY_MATCHTYPE_V3", {}], "mods": ["H3_REF_MODS", {}],
             "override": ["BOOLEAN", {}], "retention": ["FLOAT", {}],
             "curve_direction": [list(_CURVE_DIRECTIONS), {}], "scramble_seed": ["INT", {}],
             "curve_shape": [list(_CURVE_SHAPES), {}], "curve_value": ["FLOAT", {}]},
            output=["COMFY_MATCHTYPE_V3", "IMAGE"], output_name=["conditioning", "curve graph"]),
        "MiniMaxH3RefModContinuumBridge": _schema(
            {"model": ["MODEL", {}], "mods": ["H3_REF_MODS", {}], "enable": ["BOOLEAN", {}],
             "retention": ["FLOAT", {}], "curve_direction": [list(_CURVE_DIRECTIONS), {}],
             "curve_shape": [list(_CURVE_SHAPES), {}], "curve_value": ["FLOAT", {}],
             "scramble_seed": ["INT", {}]},
            output=["MODEL", "H3_REF_MODS", "STRING"], output_name=["model", "mods", "status"]),
        "LoadH3Corrector": _schema({"corrector": [list(models["h3_correctors"]), {}]},
                                   output=["H3_CORRECTOR"], output_name=["H3_CORRECTOR"]),
        "ApplyH3Corrector": _schema(
            {"model": ["MODEL", {}], "corrector": ["H3_CORRECTOR", {}], "strength": ["FLOAT", {}],
             "budget_fraction": ["FLOAT", {}], "velocity_floor": ["FLOAT", {}],
             "start_step": ["INT", {}], "end_step": ["INT", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "MiniMaxH3TurboLoRA": _schema(
            {"model": ["MODEL", {}], "lora_name": [list(models["loras"]), {}],
             "strength": ["FLOAT", {}], "low_vram": ["BOOLEAN", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "QwenImage21Cache": _schema(
            {"model": ["MODEL", {}], "device": [["auto", "gpu", "cpu", "off"], {}],
             "dtype": [["default", "int8", "int4"], {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "TextEncodeQwenImage21": _schema(
            {"clip": ["CLIP", {}], "prompt": ["STRING", {}], "negative_prompt": ["STRING", {}],
             "resolution": ["INT", {}],
             "images": _autogrow(names=[f"image_{i}" for i in range(1, 17)], max_slots=16)},
            {"vae": ["VAE", {}]},
            output=["CONDITIONING", "CONDITIONING", "LATENT"],
            output_name=["positive", "negative", "latent"]),
        "ModelAttentionBackend": _schema(
            {"model": ["MODEL", {}], "attention": [["comfy kitchen attention", "flash attention", "sage attention"], {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "MiniMaxChunkFeedForward": _schema(
            {"model": ["MODEL", {}], "chunks": ["INT", {}], "seq_threshold": ["INT", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "MiniMaxLowVRAMAttention": _schema(
            {"model": ["MODEL", {}], "head_chunks": ["INT", {}]},
            output=["MODEL"], output_name=["MODEL"]),
        "ReservedVRAMSetter": _schema(
            {"reserved": ["FLOAT", {}], "mode": [["manual", "auto"], {}], "seed": ["INT", {}],
             "auto_max_reserved": ["INT", {}], "clean_gpu_before": ["BOOLEAN", {}]},
            {"anything": ["*", {}]},
            output=["*", "INT", "FLOAT"], output_name=["anything", "reserved_mb", "reserved_gb"]),
        "CreateVideo": _schema(
            {"images": ["IMAGE", {}], "fps": ["FLOAT", {}]},
            {"audio": ["AUDIO", {}], "bit_depth": [["auto", 8, 10], {}],
             "color_space": [["sRGB", "HDR", "HDR PQ"], {}],
             "chroma_subsampling": [["auto", "444", "422", "420", "none"], {}],
             "codec": [["none", "auto", "h264", "av1"], {}]},
            output=["VIDEO"], output_name=["VIDEO"]),
        "SaveVideo": _schema(
            {"video": ["VIDEO", {}], "filename_prefix": ["STRING", {}], "format": save_video_format},
            {"codec": [["auto", "h264", "av1", "prores"], {}]},
            output=["VIDEO"], output_name=["video"]),
    }


# Legacy names list (kept for backwards compatibility with callers importing it).
DEFAULT_NODES = sorted(set(_default_node_schemas().keys()) | {
    "MiniMaxH3DirectorGroupImageToVideo", "MiniMaxH3DirectorGroupsCombine",
    "MiniMaxH3DirectorRefine", "MiniMaxH3RefModContinuumBridge", "MiniMaxH3RefModsLoader",
    "LoadH3Corrector", "ApplyH3Corrector", "MiniMaxH3TurboLoRA", "MiniMaxH3ImageToVideoTail",
    "ZImageFunControlnet", "ModelPatchLoader", "EmptyLatentImage", "EmptySD3LatentImage",
    "EmptyMiniMaxH3LatentAV", "ConditioningZeroOut", "TextEncodeQwenImage21",
    "QwenImage21Cache", "ResolutionSelector", "VAEEncode", "LoadImage", "MiniMaxH3AddGuide",
    "H3AudioRefineSampler", "H3AudioRefineMask", "MiniMaxH3AudioGuideFeather",
    "MinimaxH3LatentUpscaler3D", "H3SigmaRefiner", "H3TiledSampler",
    "MiniMaxH3DirectorGroupReferenceToVideo", "MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo",
})

# Backwards-compatible constants (kept; _is_video_graph now prefers Save nodes).
VIDEO_NODE_PREFIXES = ("MiniMaxH3",)
VIDEO_NODES = {"SaveVideo", "CreateVideo", "MiniMaxH3Unified", "MiniMaxH3TurboSampler"}
_IMAGE_ONLY_VIDEO_PREFIX_NODES = {
    "MiniMaxH3ImageConditioning", "PH3ImageConditioning", "MiniMaxH3SigmaShift",
    "MiniMaxH3TurboLoRA", "MiniMaxH3ImageToVideoTail",
}

_FIXTURE_NODES_CACHE: dict | None = None
_MEDIA_CACHE: dict | None = None


def _load_fixture_nodes() -> dict:
    """Load real /object_info subset if available; cached module-wide."""
    global _FIXTURE_NODES_CACHE
    if _FIXTURE_NODES_CACHE is not None:
        return _FIXTURE_NODES_CACHE
    nodes: dict = {}
    if OBJECT_INFO_FIXTURE.is_file():
        try:
            raw = json.loads(OBJECT_INFO_FIXTURE.read_text(encoding="utf-8"))
            src = raw.get("nodes") if isinstance(raw, dict) and isinstance(raw.get("nodes"), dict) else raw
            if isinstance(src, dict):
                for key, value in src.items():
                    if str(key).startswith("_") or not isinstance(value, dict):
                        continue
                    if "input" in value or "required" in value:
                        nodes[str(key)] = value
        except Exception:  # noqa: BLE001 - a broken fixture must not break the fake
            nodes = {}
    _FIXTURE_NODES_CACHE = nodes
    return nodes


def _build_object_info() -> dict:
    base = _default_node_schemas()
    out: dict = {}
    for name in DEFAULT_NODES:
        out[name] = base.get(name) or {"name": name, "input": {"required": {}, "optional": {}},
                                       "output": [], "output_name": []}
        out[name].setdefault("name", name)
    # merge real fixture schemas on top (live 0.45.0 truth)
    for name, schema in _load_fixture_nodes().items():
        merged = dict(schema)
        merged.setdefault("name", name)
        out[name] = merged
    return out


def _media_payloads() -> dict:
    """Return {'png': bytes, 'mp4': bytes, 'audio': bytes} preferring real fixture media."""
    global _MEDIA_CACHE
    if _MEDIA_CACHE is not None:
        return _MEDIA_CACHE
    png, mp4, audio = _PNG, _MP4, _AUDIO
    try:
        if MEDIA_DIR.is_dir():
            for cand in sorted(MEDIA_DIR.glob("*.png")):
                png = cand.read_bytes()
                break
            for cand in sorted(MEDIA_DIR.glob("*.mp4")):
                mp4 = cand.read_bytes()
                break
            for cand in sorted(MEDIA_DIR.glob("*.wav")):
                audio = cand.read_bytes()
                break
    except Exception:  # noqa: BLE001
        png, mp4, audio = _PNG, _MP4, _AUDIO
    _MEDIA_CACHE = {"png": png, "mp4": mp4, "audio": audio}
    return _MEDIA_CACHE


def _is_audio_graph(graph: dict) -> bool:
    """ACE-Step / SaveAudio graphs return an audio output bucket."""
    classes = [str((node or {}).get("class_type") or "") for node in (graph or {}).values()]
    return "SaveAudio" in classes


def _is_video_graph(graph: dict) -> bool:
    """Decide output kind from Save nodes first (robust for H3 image graphs)."""
    classes = [str((node or {}).get("class_type") or "") for node in (graph or {}).values()]
    if "SaveVideo" in classes or "CreateVideo" in classes:
        return True
    if "SaveImage" in classes:
        return False
    for cls in classes:
        if cls in VIDEO_NODES:
            return True
        if cls.startswith(VIDEO_NODE_PREFIXES) and cls not in _IMAGE_ONLY_VIDEO_PREFIX_NODES:
            return True
    return False


def _save_node_key(graph: dict, kind: str) -> str:
    wanted = {
        "video": ("SaveVideo", "CreateVideo"),
        "audio": ("SaveAudio",),
        "image": ("SaveImage",),
    }.get(str(kind), ("SaveImage",))
    for cls in wanted:
        for nid, node in (graph or {}).items():
            if str((node or {}).get("class_type") or "") == cls:
                return str(nid)
    return "5" if kind == "video" else "30"


def _now_ms() -> int:
    return int(time.time() * 1000)


class FakeComfyState:
    def __init__(self):
        self.prompts: dict[str, dict] = {}
        self.polls: dict[str, int] = {}
        self.requests: list[dict] = []          # POST /prompt bodies (legacy)
        self.calls: list[dict] = []             # every request: {method, path, body, query}
        self.uploads: dict[str, bytes] = {}     # uploaded input files
        self.deleted: list[str] = []            # POST /queue {"delete": [...]}
        self.queue_running: list[list] = []
        self.queue_pending: list[list] = []
        self.interrupted: list[str] = []
        self.freed = 0
        self.free_payloads: list[dict] = []
        self.foreign_prompt_id = "foreign-00000000-0000-0000-0000-000000000001"
        self.object_info = _build_object_info()
        self.models = {k: list(v) for k, v in DEFAULT_MODELS.items()}
        self.behavior = {
            "finish_after_polls": 1,      # history visible after N GET /history/{id}
            "fail_prompts": False,        # mark execution error
            "fail_mode": "error",         # error | oom | empty | reject
            "reject_message": "node error: missing model",
            "reject_status": 400,         # 400 (normal) or 200 with error body
            "hang": False,                # never finish
            "interrupt_delay_polls": 0,   # cancel after N polls
            "view_payload": None,         # override bytes
            "busy_foreign": False,        # external job occupying the GPU
            "transient_failures": 0,      # first N GETs return HTTP 503
        }

    def reset(self):
        self.prompts.clear()
        self.polls.clear()
        self.requests.clear()
        self.calls.clear()
        self.uploads.clear()
        self.deleted.clear()
        self.queue_running.clear()
        self.queue_pending.clear()
        self.interrupted.clear()
        self.freed = 0
        self.free_payloads.clear()

    def foreign_item(self) -> list:
        return [0, self.foreign_prompt_id,
                {"1": {"class_type": "KSampler", "inputs": {}}}, {}, []]

    def running_items(self) -> list:
        items = list(self.queue_running)
        if self.behavior.get("busy_foreign"):
            items = [self.foreign_item()] + items
        return items


class _FakeHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer without the slow reverse-DNS ``socket.getfqdn`` in bind.

    ``HTTPServer.server_bind`` calls ``socket.getfqdn(host)`` which can block for
    ~2s on Windows loopback; tests spin up dozens of fakes, so skip it.
    """

    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = int(port)


class FakeComfy:
    """Context manager / helper that runs the fake server in a background thread."""

    def __init__(self, port: int = 0, state: FakeComfyState | None = None):
        self.state = state or FakeComfyState()
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._requested_port = port
        self.url = ""

    # ------------------------------------------------------------------ handler
    def start(self):
        state = self.state

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):  # silence test output
                return

            # ---------- helpers
            def _send(self, code: int, payload, *, ctype="application/json"):
                if isinstance(payload, (dict, list)):
                    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                elif isinstance(payload, str):
                    raw = payload.encode("utf-8")
                else:
                    raw = payload
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read_raw(self) -> bytes:
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length else b""

            def _read_json(self) -> dict:
                raw = self._read_raw()
                if not raw:
                    return {}
                try:
                    data = json.loads(raw.decode("utf-8"))
                    return data if isinstance(data, dict) else {}
                except Exception:  # noqa: BLE001
                    return {}

            def _record(self, method: str, path: str, body=None, query=None):
                state.calls.append({"method": method, "path": path, "body": body, "query": query or {}})

            # ---------- history
            def _prompt_history(self, pid: str):
                rec = state.prompts.get(pid)
                if not rec or rec.get("deleted"):
                    return None
                state.polls[pid] = state.polls.get(pid, 0) + 1
                polls = state.polls[pid]
                now = _now_ms()

                def _dequeue():
                    state.queue_pending[:] = [it for it in state.queue_pending if it[1] != pid]
                    state.queue_running[:] = [it for it in state.queue_running if it[1] != pid]

                if pid in state.interrupted or (
                    state.behavior["interrupt_delay_polls"]
                    and polls >= state.behavior["interrupt_delay_polls"]
                    and not rec.get("done")
                ):
                    rec["done"] = True
                    if pid not in state.interrupted:
                        state.interrupted.append(pid)
                    _dequeue()
                    return {
                        "prompt_id": pid,
                        "status": {"status_str": "error", "completed": False,
                                   "messages": [["execution_start", {"prompt_id": pid, "timestamp": now}],
                                                ["execution_interrupted", {"prompt_id": pid, "timestamp": now}]]},
                        "outputs": {},
                    }
                if state.behavior["hang"]:
                    return None
                if polls < state.behavior["finish_after_polls"]:
                    return None
                if not rec.get("done"):
                    rec["done"] = True
                    _dequeue()
                    if state.behavior["fail_prompts"]:
                        mode = state.behavior["fail_mode"]
                        if mode == "empty":
                            rec["entry"] = {
                                "prompt_id": pid,
                                "status": {"status_str": "success", "completed": True,
                                           "messages": [["execution_start", {"prompt_id": pid, "timestamp": now}],
                                                        ["execution_success", {"prompt_id": pid, "timestamp": now}]]},
                                "outputs": {},
                            }
                        else:
                            msg = ("CUDA out of memory (fake)" if mode == "oom"
                                   else "node execution failed (fake)")
                            rec["entry"] = {
                                "prompt_id": pid,
                                "status": {"status_str": "error", "completed": False,
                                           "messages": [["execution_start", {"prompt_id": pid, "timestamp": now}],
                                                        ["execution_error", {
                                                            "prompt_id": pid, "node_id": "1",
                                                            "node_type": "KSampler",
                                                            "exception_message": msg,
                                                            "exception_type": "RuntimeError",
                                                            "timestamp": now}]]},
                                "outputs": {},
                            }
                    else:
                        graph = rec.get("graph") or {}
                        audio = _is_audio_graph(graph)
                        video = False if audio else _is_video_graph(graph)
                        if audio:
                            filename = "fake_%05d_.wav" % rec["number"]
                            node_key = _save_node_key(graph, "audio")
                            bucket = "audio"
                        else:
                            filename = ("fake_%05d_.mp4" % rec["number"]) if video else ("fake_%05d_.png" % rec["number"])
                            node_key = _save_node_key(graph, "video" if video else "image")
                            bucket = "videos" if video else "images"
                        rec["entry"] = {
                            "prompt_id": pid,
                            "status": {"status_str": "success", "completed": True,
                                       "messages": [["execution_start", {"prompt_id": pid, "timestamp": now}],
                                                    ["execution_success", {"prompt_id": pid, "timestamp": now}]]},
                            "outputs": {node_key: {bucket: [
                                {"filename": filename, "subfolder": "", "type": "output"}
                            ]}},
                        }
                return rec.get("entry")

            # ---------- GET
            def do_GET(self):
                url = urlparse(self.path)
                path = url.path.rstrip("/") or "/"
                query = {k: v[0] for k, v in parse_qs(url.query).items()}
                self._record("GET", path, query=query)
                if state.behavior.get("transient_failures", 0) > 0:
                    state.behavior["transient_failures"] -= 1
                    return self._send(503, {"error": {"type": "transient", "message": "fake transient 503"}})
                if path == "/system_stats":
                    return self._send(200, {"system": {"os": "fake", "comfyui_version": "fake-0.0",
                                                       "python_version": "3.13 (fake)"},
                                            "devices": [{"name": "fake-gpu", "type": "cuda",
                                                         "vram_total": 20 * 1024 ** 3,
                                                         "vram_free": 19 * 1024 ** 3}]})
                if path == "/queue":
                    return self._send(200, {"queue_running": state.running_items(),
                                            "queue_pending": list(state.queue_pending)})
                if path == "/history":
                    hist = {pid: rec["entry"] for pid, rec in state.prompts.items()
                            if rec.get("done") and rec.get("entry") and not rec.get("deleted")}
                    return self._send(200, hist)
                if path.startswith("/history/"):
                    pid = path.split("/history/", 1)[1]
                    entry = self._prompt_history(pid)
                    return self._send(200, {pid: entry} if entry else {})
                if path == "/object_info":
                    return self._send(200, state.object_info)
                if path.startswith("/object_info/"):
                    node = path.split("/object_info/", 1)[1]
                    return self._send(200, {node: state.object_info[node]} if node in state.object_info else {})
                if path == "/models":
                    return self._send(200, sorted(state.models.keys()))
                if path.startswith("/models/"):
                    kind = path.split("/models/", 1)[1].strip("/")
                    return self._send(200, list(state.models.get(kind, [])))
                if path == "/view":
                    filename = query.get("filename") or "fake.png"
                    subfolder = query.get("subfolder") or ""
                    ftype = query.get("type") or "output"
                    override = state.behavior.get("view_payload")
                    if override is not None:
                        return self._send(200, override, ctype="application/octet-stream")
                    # uploaded input files can be viewed back
                    key = f"{subfolder}/{filename}" if subfolder else filename
                    if key in state.uploads:
                        ctype = "image/png" if filename.lower().endswith((".png", ".jpg", ".jpeg", ".webp")) else "application/octet-stream"
                        return self._send(200, state.uploads[key], ctype=ctype)
                    media = _media_payloads()
                    if filename.lower().endswith((".wav", ".flac", ".mp3", ".ogg", ".m4a", ".aac", ".opus")):
                        return self._send(200, media["audio"], ctype="audio/wav")
                    if filename.lower().endswith((".mp4", ".webm", ".mov", ".mkv")):
                        return self._send(200, media["mp4"], ctype="video/mp4")
                    return self._send(200, media["png"], ctype="image/png")
                return self._send(404, {"error": "not found", "path": path})

            # ---------- POST
            def do_POST(self):
                url = urlparse(self.path)
                path = url.path.rstrip("/") or "/"
                ctype = self.headers.get("Content-Type") or ""
                if path == "/upload/image":
                    raw = self._read_raw()
                    self._record("POST", path, body=None)
                    parsed = _parse_multipart(ctype, raw)
                    file_info = parsed["files"].get("image")
                    if not file_info:
                        return self._send(400, {"error": "no image field"})
                    filename, content = file_info
                    subfolder = parsed["fields"].get("subfolder") or ""
                    filename = Path(filename.replace("\\", "/")).name or "upload.png"
                    key = f"{subfolder}/{filename}" if subfolder else filename
                    state.uploads[key] = content
                    return self._send(200, {"name": filename, "subfolder": subfolder,
                                            "type": parsed["fields"].get("type") or "input"})
                body = self._read_json()
                self._record("POST", path, body=body)
                if path == "/prompt":
                    state.requests.append(body)
                    graph = body.get("prompt")
                    if not isinstance(graph, dict) or not graph:
                        return self._send(400, {"error": {"type": "no_prompt", "message": "No prompt provided"},
                                                "node_errors": {}})
                    if state.behavior["fail_mode"] == "reject" and state.behavior["fail_prompts"]:
                        payload = {"error": {"type": "prompt_outputs_failed_validation",
                                             "message": state.behavior["reject_message"]},
                                   "node_errors": {"1": {"errors": [{"message": "fake reject"}]}}}
                        status = int(state.behavior.get("reject_status") or 400)
                        if status == 200:
                            payload["prompt_id"] = None
                        return self._send(status, payload)
                    pid = str(body.get("prompt_id") or uuid.uuid4().hex)
                    number = len(state.prompts) + 1
                    state.prompts[pid] = {"graph": graph, "number": number, "done": False}
                    state.queue_pending.append([number, pid, graph, {}, []])
                    return self._send(200, {"prompt_id": pid, "number": number, "node_errors": {}})
                if path == "/interrupt":
                    pid = body.get("prompt_id") if isinstance(body, dict) else None
                    if pid:
                        # targeted interrupt: only if that prompt is actually running
                        for item in list(state.queue_running):
                            if len(item) > 1 and item[1] == pid:
                                state.queue_running.remove(item)
                                state.interrupted.append(str(pid))
                                break
                    else:
                        # legacy global interrupt: interrupt the running item, else last submitted
                        if state.queue_running:
                            item = state.queue_running.pop(0)
                            state.interrupted.append(str(item[1]))
                        elif state.prompts:
                            state.interrupted.append(list(state.prompts)[-1])
                    return self._send(200, {})
                if path == "/free":
                    state.freed += 1
                    state.free_payloads.append(body if isinstance(body, dict) else {})
                    return self._send(200, {})
                if path == "/queue":
                    if isinstance(body, dict) and body.get("clear"):
                        state.queue_pending.clear()
                    if isinstance(body, dict) and body.get("delete"):
                        for pid in body.get("delete") or []:
                            pid = str(pid)
                            before = len(state.queue_pending)
                            state.queue_pending[:] = [it for it in state.queue_pending if it[1] != pid]
                            if len(state.queue_pending) < before:
                                state.deleted.append(pid)
                                if pid in state.prompts:
                                    state.prompts[pid]["deleted"] = True
                    return self._send(200, {})
                return self._send(404, {"error": "not found", "path": path})

        self._httpd = _FakeHTTPServer(("127.0.0.1", self._requested_port), Handler)
        self._httpd.daemon_threads = True
        self.url = "http://127.0.0.1:%d" % self._httpd.server_address[1]
        self._thread = threading.Thread(target=self._httpd.serve_forever,
                                        kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def __enter__(self):
        return self.start()

    def __exit__(self, exc_type, exc, tb):
        self.stop()
        return False


# --------------------------------------------------------------------------- multipart helper
def _parse_multipart(content_type: str, raw: bytes) -> dict:
    """Tiny stdlib multipart/form-data parser (files + fields).

    Returns {"fields": {name: str}, "files": {name: (filename, bytes)}}.
    """
    out: dict = {"fields": {}, "files": {}}
    if not raw:
        return out
    m = re.search(r'boundary=(?:"([^"]+)"|([^;]+))', content_type or "")
    if not m:
        return out
    boundary = (m.group(1) or m.group(2) or "").strip().encode("utf-8")
    if not boundary:
        return out
    delimiter = b"--" + boundary
    for part in raw.split(delimiter)[1:]:
        if part.startswith(b"--"):
            break
        part = part.lstrip(b"\r\n")
        if b"\r\n\r\n" not in part:
            continue
        head, body = part.split(b"\r\n\r\n", 1)
        if body.endswith(b"\r\n"):
            body = body[:-2]
        head_s = head.decode("utf-8", "replace")
        nm = re.search(r'name="([^"]*)"', head_s)
        if not nm:
            continue
        name = nm.group(1)
        fn = re.search(r'filename="([^"]*)"', head_s)
        if fn:
            out["files"][name] = (fn.group(1), body)
        else:
            out["fields"][name] = body.decode("utf-8", "replace")
    return out


def main():
    ap = argparse.ArgumentParser(description="Run fake ComfyUI server")
    ap.add_argument("--port", type=int, default=18188, help="use 18188 for manual UI work; never 8188 in tests")
    ap.add_argument("--finish-after", type=int, default=1)
    ap.add_argument("--fail", action="store_true")
    ap.add_argument("--fail-mode", default="error", choices=["error", "oom", "empty", "reject"])
    ap.add_argument("--hang", action="store_true")
    ap.add_argument("--busy-foreign", action="store_true")
    args = ap.parse_args()
    fake = FakeComfy(port=args.port)
    fake.state.behavior["finish_after_polls"] = args.finish_after
    fake.state.behavior["fail_prompts"] = args.fail
    fake.state.behavior["fail_mode"] = args.fail_mode
    fake.state.behavior["hang"] = args.hang
    fake.state.behavior["busy_foreign"] = args.busy_foreign
    fake.start()
    print("fake ComfyUI on", fake.url, flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        fake.stop()


if __name__ == "__main__":
    main()
