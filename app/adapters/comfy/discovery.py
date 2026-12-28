"""ComfyUI discovery / model sync / diff report (v2 §7.1).

Truth source is the **live** ``GET /object_info`` + ``GET /models/<kind>``
(ComfyUI 0.45.0: 2777 nodes).  The registry (``models_manual.json`` + graph
builder node contract) is the *expectation*; this module produces a diff report:

* ``models[kind].missing`` — expected but not on the server; ``reason`` is
  ``registry_missing`` (registry marks it missing/deprecated → grey, not a
  surprise) or ``not_on_disk`` (blocking surprise);
* ``models[kind].new`` — live files not registered anywhere (informational);
* ``nodes.missing`` / ``node_missing`` — builder-contract nodes absent from
  ``/object_info`` (blocking);
* ``missing`` / ``new`` — flattened lists for UI/CLI;
* ``ok`` — no blocking missing models and no missing nodes.

No automatic fallback: missing items are reported, never substituted.

Snapshot / cache
----------------
``discover(..., save_snapshot=True)`` writes ``data/model_sync.json`` (or
``snapshot_path``); ``use_cache=True`` reads it back without touching the
server.  **Nothing is written by default** (``save_snapshot=False``).
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .client import ComfyClient, ComfyError, ComfyOffline
from .graphs import required_nodes

SCHEMA_VERSION = 1

# registry model kind -> ComfyUI /models/<folder>
MODEL_KIND_MAP: dict[str, str] = {
    "diffusion_model": "diffusion_models",
    "clip": "text_encoders",
    "vae": "vae",
    "lora": "loras",
    "model_patch": "model_patches",
    "corrector": "h3_correctors",
    "upscaler": "upscale_models",
    "latent_upscaler": "latent_upscale_models",
    "vae_approx": "vae_approx",
    "refmod": "refmods",
}
COMFY_KIND_TO_REGISTRY: dict[str, str] = {v: k for k, v in MODEL_KIND_MAP.items()}
# kinds fetched by default (the ones the workbench actually uses)
DISCOVERY_KINDS: list[str] = [
    "diffusion_models", "loras", "text_encoders", "vae", "model_patches",
    "h3_correctors", "upscale_models", "latent_upscale_models", "vae_approx", "refmods",
]


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def default_snapshot_path() -> Path:
    """``data/model_sync.json`` (``MANJU_MODEL_SYNC`` / ``MANJU_DATA_DIR`` aware)."""
    env = os.environ.get("MANJU_MODEL_SYNC")
    if env:
        return Path(env)
    try:
        from app.config import get_settings
        return get_settings().data_dir / "model_sync.json"
    except Exception:  # noqa: BLE001 - discovery must work without settings
        return Path.cwd() / "data" / "model_sync.json"


def _comfy_kind(kind: Any) -> str:
    k = str(kind or "").strip().lower()
    if not k:
        return ""
    if k in MODEL_KIND_MAP:
        return MODEL_KIND_MAP[k]
    if k in COMFY_KIND_TO_REGISTRY:
        return k
    # tolerate plural/singular variants
    for cand in (k.rstrip("s"), k + "s"):
        if cand in MODEL_KIND_MAP:
            return MODEL_KIND_MAP[cand]
        if cand in COMFY_KIND_TO_REGISTRY:
            return cand
    return k


def normalize_model_name(name: Any, kind: str | None = None) -> str:
    """Normalise a model file name for comparison (slashes; refmods drop .safetensors)."""
    s = str(name or "").strip().replace("\\", "/")
    if kind == "refmods" and s.lower().endswith(".safetensors"):
        s = s[: -len(".safetensors")]
    return s


# --------------------------------------------------------------------------- expectations
def expected_from_registry(registry: Any) -> list[dict]:
    """Extract expected model entries from a Registry / dict / list."""
    if registry is None:
        return []
    models = getattr(registry, "models", None)
    if models is None:
        if isinstance(registry, dict):
            models = registry.get("models") if "models" in registry else registry
        elif isinstance(registry, (list, tuple)):
            models = registry
    items: list[dict] = []
    if isinstance(models, dict):
        for key, value in models.items():
            if isinstance(value, dict):
                item = dict(value)
                item.setdefault("id", key)
                items.append(item)
            elif isinstance(value, str):
                items.append({"id": key, "file": value})
            elif isinstance(value, (list, tuple)):
                # dict-of-kinds shape: {"loras": ["a.safetensors", {...}], ...}
                for v in value:
                    if isinstance(v, dict):
                        item = dict(v)
                        item.setdefault("kind", key)
                        items.append(item)
                    elif isinstance(v, str):
                        items.append({"file": v, "kind": key})
    elif isinstance(models, (list, tuple)):
        for value in models:
            items.append(dict(value) if isinstance(value, dict) else {"file": str(value)})
    out: list[dict] = []
    for item in items:
        file = str(item.get("file") or item.get("name") or item.get("path") or item.get("id") or "").strip()
        if not file:
            continue
        kind = str(item.get("kind") or "").strip().lower()
        comfy_kind = _comfy_kind(kind) if kind else ""
        status = str(item.get("status") or "").strip().lower()
        available = item.get("available")
        if available is None:
            available = status not in ("missing", "deprecated")
        if not status:
            status = "active" if available else "missing"
        out.append({
            "id": str(item.get("id") or file),
            "file": file,
            "kind": kind,
            "comfy_kind": comfy_kind,
            "status": status,
            "available": bool(available),
            "accelerator_kind": item.get("accelerator_kind"),
        })
    return out


def expected_from_models(expected_models: Any) -> list[dict]:
    """Normalise an explicit ``expected_models`` argument (dict kind→files, list, or entries)."""
    if expected_models is None:
        return []
    out: list[dict] = []
    if isinstance(expected_models, dict):
        for kind, values in expected_models.items():
            if values is None:
                continue
            if isinstance(values, (str, dict)):
                values = [values]
            for value in values:
                item = dict(value) if isinstance(value, dict) else {"file": str(value)}
                item.setdefault("kind", kind)
                out.extend(expected_from_registry({"models": [item]}))
        return out
    if isinstance(expected_models, (list, tuple, set)):
        for value in expected_models:
            item = dict(value) if isinstance(value, dict) else {"file": str(value)}
            out.extend(expected_from_registry({"models": [item]}))
    return out


# --------------------------------------------------------------------------- live fetch
def fetch_live(client: ComfyClient, *, kinds: Iterable[str] | None = None,
               include_object_info: bool = True,
               object_info: dict | None = None,
               system_stats: dict | None = None) -> dict:
    """Fetch live models / object_info / system_stats from ComfyUI."""
    kind_list = list(kinds or DISCOVERY_KINDS)
    live_models: dict[str, list[str]] = {}
    for kind in kind_list:
        try:
            live_models[kind] = client.models(kind)
        except ComfyOffline as exc:
            # don't burn one connect timeout per kind when the server is down
            raise exc
        except ComfyError:
            live_models[kind] = []
    if object_info is None and include_object_info:
        object_info = client.object_info(refresh=True)
    if system_stats is None:
        try:
            system_stats = client.system_stats(timeout=5.0, retries=0)
        except ComfyError:
            system_stats = {}
    system = (system_stats or {}).get("system") or {}
    devices = (system_stats or {}).get("devices") or []
    vram_total = sum(int(d.get("vram_total") or 0) for d in devices)
    vram_free = sum(int(d.get("vram_free") or 0) for d in devices)
    return {
        "models": live_models,
        "object_info": object_info or {},
        "system_stats": system_stats or {},
        "comfy": {
            "url": client.base_url,
            "online": True,
            "version": system.get("comfyui_version"),
            "os": system.get("os"),
            "devices": [d.get("name") for d in devices],
            "vram_total": vram_total,
            "vram_free": vram_free,
            "vram_free_gb": round(vram_free / (1024 ** 3), 2) if vram_total else None,
        },
    }


# --------------------------------------------------------------------------- diff / report
def _merge_expected(registry_entries: list[dict], explicit_entries: list[dict]) -> list[dict]:
    merged: dict[tuple[str, str], dict] = {}
    for entry in registry_entries + explicit_entries:
        kind = entry.get("comfy_kind") or ""
        file = entry.get("file") or ""
        key = (kind, normalize_model_name(file, kind or None).lower())
        if key in merged:
            # explicit entry overrides/extends the registry entry
            base = dict(merged[key])
            base.update({k: v for k, v in entry.items() if v not in (None, "")})
            merged[key] = base
        else:
            merged[key] = dict(entry)
    return list(merged.values())


def _build_report(*, live: dict, expected: list[dict], expected_nodes: list[str],
                  registry: Any, notes: list[str]) -> dict:
    live_models: dict[str, list[str]] = live["models"]
    object_info: dict = live.get("object_info") or {}
    nodes_checked = bool(object_info)

    # ---- models diff
    live_norm: dict[str, dict[str, str]] = {}
    all_live_norm: dict[str, str] = {}
    for kind, files in live_models.items():
        mapping: dict[str, str] = {}
        for raw in files:
            norm = normalize_model_name(raw, kind)
            mapping[norm] = str(raw)
            all_live_norm.setdefault(norm, kind)
        live_norm[kind] = mapping

    expected_by_kind: dict[str, list[dict]] = {}
    unknown_kind_expected: list[dict] = []
    for entry in expected:
        kind = entry.get("comfy_kind") or ""
        if kind:
            expected_by_kind.setdefault(kind, []).append(entry)
        else:
            unknown_kind_expected.append(entry)

    all_kinds = sorted(set(live_models) | set(expected_by_kind))
    models_report: dict[str, dict] = {}
    flat_missing: list[dict] = []
    flat_new: list[dict] = []
    total_expected = 0
    total_present = 0
    for kind in all_kinds:
        live_files = list(live_models.get(kind, []))
        live_map = live_norm.get(kind, {})
        exp_entries = expected_by_kind.get(kind, [])
        exp_names: set[str] = set()
        present: list[dict] = []
        missing: list[dict] = []
        for entry in exp_entries:
            norm = normalize_model_name(entry["file"], kind)
            exp_names.add(norm.lower())
            if norm in live_map:
                present.append({"id": entry.get("id"), "file": entry["file"],
                                "live_name": live_map[norm], "kind": kind,
                                "status": entry.get("status")})
            else:
                reason = "registry_missing" if (entry.get("available") is False
                                                or entry.get("status") in ("missing", "deprecated")) \
                    else "not_on_disk"
                item = {"id": entry.get("id"), "file": entry["file"], "kind": kind,
                        "registry_kind": entry.get("kind"), "status": entry.get("status"),
                        "reason": reason}
                missing.append(item)
                flat_missing.append(item)
        new_files = [raw for raw in live_files
                     if normalize_model_name(raw, kind).lower() not in exp_names]
        for raw in new_files:
            flat_new.append({"kind": kind, "file": raw})
        total_expected += len(exp_entries)
        total_present += len(present)
        models_report[kind] = {
            "live": live_files,
            "expected": [e["file"] for e in exp_entries],
            "present": present,
            "missing": missing,
            "new": new_files,
            "counts": {"live": len(live_files), "expected": len(exp_entries),
                       "present": len(present), "missing": len(missing),
                       "new": len(new_files)},
        }

    # expected entries without a known kind: match across all live kinds
    if unknown_kind_expected:
        present_unknown: list[dict] = []
        missing_unknown: list[dict] = []
        for entry in unknown_kind_expected:
            norm = normalize_model_name(entry["file"], None)
            found_kind = None
            for kind, mapping in live_norm.items():
                if norm in mapping or normalize_model_name(entry["file"], kind) in mapping:
                    found_kind = kind
                    break
            if found_kind:
                present_unknown.append({"id": entry.get("id"), "file": entry["file"],
                                        "kind": found_kind, "status": entry.get("status")})
            else:
                reason = "registry_missing" if (entry.get("available") is False
                                                or entry.get("status") in ("missing", "deprecated")) \
                    else "not_on_disk"
                item = {"id": entry.get("id"), "file": entry["file"], "kind": None,
                        "status": entry.get("status"), "reason": reason}
                missing_unknown.append(item)
                flat_missing.append(item)
        total_expected += len(unknown_kind_expected)
        total_present += len(present_unknown)
        models_report["_unclassified"] = {
            "live": [], "expected": [e["file"] for e in unknown_kind_expected],
            "present": present_unknown, "missing": missing_unknown, "new": [],
            "counts": {"live": 0, "expected": len(unknown_kind_expected),
                       "present": len(present_unknown), "missing": len(missing_unknown),
                       "new": 0},
        }

    # ---- nodes diff
    expected_nodes_sorted = sorted(set(expected_nodes))
    if nodes_checked:
        live_nodes = set(object_info.keys())
        node_present = [n for n in expected_nodes_sorted if n in live_nodes]
        node_missing = [n for n in expected_nodes_sorted if n not in live_nodes]
        nodes_report = {
            "checked": True,
            "live_count": len(live_nodes),
            "expected": expected_nodes_sorted,
            "present": node_present,
            "missing": node_missing,
            "counts": {"live": len(live_nodes), "expected": len(expected_nodes_sorted),
                       "present": len(node_present), "missing": len(node_missing)},
        }
    else:
        nodes_report = {
            "checked": False,
            "live_count": None,
            "expected": expected_nodes_sorted,
            "present": [],
            "missing": [],
            "counts": {"live": None, "expected": len(expected_nodes_sorted),
                       "present": 0, "missing": 0},
        }

    blocking_missing = [m for m in flat_missing if m.get("reason") != "registry_missing"]
    registry_missing = [m for m in flat_missing if m.get("reason") == "registry_missing"]
    node_missing = nodes_report["missing"]
    ok = not blocking_missing and not node_missing

    reg_fp = getattr(registry, "fingerprint", None)
    reg_count = len(getattr(registry, "models", {}) or {}) if registry is not None else 0
    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at": _now_iso(),
        "cached": False,
        "ok": bool(ok),
        "comfy": live.get("comfy") or {},
        "registry": {
            "loaded": registry is not None,
            "fingerprint": reg_fp,
            "model_count": reg_count,
        },
        "nodes": nodes_report,
        "node_missing": node_missing,
        "models": models_report,
        "missing": flat_missing,
        "blocking_missing": blocking_missing,
        "registry_missing": registry_missing,
        "new": flat_new,
        "summary": {
            "live_nodes": nodes_report["live_count"],
            "expected_nodes": len(expected_nodes_sorted),
            "missing_nodes": len(node_missing),
            "expected_models": total_expected,
            "present_models": total_present,
            "missing_models": len(flat_missing),
            "blocking_missing_models": len(blocking_missing),
            "registry_missing_models": len(registry_missing),
            "new_models": len(flat_new),
        },
        "notes": notes,
    }


def discover(client: ComfyClient, *, registry: Any = None,
             expected_models: Any = None, expected_nodes: Iterable[str] | None = None,
             kinds: Iterable[str] | None = None,
             snapshot_path: str | Path | None = None,
             use_cache: bool = False, save_snapshot: bool = False,
             include_object_info: bool = True,
             load_registry: bool = True,
             raise_on_error: bool = False) -> dict:
    """Compare live ComfyUI against registry / expectations and return a diff report.

    Parameters
    ----------
    client : ComfyClient
    registry : Registry | dict | None
        Registry object (``app.registry.loader.Registry``) or dict; when None
        and ``load_registry=True`` the app registry is loaded if available.
    expected_models : dict | list | None
        Explicit expectations (``{kind: [files]}`` or entries) merged on top of
        the registry (useful in tests / without a registry).
    expected_nodes : list[str] | None
        Node classes expected on the server; default = builder node contract
        (``graphs.required_nodes()``).
    snapshot_path : path | None
        Where ``data/model_sync.json`` lives (default ``data/model_sync.json``).
    use_cache : bool
        Return the snapshot without contacting the server (if it exists).
    save_snapshot : bool
        Write the snapshot (default False — discovery is read-only by default).
    """
    snap_path = Path(snapshot_path) if snapshot_path is not None else default_snapshot_path()
    notes: list[str] = []

    if use_cache and snap_path.is_file():
        try:
            cached = json.loads(snap_path.read_text(encoding="utf-8"))
            if isinstance(cached, dict):
                cached["cached"] = True
                cached["cache_path"] = str(snap_path)
                cached.setdefault("notes", []).append("loaded from snapshot cache; pass use_cache=False to refresh")
                return cached
        except Exception as exc:  # noqa: BLE001 - fall through to live fetch
            notes.append("缓存快照不可读，已回退实时抓取：%s" % exc)

    # ---- registry
    reg_obj = registry
    if reg_obj is None and load_registry:
        try:
            from app.registry.loader import load_registry as _load_registry
            reg_obj = _load_registry()
        except Exception as exc:  # noqa: BLE001 - registry may not exist yet
            notes.append("registry 未加载（%s）；仅按显式 expected_models 对比" % type(exc).__name__)
            reg_obj = None
    reg_entries = expected_from_registry(reg_obj)
    explicit_entries = expected_from_models(expected_models)
    expected = _merge_expected(reg_entries, explicit_entries)
    if expected and not reg_entries:
        notes.append("未加载 registry；expected_models 为显式期望")

    # ---- expected nodes
    if expected_nodes is None:
        exp_nodes = required_nodes()
        notes.append("节点期望 = graph builder 契约节点（%d 个）" % len(exp_nodes))
    else:
        exp_nodes = sorted({str(n) for n in expected_nodes})

    # ---- live
    try:
        live = fetch_live(client, kinds=kinds, include_object_info=include_object_info)
    except ComfyError as exc:
        if raise_on_error:
            raise
        report = {
            "schema_version": SCHEMA_VERSION,
            "generated_at": _now_iso(),
            "cached": False,
            "ok": False,
            "offline": True,
            "error": exc.to_dict(),
            "comfy": {"url": client.base_url, "online": False, "error": str(exc),
                      "code": exc.code, "kind": exc.kind},
            "registry": {"loaded": reg_obj is not None,
                         "fingerprint": getattr(reg_obj, "fingerprint", None),
                         "model_count": len(getattr(reg_obj, "models", {}) or {}) if reg_obj is not None else 0},
            "nodes": {"checked": False, "live_count": None, "expected": exp_nodes,
                      "present": [], "missing": [],
                      "counts": {"live": None, "expected": len(exp_nodes), "present": 0, "missing": 0}},
            "node_missing": [],
            "models": {},
            "missing": [],
            "blocking_missing": [],
            "registry_missing": [],
            "new": [],
            "summary": {"live_nodes": None, "expected_nodes": len(exp_nodes),
                        "missing_nodes": 0, "expected_models": len(expected),
                        "present_models": 0, "missing_models": 0,
                        "blocking_missing_models": 0, "registry_missing_models": 0,
                        "new_models": 0},
            "notes": notes + ["ComfyUI 离线：未做模型/节点差异对比"],
        }
        return report

    report = _build_report(live=live, expected=expected, expected_nodes=exp_nodes,
                           registry=reg_obj, notes=notes)
    if save_snapshot:
        try:
            written = write_snapshot(report, snap_path)
            report["snapshot"] = written
        except Exception as exc:  # noqa: BLE001 - snapshot failure should not hide the diff
            notes.append("写快照失败：%s" % exc)
            report["snapshot"] = None
    return report


# --------------------------------------------------------------------------- snapshot I/O
def write_snapshot(report: dict, path: str | Path | None = None) -> str:
    """Write a discovery report to ``data/model_sync.json`` (atomic-ish) and return the path."""
    target = Path(path) if path is not None else default_snapshot_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(report)
    payload.pop("snapshot", None)
    payload.pop("cache_path", None)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    tmp.replace(target)
    return str(target)


def read_snapshot(path: str | Path | None = None) -> dict | None:
    """Read a cached snapshot (``None`` if missing/corrupt)."""
    target = Path(path) if path is not None else default_snapshot_path()
    if not target.is_file():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001
        return None


def format_report(report: dict) -> str:
    """Render a human-readable diff summary (CLI / doctor / logs)."""
    lines: list[str] = []
    comfy = report.get("comfy") or {}
    if not comfy.get("online", False):
        lines.append("ComfyUI: OFFLINE %s %s" % (comfy.get("url"), comfy.get("error") or ""))
        return "\n".join(lines).strip()
    lines.append("ComfyUI: online %s version=%s nodes=%s" % (
        comfy.get("url"), comfy.get("version"),
        (report.get("nodes") or {}).get("live_count")))
    summary = report.get("summary") or {}
    lines.append("models: expected=%s present=%s missing=%s (blocking=%s, registry_missing=%s) new=%s" % (
        summary.get("expected_models"), summary.get("present_models"),
        summary.get("missing_models"), summary.get("blocking_missing_models"),
        summary.get("registry_missing_models"), summary.get("new_models")))
    nodes = report.get("nodes") or {}
    if nodes.get("checked"):
        lines.append("nodes: expected=%s present=%s missing=%s" % (
            nodes.get("counts", {}).get("expected"), nodes.get("counts", {}).get("present"),
            nodes.get("counts", {}).get("missing")))
        if nodes.get("missing"):
            lines.append("  node_missing: " + ", ".join(nodes["missing"]))
    if report.get("blocking_missing"):
        lines.append("blocking missing models:")
        for item in report["blocking_missing"]:
            lines.append("  - [%s] %s" % (item.get("kind"), item.get("file")))
    if report.get("registry_missing"):
        lines.append("registry missing (grey, expected): %d" % len(report["registry_missing"]))
    if report.get("new"):
        lines.append("new (untracked) models: %d" % len(report["new"]))
        for item in report["new"][:20]:
            lines.append("  + [%s] %s" % (item.get("kind"), item.get("file")))
        if len(report["new"]) > 20:
            lines.append("  ... +%d more" % (len(report["new"]) - 20))
    lines.append("ok=%s" % report.get("ok"))
    return "\n".join(lines).strip()


__all__ = [
    "SCHEMA_VERSION", "MODEL_KIND_MAP", "COMFY_KIND_TO_REGISTRY", "DISCOVERY_KINDS",
    "default_snapshot_path", "normalize_model_name", "expected_from_registry",
    "expected_from_models", "fetch_live", "discover", "write_snapshot",
    "read_snapshot", "format_report",
]
