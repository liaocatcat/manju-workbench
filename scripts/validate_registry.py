#!/usr/bin/env python
"""Validate registry JSONs and cross references.

Usage:
    .venv\\Scripts\\python.exe scripts\\validate_registry.py
    .venv\\Scripts\\python.exe scripts\\validate_registry.py --json
    .venv\\Scripts\\python.exe scripts\\validate_registry.py --registry D:\\path\\registry

Exit code 0 when no errors; 1 otherwise.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Validate 漫剧工坊 registry")
    ap.add_argument("--registry", default="", help="registry 目录（默认 Settings.registry_dir）")
    ap.add_argument("--json", action="store_true", help="机器可读输出")
    args = ap.parse_args(argv)

    if args.registry:
        os.environ["MANJU_REGISTRY_DIR"] = str(Path(args.registry).resolve())

    from app.config import Settings
    from app.registry.loader import RegistryError, load_registry, validate_registry

    st = Settings()
    try:
        reg = load_registry(st, force=True)
    except RegistryError as exc:
        print(f"[validate_registry] FAILED: {exc}", file=sys.stderr)
        return 1
    vr = validate_registry(reg)
    result = {
        "ok": vr["ok"],
        "registry_dir": str(reg.root),
        "fingerprint": reg.fingerprint,
        "counts": vr["counts"],
        "errors": vr["errors"],
        "warns": vr["warns"],
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"registry: {reg.root}  fingerprint={reg.fingerprint}")
        print("counts: " + "  ".join(f"{k}={v}" for k, v in vr["counts"].items()))
        if vr["errors"]:
            print(f"errors ({len(vr['errors'])}):")
            for e in vr["errors"]:
                print(f"  ✗ {e}")
        if vr["warns"]:
            print(f"warnings ({len(vr['warns'])}):")
            for w in vr["warns"]:
                print(f"  ! {w}")
        print("OK" if vr["ok"] else "FAILED")
    return 0 if vr["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
