#!/usr/bin/env python
"""Check models_manual.json against the files actually present on disk.

Dry-run by default.  ``--write`` updates only ``available`` / ``last_checked``
fields in ``registry/models_manual.json`` (all other fields preserved).

Usage:
    .venv\\Scripts\\python.exe scripts\\refresh_models.py
    .venv\\Scripts\\python.exe scripts\\refresh_models.py --write
    .venv\\Scripts\\python.exe scripts\\refresh_models.py --comfy-root "C:\\path\\to\\ComfyUI"

The ComfyUI root defaults to ``MANJU_COMFY_ROOT`` / ``COMFY_ROOT`` (or a sibling
``ComfyUI`` directory when present); there is no machine-specific default.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_COMFY_ROOT = ""  # resolved via default_comfy_root() / --comfy-root


def default_comfy_root() -> str:
    """Resolve the ComfyUI root from env or a sibling directory (no private path)."""
    env = (os.environ.get("MANJU_COMFY_ROOT") or os.environ.get("COMFY_ROOT") or "").strip()
    if env:
        return env
    for candidate in (ROOT / "ComfyUI", ROOT.parent / "ComfyUI",
                      ROOT.parent / "ComfyUI_windows_portable" / "ComfyUI"):
        try:
            if (candidate / "models").is_dir():
                return str(candidate)
        except OSError:
            continue
    return ""

# kind -> ComfyUI/models subdirectories to scan
KIND_DIRS = {
    "diffusion_model": ["diffusion_models", "unet"],
    "lora": ["loras"],
    "clip": ["text_encoders", "clip"],
    "vae": ["vae"],
    "upscaler": ["upscale_models", "upscalers", "vae_approx"],
    "model_patch": ["model_patches"],
    "latent_upscaler": ["latent_upscale_models", "latent_upscalers"],
    "corrector": ["h3_correctors", "correctors", "loras", "model_patches"],
    "refmod": ["refmods", "loras"],
}


def _scan(comfy_root: Path) -> dict[str, set[str]]:
    """Return kind -> {relative posix path, basename} for model files on disk."""
    models = comfy_root / "models"
    found: dict[str, set[str]] = {}
    for kind, dirs in KIND_DIRS.items():
        names: set[str] = set()
        for d in dirs:
            base = models / d
            if not base.is_dir():
                continue
            for p in base.rglob("*"):
                if p.is_file() and p.suffix.lower() in (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf"):
                    names.add(p.relative_to(base).as_posix())
                    names.add(p.name)
        found[kind] = names
    return found


def _present(item: dict, found: dict[str, set[str]]) -> bool:
    file_name = str(item.get("file") or "")
    kind = str(item.get("kind") or "")
    if not file_name:
        return False
    cand = {file_name, Path(file_name).name}
    if cand & found.get(kind, set()):
        return True
    return any(cand & names for names in found.values())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Refresh model availability from disk")
    ap.add_argument("--comfy-root", default="",
                    help="ComfyUI root (default: MANJU_COMFY_ROOT / COMFY_ROOT / sibling ComfyUI)")
    ap.add_argument("--write", action="store_true", help="写回 models_manual.json 的 available/last_checked")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    from app.config import Settings
    from app.registry.loader import load_registry

    st = Settings()
    reg = load_registry(st, force=True)
    root_value = str(args.comfy_root or "").strip() or default_comfy_root()
    if not root_value:
        print("[refresh_models] ComfyUI root not configured; set MANJU_COMFY_ROOT or COMFY_ROOT "
              "(or pass --comfy-root)", file=sys.stderr)
        return 2
    comfy_root = Path(root_value)
    if not (comfy_root / "models").is_dir():
        print(f"[refresh_models] ComfyUI models dir not found: {comfy_root / 'models'}", file=sys.stderr)
        return 2
    found = _scan(comfy_root)
    manual_path = st.registry_dir / "models_manual.json"
    raw = json.loads(manual_path.read_text(encoding="utf-8"))
    items = raw.get("items") or raw.get("models") or []

    missing: list[str] = []
    extra: list[str] = []
    changed = 0
    for item in items:
        file_name = str(item.get("file") or "")
        if not file_name:
            continue
        kind = str(item.get("kind") or "")
        present = _present(item, found)
        if item.get("available") is not present:
            changed += 1
            if args.write:
                item["available"] = present
                item["last_checked"] = "scripts/refresh_models.py"
        if not present:
            missing.append(f"{kind}:{file_name}")

    known_basenames = {Path(str(i.get("file"))).name for i in items if i.get("file")}
    for kind, names in found.items():
        for n in sorted(names):
            if "/" in n:  # only report top-level/basename entries once
                continue
            if n not in known_basenames and kind in ("diffusion_model", "lora"):
                extra.append(f"{kind}:{n}")

    result = {
        "comfy_root": str(comfy_root),
        "manual": str(manual_path),
        "items": len(items),
        "missing_on_disk": missing,
        "extra_on_disk": extra,
        "availability_changed": changed,
        "written": False,
    }
    if args.write and changed:
        raw["checked_at"] = "scripts/refresh_models.py"
        tmp = manual_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(raw, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        os.replace(tmp, manual_path)
        result["written"] = True

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"comfy_root: {comfy_root}")
        print(f"models_manual: {len(items)} items; availability changed: {changed}")
        print(f"missing on disk: {len(missing)}")
        for m in missing[:20]:
            print(f"  - {m}")
        if len(missing) > 20:
            print(f"  ... {len(missing) - 20} more")
        print(f"extra on disk (not in manual, diffusion/lora): {len(extra)}")
        for e in extra[:20]:
            print(f"  + {e}")
        if args.write:
            print("written" if result["written"] else "no change; not written")
        else:
            print("dry-run (pass --write to update available flags)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
