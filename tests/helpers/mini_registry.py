"""Minimal hermetic SFW registry for unit tests (no dependency on the real one)."""
from __future__ import annotations

import json
from pathlib import Path

H3_CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"
H3_VAE = "minimax_h3_video_vae_fp16.safetensors"
H3_AVAE = "minimax_h3_audio_vae_fp32.safetensors"
H3_IMG_VAE = "minimax_h3_image_vae_fp16.safetensors"
QWEN_CLIP = "qwen3vl_8b_int8_convrot.safetensors"
QWEN_VAE = "qwen_image_2.1_vae_bf16.safetensors"
MOSS_CLIP = "qwen3.5_9b_int8_convrot.safetensors"
MOSS_VAE = "flux2-vae_small.safetensors"
COB = "minimax_h3_any_base.safetensors"
MERGE = "minimax_h3_merge_base.safetensors"
TURBO = "minimax_h3_turbo_base.safetensors"
REF2VA = "minimax_h3_ref2va_pruned_int8_convrot.safetensors"
FL2VA = "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
H3IMG = "minimax_h3_image_pruned_w4a8.safetensors"
QWEN = "qwen_image_2.1_base_int8.safetensors"
MOSS = "moss_image_sft_int8_convrot.safetensors"
PIKA = "pika_h3_flex_ref2va_v1_bf16.safetensors"
TURBO8 = "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors"
DUST = "minimax_h3_image_style_lora.safetensors"
COMBAT = "action_combat_lora.safetensors"
MOTION_REPAIR = "action_motion_repair_lora.safetensors"
SPEED = "action_speed_slider_lora.safetensors"

MODELS = [
    {"id": COB, "file": COB, "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "none", "status": "reference", "available": True, "size_gb": 19.5},
    {"id": MERGE, "file": MERGE, "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "merged_turbo", "status": "candidate", "available": True, "size_gb": 19.6},
    {"id": TURBO, "file": TURBO, "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "turbo", "status": "active", "available": True, "size_gb": 20.2},
    {"id": REF2VA, "file": REF2VA, "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "none", "status": "active", "available": True, "size_gb": 19.5},
    {"id": FL2VA, "file": FL2VA, "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "none", "status": "active", "available": True, "size_gb": 19.5},
    {"id": H3IMG, "file": H3IMG, "kind": "diffusion_model", "family": "h3_image", "tasks": ["image"], "accelerator_kind": "none", "status": "active", "available": True, "size_gb": 11.7},
    {"id": QWEN, "file": QWEN, "kind": "diffusion_model", "family": "qwen", "tasks": ["image"], "accelerator_kind": "none", "status": "active", "available": True, "size_gb": 6.8},
    {"id": MOSS, "file": MOSS, "kind": "diffusion_model", "family": "moss", "tasks": ["image"], "accelerator_kind": "none", "status": "active", "available": True, "size_gb": 5.0},
    {"id": "missing_model.safetensors", "file": "missing_model.safetensors", "kind": "diffusion_model", "family": "h3", "tasks": ["video"], "accelerator_kind": "none", "status": "missing", "available": False},
    {"id": H3_CLIP, "file": H3_CLIP, "kind": "clip", "family": "h3", "status": "active", "available": True},
    {"id": QWEN_CLIP, "file": QWEN_CLIP, "kind": "clip", "family": "qwen", "status": "active", "available": True},
    {"id": MOSS_CLIP, "file": MOSS_CLIP, "kind": "clip", "family": "moss", "status": "active", "available": True},
    {"id": H3_VAE, "file": H3_VAE, "kind": "vae", "family": "h3", "status": "active", "available": True},
    {"id": H3_AVAE, "file": H3_AVAE, "kind": "vae", "family": "h3", "status": "active", "available": True},
    {"id": H3_IMG_VAE, "file": H3_IMG_VAE, "kind": "vae", "family": "h3_image", "status": "active", "available": True},
    {"id": QWEN_VAE, "file": QWEN_VAE, "kind": "vae", "family": "qwen", "status": "active", "available": True},
    {"id": MOSS_VAE, "file": MOSS_VAE, "kind": "vae", "family": "moss", "status": "active", "available": True},
    {"id": DUST, "file": DUST, "kind": "lora", "family": "h3_image", "group": "style", "architecture": "h3_image", "status": "reference", "available": True},
    {"id": PIKA, "file": PIKA, "kind": "lora", "family": "h3", "group": "accel", "architecture": "h3_video", "declared_min_steps": 6, "status": "active", "available": True},
    {"id": TURBO8, "file": TURBO8, "kind": "lora", "family": "h3", "group": "accel", "architecture": "h3_video", "declared_min_steps": 8, "status": "active", "available": True},
    {"id": COMBAT, "file": COMBAT, "kind": "lora", "family": "h3", "group": "action", "architecture": "h3_video", "status": "active", "available": True},
    {"id": MOTION_REPAIR, "file": MOTION_REPAIR, "kind": "lora", "family": "h3", "group": "action", "architecture": "h3_video", "status": "active", "available": True},
    {"id": SPEED, "file": SPEED, "kind": "lora", "family": "h3", "group": "action", "architecture": "h3_video", "status": "active", "available": True},
]


def _video(recipe_id: str, *, base: str, loras: list[dict] | None = None, steps: int = 20,
           cfg: float = 1.0, sampler: str = "res_multistep", size: list[int] | None = None,
           accelerator_kind: str = "none", motion: list[str] | None = None,
           passes: list[dict] | None = None, rating: list[str] | None = None,
           status: str = "active", refmod: bool = False, toolchain: str = "comfy") -> dict:
    block = {
        "base": base, "clip": H3_CLIP, "vae": H3_VAE, "audio_vae": H3_AVAE,
        "accelerator_kind": accelerator_kind, "loras": loras or [], "steps": steps,
        "cfg": cfg, "sampler": sampler, "scheduler": "simple", "shift": [12.0, 3.0],
        "size": size or [1152, 640], "frames": "17n+5", "quality_profile": "production",
        "refmod": refmod, "toolchain": toolchain,
    }
    out = {"schema_version": 1, "id": recipe_id, "kind": "video", "status": status,
           "name": recipe_id, "motion": motion or ["dialogue"], "content_rating": rating or ["sfw"],
           "toolchain": toolchain, "video": block,
           "provenance": {"source": "mini-registry", "license": "test"}}
    if passes:
        out["passes"] = passes
    return out


def _image(recipe_id: str, *, base: str, clip: str, vae: str, loras: list[dict],
           steps: int, cfg: float, lang: str, size: list[int],
           sizes: dict | None = None, min_mp: dict | None = None,
           status: str = "active", rating: list[str] | None = None,
           multiple_of: int = 32, negative: str | None = None) -> dict:
    block = {
        "engine": "h3img_t2i" if base == H3IMG else ("moss_t2i" if base == MOSS else "qw_t2i"),
        "base": base, "clip": clip, "vae": vae, "loras": loras, "steps": steps,
        "cfg": cfg, "sampler": "euler", "scheduler": "simple", "lang": lang,
        "size": size, "sizes": sizes or {}, "min_mp": min_mp or {},
        "constraints": {"multiple_of": multiple_of},
    }
    if negative:
        block["negative"] = negative
    return {"schema_version": 1, "id": recipe_id, "kind": "image", "status": status,
            "name": recipe_id, "content_rating": rating or ["sfw"], "toolchain": "comfy",
            "image": block, "provenance": {"source": "mini-registry", "license": "test"}}


RECIPES = [
    _image("R-IMG-H3-REAL", base=H3IMG, clip=H3_CLIP, vae=H3_IMG_VAE,
           loras=[{"name": DUST, "strength": 0.85, "group": "style"}], steps=6, cfg=1.0,
           lang="en", size=[1760, 2368],
           sizes={"portrait": [1760, 2368], "landscape": [2496, 1664],
                  "fourview": [2048, 1152], "keyframe": [1088, 1920]},
           min_mp={"portrait": 4.0, "fourview": 2.3, "keyframe": 2.0}, status="reference"),
    _image("R-IMG-25D-V1", base=QWEN, clip=QWEN_CLIP, vae=QWEN_VAE, loras=[],
           steps=18, cfg=1.0, lang="zh", size=[1280, 720],
           sizes={"portrait": [1088, 1920], "fourview": [2048, 1152]}, multiple_of=16),
    _image("R-IMG-ANIME-V1", base=QWEN, clip=QWEN_CLIP, vae=QWEN_VAE, loras=[],
           steps=18, cfg=1.0, lang="zh", size=[1280, 720],
           sizes={"portrait": [1088, 1920]}, multiple_of=16),
    _image("R-IMG-25DE", base=MOSS, clip=MOSS_CLIP, vae=MOSS_VAE, loras=[],
           steps=15, cfg=2.5, lang="en", size=[2048, 1152],
           sizes={"fourview": [2048, 1152]}, multiple_of=16),
    _video("R-VID-NORMAL-TURBO8", base=REF2VA,
           loras=[{"name": TURBO8, "strength": 1.0, "group": "accel"}], steps=8,
           sampler="euler", accelerator_kind="turbo"),
    _video("R-VID-NORMAL-PIKA", base=REF2VA,
           loras=[{"name": PIKA, "strength": 1.0, "group": "accel"}], steps=6,
           sampler="lcm", size=[1216, 672], accelerator_kind="pika"),
    _video("R-VID-ANY-COB", base=COB, loras=[], steps=20, sampler="res_multistep"),
    _video("R-VID-ACTION-COB", base=COB,
           loras=[{"name": COMBAT, "strength": 0.7, "group": "action"},
                  {"name": MOTION_REPAIR, "strength": 0.6, "group": "action"}],
           steps=20, sampler="res_multistep", motion=["action", "high_dynamic"],
           passes=[{"stage": "pass1"}, {"stage": "pass2"}]),
    {"schema_version": 1, "id": "R-KF-COMPOSE-QWEN", "kind": "keyframe", "status": "active",
     "name": "关键帧 compose (Qwen)", "keyframe": {"engine": "qwen_edit", "base": QWEN,
     "clip": QWEN_CLIP, "vae": QWEN_VAE, "loras": [], "steps": 14, "cfg": 1.0,
     "sampler": "euler", "scheduler": "simple", "size": [1088, 1920]},
     "provenance": {"source": "mini-registry", "license": "test"}},
    {"schema_version": 1, "id": "FT-STD-HARDSUB", "kind": "finish", "status": "active",
     "name": "标准硬字幕", "finish": {"subtitle": "hard", "speedup": 1.25, "cards": False},
     "provenance": {"source": "mini-registry", "license": "test"}},
]

STYLES = [
    {"id": "real_a", "name": "真人A", "prompt_family": "h3image", "prompt_language": "en",
     "image_preferred": ["R-IMG-H3-REAL"], "video_preferred": ["R-VID-ANY-COB"],
     "sizes": {"portrait": [1760, 2368], "horizontal": [2496, 1664], "fourview": [2048, 1152], "keyframe": [1088, 1920]},
     "seed": {"portrait": 2026114501}, "fourview_assets": [], "fourview_status": "missing"},
    {"id": "real_b", "name": "真人B", "prompt_family": "h3image", "prompt_language": "en",
     "image_preferred": ["R-IMG-H3-REAL"], "video_preferred": ["R-VID-ANY-COB"],
     "sizes": {"portrait": [2496, 1664], "fourview": [2048, 1152]}, "fourview_assets": [], "fourview_status": "missing"},
    {"id": "d25_c", "name": "2.5D C", "prompt_family": "qwen2.1", "prompt_language": "zh",
     "image_preferred": ["R-IMG-25D-V1"], "video_preferred": ["R-VID-ANY-COB"],
     "sizes": {"portrait": [1088, 1920], "fourview": [2048, 1152]}, "fourview_assets": [], "fourview_status": "missing"},
    {"id": "d25_e", "name": "2.5D E", "prompt_family": "moss", "prompt_language": "en",
     "image_preferred": ["R-IMG-25DE"], "video_preferred": ["R-VID-ANY-COB"],
     "sizes": {"fourview": [2048, 1152]}, "fourview_assets": [], "fourview_status": "missing"},
    {"id": "anime", "name": "日漫赛璐璐", "prompt_family": "qwen2.1", "prompt_language": "zh",
     "image_preferred": ["R-IMG-ANIME-V1"], "video_preferred": ["R-VID-ANY-COB"],
     "sizes": {"fourview": [2048, 1152]}, "fourview_assets": [], "fourview_status": "missing"},
]

TEMPLATES = [
    {"schema_version": 1, "kind": "project", "id": "T-PROJ-REAL-A-DRAMA", "name": "SFW·真人A文戏",
     "definition": {"profile": "red", "content_rating": "sfw", "style": "real_a",
                    "image_recipe": "R-IMG-H3-REAL", "video_recipe": "R-VID-ANY-COB",
                    "motion": "dialogue", "aspect": "9:16", "segment_seconds": 8}},
    {"schema_version": 1, "kind": "project", "id": "T-PROJ-25DC-SUSPENSE", "name": "SFW·2.5D C 悬疑",
     "definition": {"profile": "red", "content_rating": "sfw", "style": "d25_c",
                    "image_recipe": "R-IMG-25D-V1", "video_recipe": "R-VID-ANY-COB",
                    "motion": "dialogue", "aspect": "9:16", "segment_seconds": 8}},
    {"schema_version": 1, "kind": "project", "id": "T-PROJ-ACTION-COB", "name": "动作·高动态（示例）",
     "definition": {"profile": "red", "content_rating": "sfw", "style": "real_a",
                    "image_recipe": "R-IMG-H3-REAL", "video_recipe": "R-VID-ACTION-COB",
                    "motion": "action", "aspect": "16:9", "segment_seconds": 8}},
]

RULES = {"schema_version": 1, "version": "2.22", "rules": [
    {"id": "C01", "level": "error", "forceable": False, "title": "Pika 与加速底模/LoRA 互斥"},
    {"id": "C02", "level": "error", "forceable": False, "title": "steps >= 加速 LoRA 声明步数"},
    {"id": "C03", "level": "error", "forceable": False, "title": "视频参考/身份验收 >=0.7MP"},
]}


def write_mini_registry(root: Path) -> Path:
    """Create a minimal SFW registry under ``root`` (the MANJU_REGISTRY_DIR)."""
    root = Path(root)
    for sub in ("styles", "recipes", "templates", "rules"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    (root / "models_manual.json").write_text(
        json.dumps({"schema_version": 1, "models": MODELS}, ensure_ascii=False, indent=1), encoding="utf-8")
    for s in STYLES:
        (root / "styles" / f"{s['id']}.json").write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
    for r in RECIPES:
        (root / "recipes" / f"{r['id']}.json").write_text(json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
    (root / "templates" / "projects.json").write_text(
        json.dumps({"schema_version": 1, "templates": TEMPLATES}, ensure_ascii=False, indent=1), encoding="utf-8")
    (root / "rules" / "v2_22.json").write_text(json.dumps(RULES, ensure_ascii=False, indent=1), encoding="utf-8")
    (root / "recipes" / "_aliases.json").write_text(
        json.dumps({"R-IMG-KLEIN": "R-IMG-25D-V1", "R-VID-ANY": "R-VID-ANY-COB"},
                   ensure_ascii=False, indent=1), encoding="utf-8")
    return root
