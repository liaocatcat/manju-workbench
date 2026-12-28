"""ComfyUI graph builders.

Every builder returns ``(graph, meta)``:

* ``graph`` — ComfyUI API graph ``{node_id: {"class_type": ..., "inputs": {...}}}``
  ready for ``ComfyClient.prompt(graph)`` (no GPU / no network needed to build).
* ``meta`` — standard execution metadata (base/clip/vae/loras/steps/cfg/sampler/
  scheduler/shift/size/frames/seed/toolchain/accelerator_kind/quality_profile/
  warnings/...) used by manifests, combo hashes and regression tests.

``BUILDERS`` maps engine/task names to callables; ``required_nodes()`` returns
the union of ComfyUI node classes the builders may emit (used by discovery /
preflight to flag missing custom nodes).
"""
from __future__ import annotations

from typing import Any

from . import base
from .base import (
    ACCEL_KINDS, BUILDER_VERSION, CURVE_DIRECTIONS, CURVE_SHAPES, DEFAULT_SEED,
    DEFAULT_SHIFT, DIRECTOR_TASK_TYPES, FPS, GraphValidationError, H3_AUDIO_VAE,
    H3_CLIP, H3_CORRECTOR_FILE, H3_FL2VA_BASE, H3_IMAGE_BASE, H3_IMAGE_CLIP,
    H3_IMAGE_LORA, H3_IMAGE_MIN_MP, H3_IMAGE_SIZES, H3_IMAGE_VAE, H3_MERGE_BASE,
    H3_REF2VA_BASE, H3_VIDEO_VAE, MAX_VIDEO_FRAMES, MIN_VIDEO_MP, PIKA_MANUAL_SIGMAS,
    PIKA_REF2VA_LORA, VIDEO_DEFAULT_SIZE, assert_valid_graph, build_meta,
    frames_for, graph_classes, infer_base_accel_kind, infer_lora_accel_kind,
    min_steps_for_base, min_steps_from_loras, snap_frames, task_type_for,
    validate_graph,
)
from .flux2_t2i import build_flux2_t2i
from .h3_corrector import build_h3_corrector_single
from .h3_image_edit import build_h3_image_edit, build_h3img_edit
from .h3_image_t2i import build_h3_image, build_h3_image_t2i, build_ph3_image_t2i
from .h3_pika import build_h3_pika
from .h3_refmod import build_h3_refmod, build_h3_refmod_series, build_h3_refmod_single
from .h3_series_director import build_h3_series_director
from .h3_single_video import (
    build_h3_fl2va, build_h3_i2va, build_h3_ref2va, build_h3_single_video,
)
from .moss_t2i import build_moss_t2i
from .qwen_edit import build_qwen_edit
from .qwen_t2i import build_qwen_t2i
from .zimage_draft import build_zimage_draft

from . import flux2_t2i as _flux2
from . import h3_corrector as _corrector
from . import h3_image_edit as _h3edit
from . import h3_image_t2i as _h3img
from . import h3_pika as _pika
from . import h3_refmod as _refmod
from . import h3_series_director as _series
from . import h3_single_video as _single
from . import moss_t2i as _moss
from . import qwen_edit as _qedit
from . import qwen_t2i as _qt2i
from . import zimage_draft as _zimage

# engine / task name -> builder callable
BUILDERS: dict[str, Any] = {
    "h3img_t2i": build_h3_image_t2i,
    "ph3_t2i": build_ph3_image_t2i,
    "h3_image": build_h3_image,
    "h3img_edit": build_h3_image_edit,
    "h3_image_edit": build_h3_image_edit,
    "qw_t2i": build_qwen_t2i,
    "qwen_t2i": build_qwen_t2i,
    "qw_edit": build_qwen_edit,
    "qwen_edit": build_qwen_edit,
    "moss_t2i": build_moss_t2i,
    "zimage_draft": build_zimage_draft,
    "zimage_t2i": build_zimage_draft,
    "flux2_t2i": build_flux2_t2i,
    "h3_single_video": build_h3_single_video,
    "h3_ref2va": build_h3_ref2va,
    "h3_i2va": build_h3_i2va,
    "h3_fl2va": build_h3_fl2va,
    "h3_series_director": build_h3_series_director,
    "h3_pika": build_h3_pika,
    "h3_refmod": build_h3_refmod,
    "h3_refmod_single": build_h3_refmod_single,
    "h3_refmod_series": build_h3_refmod_series,
    "h3_corrector": build_h3_corrector_single,
}

# nodes each builder may emit (for discovery / preflight / Fake validation)
BUILDER_NODES: dict[str, list[str]] = {
    "h3img_t2i": list(_h3img.REQUIRED_NODES),
    "ph3_t2i": list(_h3img.PH3_REQUIRED_NODES),
    "h3img_edit": list(_h3edit.REQUIRED_NODES),
    "qw_t2i": list(_qt2i.REQUIRED_NODES),
    "qw_edit": list(_qedit.REQUIRED_NODES),
    "moss_t2i": list(_moss.REQUIRED_NODES),
    "zimage_draft": list(_zimage.REQUIRED_NODES) + list(_zimage.OPTIONAL_NODES),
    "flux2_t2i": list(_flux2.REQUIRED_NODES) + list(_flux2.OPTIONAL_NODES),
    "h3_single_video": sorted(set(_single.REQUIRED_NODES + _single.I2VA_NODES
                                  + _single.PIKA_NODES + _single.CORRECTOR_NODES
                                  + ["ModelAttentionBackend", "MiniMaxChunkFeedForward",
                                     "MiniMaxLowVRAMAttention", "ReservedVRAMSetter",
                                     "MiniMaxH3AddGuide"])),
    "h3_series_director": sorted(set(_series.REQUIRED_NODES + _series.CORRECTOR_NODES
                                     + _series.REFMOD_NODES)),
    "h3_pika": sorted(set(_pika.REQUIRED_NODES + _pika.OPTIONAL_NODES)),
    "h3_refmod": sorted(set(_refmod.REQUIRED_NODES + _refmod.SERIES_NODES
                            + ["MiniMaxH3ImageToVideo", "LoadImage", "MiniMaxH3AddGuide"])),
    "h3_corrector": sorted(set(_corrector.REQUIRED_NODES + ["MiniMaxH3ReferenceToVideo",
                                                            "MiniMaxH3ImageToVideo",
                                                            "LoadImage", "MiniMaxH3AddGuide"])),
}
# alias keys
for _alias, _target in (("h3_image", "h3img_t2i"), ("h3_image_edit", "h3img_edit"),
                        ("qwen_t2i", "qw_t2i"),
                        ("qwen_edit", "qw_edit"), ("zimage_t2i", "zimage_draft"),
                        ("h3_ref2va", "h3_single_video"), ("h3_i2va", "h3_single_video"),
                        ("h3_fl2va", "h3_single_video"), ("h3_refmod_single", "h3_refmod"),
                        ("h3_refmod_series", "h3_refmod")):
    BUILDER_NODES.setdefault(_alias, list(BUILDER_NODES[_target]))


def required_nodes(engines: list[str] | None = None) -> list[str]:
    """Union of ComfyUI node classes used by builders (or selected engines)."""
    names: set[str] = set()
    for engine in (engines if engines is not None else BUILDER_NODES.keys()):
        names.update(BUILDER_NODES.get(engine, []))
    return sorted(names)


def build_graph(engine: str, *args: Any, **kwargs: Any) -> tuple[dict, dict]:
    """Dispatch to a builder by engine/task name; returns ``(graph, meta)``."""
    key = str(engine or "").strip().lower()
    fn = BUILDERS.get(key)
    if fn is None:
        raise GraphValidationError("未知 builder/engine %r；可用：%s"
                                   % (engine, ", ".join(sorted(BUILDERS))),
                                   fix="用 registry recipe 的 engine 名（h3img_t2i/qw_t2i/moss_t2i/...）")
    return fn(*args, **kwargs)


__all__ = [
    "base", "BUILDERS", "BUILDER_NODES", "required_nodes", "build_graph",
    "build_h3_image_t2i", "build_ph3_image_t2i", "build_h3_image",
    "build_h3_image_edit", "build_h3img_edit",
    "build_qwen_t2i", "build_qwen_edit", "build_moss_t2i", "build_zimage_draft",
    "build_flux2_t2i", "build_h3_single_video", "build_h3_ref2va", "build_h3_i2va",
    "build_h3_fl2va", "build_h3_series_director", "build_h3_pika",
    "build_h3_refmod", "build_h3_refmod_single", "build_h3_refmod_series",
    "build_h3_corrector_single", "GraphValidationError", "validate_graph",
    "assert_valid_graph", "build_meta", "task_type_for", "frames_for", "snap_frames",
    "infer_base_accel_kind", "infer_lora_accel_kind", "min_steps_for_base",
    "min_steps_from_loras",
]
