"""Registry loader: models / styles / recipes / templates / rules / actions.

The registry is the single source of truth for built-in combinations.  Files
live under ``<home>/registry`` and are read-only for the application; user
recipes/templates live in SQLite.  Loaders are intentionally tolerant of both
single-object and list/collection JSON files so that hand-authored registry
files stay easy to edit.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from app.config import Settings, get_settings


class RegistryError(RuntimeError):
    pass


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        raise RegistryError(f"registry JSON 解析失败 {path}: {exc}") from exc


def _items(value: Any, key_candidates: Iterable[str] = ("items", "models", "recipes",
                                                       "styles", "templates", "rules")) -> list[dict]:
    """Extract a list of dict entries from a variety of JSON shapes."""
    if value is None:
        return []
    if isinstance(value, list):
        return [v for v in value if isinstance(v, dict)]
    if isinstance(value, dict):
        # collection under a known key
        for key in key_candidates:
            sub = value.get(key)
            if isinstance(sub, list):
                return [v for v in sub if isinstance(v, dict)]
            if isinstance(sub, dict):
                out = []
                for k, v in sub.items():
                    if isinstance(v, dict):
                        item = dict(v)
                        item.setdefault("id", k)
                        out.append(item)
                return out
        # dict-of-objects keyed by id
        if value and all(isinstance(v, dict) for v in value.values()):
            out = []
            for k, v in value.items():
                if str(k).startswith("_") or str(k) in ("schema_version", "version"):
                    continue
                item = dict(v)
                item.setdefault("id", k)
                out.append(item)
            return out
    return []


def _by_id(entries: Iterable[dict], *, kind: str) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for item in entries:
        ident = str(item.get("id") or item.get("name") or "").strip()
        if not ident:
            continue
        if ident in out:
            raise RegistryError(f"{kind} id 重复：{ident}")
        out[ident] = item
    return out


@dataclass
class Registry:
    root: Path
    models: dict[str, dict] = field(default_factory=dict)
    models_by_file: dict[str, dict] = field(default_factory=dict)
    styles: dict[str, dict] = field(default_factory=dict)
    recipes: dict[str, dict] = field(default_factory=dict)
    templates: dict[str, dict] = field(default_factory=dict)
    rules: dict[str, Any] = field(default_factory=dict)
    actions: dict[str, Any] = field(default_factory=dict)
    aliases: dict[str, str] = field(default_factory=dict)
    fingerprint: str = ""
    raw_files: dict[str, str] = field(default_factory=dict)

    # ------------------------------------------------------------ lookups
    def style(self, ident: str | None) -> dict | None:
        if not ident:
            return None
        key = str(ident).strip()
        if key in self.styles:
            return self.styles[key]
        alias = self.aliases.get(key) or self.aliases.get(key.lower())
        if alias and alias in self.styles:
            return self.styles[alias]
        return None

    def recipe(self, ident: str | None) -> dict | None:
        if not ident:
            return None
        key = str(ident).strip()
        if key in self.recipes:
            return self.recipes[key]
        alias = self.aliases.get(key) or self.aliases.get(key.lower())
        if alias and alias in self.recipes:
            return self.recipes[alias]
        return None

    def template(self, ident: str | None) -> dict | None:
        if not ident:
            return None
        key = str(ident).strip()
        if key in self.templates:
            return self.templates[key]
        alias = self.aliases.get(key) or self.aliases.get(key.lower())
        if alias and alias in self.templates:
            return self.templates[alias]
        return None

    def model(self, ident: str | None) -> dict | None:
        if not ident:
            return None
        key = str(ident).strip()
        if key in self.models:
            return self.models[key]
        if key in self.models_by_file:
            return self.models_by_file[key]
        # id may be filename without .safetensors
        for cand in (key + ".safetensors", key + ".pth"):
            if cand in self.models_by_file:
                return self.models_by_file[cand]
        return None

    def model_available(self, name: str) -> bool | None:
        """True/False if known; None if unknown (caller may still allow)."""
        m = self.model(name)
        if not m:
            return None
        return bool(m.get("available", m.get("status") not in ("missing", "deprecated")))

    def styles_for(self, line: str | None = None) -> list[dict]:
        return list(self.styles.values())

    def recipes_for(self, kind: str | None = None, status: str | None = None) -> list[dict]:
        out = list(self.recipes.values())
        if kind:
            out = [r for r in out if r.get("kind") == kind]
        if status:
            out = [r for r in out if r.get("status") == status]
        return out


def _collect_json(paths: Iterable[Path]) -> tuple[list[dict], dict[str, str]]:
    entries: list[dict] = []
    hashes: dict[str, str] = {}
    for p in paths:
        raw = p.read_bytes()
        hashes[str(p)] = hashlib.sha256(raw).hexdigest()
        data = json.loads(raw.decode("utf-8"))
        found = _items(data)
        if not found and isinstance(data, dict) and data.get("id"):
            # one object per file (e.g. recipes/R-IMG-H3-REAL.json, styles/real_a.json)
            found = [data]
        entries.extend(found)
    return entries, hashes


def load_registry(settings: Settings | None = None, *, force: bool = False) -> Registry:
    """Load all registry files.  Cached on the settings object."""
    st = settings or get_settings()
    cache_key = "_registry_cache"
    if not force:
        cached = getattr(st, cache_key, None)
        if isinstance(cached, Registry):
            return cached

    root = st.registry_dir
    reg = Registry(root=root)
    if not root.is_dir():
        raise RegistryError(f"registry 目录不存在：{root}")

    # ---- models
    models_path = root / "models_manual.json"
    if models_path.is_file():
        data = _read_json(models_path)
        reg.raw_files[str(models_path)] = hashlib.sha256(models_path.read_bytes()).hexdigest()
        entries = _items(data)
        # dict-of-kinds shape (diffusion_models: [...]) is also accepted
        if not entries and isinstance(data, dict):
            for kind, value in data.items():
                if isinstance(value, list):
                    for v in value:
                        if isinstance(v, dict):
                            item = dict(v)
                            item.setdefault("kind", kind.rstrip("s"))
                            entries.append(item)
        for item in entries:
            ident = str(item.get("id") or item.get("file") or item.get("name") or "").strip()
            if not ident:
                continue
            if ident in reg.models:
                raise RegistryError(f"model id 重复：{ident}")
            reg.models[ident] = item
            file_name = str(item.get("file") or item.get("name") or "").strip()
            if file_name:
                reg.models_by_file[file_name] = item
                reg.models_by_file[Path(file_name).stem] = item

    # ---- styles
    styles_dir = root / "styles"
    if styles_dir.is_dir():
        entries, hashes = _collect_json(sorted(styles_dir.glob("*.json")))
        reg.raw_files.update(hashes)
        reg.styles = _by_id(entries, kind="style")

    # ---- recipes
    recipes_dir = root / "recipes"
    if recipes_dir.is_dir():
        files = [p for p in sorted(recipes_dir.glob("*.json")) if p.name != "_aliases.json"]
        entries, hashes = _collect_json(files)
        reg.raw_files.update(hashes)
        reg.recipes = _by_id(entries, kind="recipe")

    # ---- templates
    tpl_dir = root / "templates"
    if tpl_dir.is_dir():
        files = [p for p in sorted(tpl_dir.glob("*.json")) if not p.name.startswith("_")]
        entries, hashes = _collect_json(files)
        reg.raw_files.update(hashes)
        # templates may be nested by kind, e.g. {"project": [...], "prompt": [...]}
        if not entries:
            for p in files:
                data = _read_json(p)
                if isinstance(data, dict):
                    for k, v in data.items():
                        if k.startswith("_") or k in ("schema_version", "version"):
                            continue
                        if isinstance(v, list):
                            for item in v:
                                if isinstance(item, dict):
                                    item = dict(item)
                                    item.setdefault("kind", k.rstrip("s"))
                                    entries.append(item)
                        elif isinstance(v, dict):
                            item = dict(v)
                            item.setdefault("id", k)
                            item.setdefault("kind", p.stem)
                            entries.append(item)
        reg.templates = _by_id(entries, kind="template")

    # ---- rules
    rules_dir = root / "rules"
    if rules_dir.is_dir():
        candidates = sorted(rules_dir.glob("*.json"), reverse=True)
        if candidates:
            p = candidates[0]
            reg.rules = _read_json(p)
            reg.raw_files[str(p)] = hashlib.sha256(p.read_bytes()).hexdigest()

    # ---- actions
    actions_dir = root / "actions"
    if actions_dir.is_dir():
        for p in sorted(actions_dir.glob("*.json")):
            reg.actions[p.stem] = _read_json(p)
            reg.raw_files[str(p)] = hashlib.sha256(p.read_bytes()).hexdigest()

    # ---- aliases (recipe/style/template old ids -> canonical)
    aliases_path = root / "recipes" / "_aliases.json"
    if aliases_path.is_file():
        data = _read_json(aliases_path)
        if isinstance(data, dict):
            for k, v in data.items():
                if isinstance(v, str):
                    reg.aliases[k] = v
                elif isinstance(v, dict) and isinstance(v.get("canonical"), str):
                    reg.aliases[k] = v["canonical"]
                elif isinstance(v, list):
                    for old in v:
                        if isinstance(old, str):
                            reg.aliases[old] = k
        reg.raw_files[str(aliases_path)] = hashlib.sha256(aliases_path.read_bytes()).hexdigest()
    # also allow top-level aliases.json
    top_aliases = root / "aliases.json"
    if top_aliases.is_file():
        data = _read_json(top_aliases)
        if isinstance(data, dict):
            for k, v in data.items():
                if isinstance(v, str):
                    reg.aliases.setdefault(k, v)
        reg.raw_files[str(top_aliases)] = hashlib.sha256(top_aliases.read_bytes()).hexdigest()

    agg = hashlib.sha256()
    for key in sorted(reg.raw_files):
        agg.update(key.encode("utf-8"))
        agg.update(reg.raw_files[key].encode("utf-8"))
    reg.fingerprint = agg.hexdigest()[:16]

    setattr(st, cache_key, reg)
    return reg


def _iter_lora_entries(value: Any) -> Iterable[dict]:
    """Yield LoRA dicts from flat lists or nested preset maps (action_loras)."""
    if isinstance(value, dict):
        if isinstance(value.get("name"), str):
            yield value
            return
        for v in value.values():
            yield from _iter_lora_entries(v)
    elif isinstance(value, list):
        for v in value:
            yield from _iter_lora_entries(v)


def validate_registry(reg: Registry) -> dict:
    """Cross-reference validation.  Returns {ok, errors, warns}."""
    errors: list[str] = []
    warns: list[str] = []

    if not reg.styles:
        warns.append("没有 styles")
    if not reg.recipes:
        warns.append("没有 recipes")

    # styles -> image/video recipes exist (warn only: defaults may be added later)
    for sid, style in reg.styles.items():
        for key in ("image_preferred", "video_preferred", "image_alternatives", "video_alternatives"):
            for rid in style.get(key) or []:
                if rid and not reg.recipe(rid):
                    warns.append(f"style {sid}.{key} 引用了不存在的 recipe：{rid}")

    # recipes -> models exist
    def check_model(name: str | None, where: str):
        if not name:
            return
        m = reg.model(name)
        if not m:
            warns.append(f"{where} 引用了 models_manual 未登记的模型：{name}")
        elif m.get("status") in ("missing", "deprecated"):
            warns.append(f"{where} 引用了 {m.get('status')} 模型：{name}")

    for rid, recipe in reg.recipes.items():
        for key in ("image", "video"):
            block = recipe.get(key)
            if not isinstance(block, dict):
                continue
            for fld in ("base", "alt_base", "clip", "vae", "audio_vae"):
                val = block.get(fld)
                if isinstance(val, dict):
                    for v in val.values():
                        check_model(v, f"{rid}.{key}.{fld}")
                else:
                    check_model(val, f"{rid}.{key}.{fld}")
            for lora in block.get("loras") or []:
                name = lora.get("name") if isinstance(lora, dict) else str(lora)
                check_model(name, f"{rid}.{key}.loras")
            for grp in ("style_loras", "action_loras", "fl2va_loras"):
                for lora in _iter_lora_entries(block.get(grp)):
                    check_model(lora.get("name"), f"{rid}.{key}.{grp}")
            corr = block.get("corrector")
            if isinstance(corr, dict):
                check_model(corr.get("file"), f"{rid}.{key}.corrector")

    # templates -> recipes/styles exist
    for tid, tpl in reg.templates.items():
        defn = tpl.get("definition") if isinstance(tpl.get("definition"), dict) else tpl
        for key in ("image_recipe", "video_recipe", "keyframe_recipe", "finish_recipe"):
            rid = defn.get(key) if isinstance(defn, dict) else None
            if rid and not reg.recipe(rid):
                warns.append(f"template {tid}.{key} 引用了不存在的 recipe：{rid}")
        style = defn.get("style") if isinstance(defn, dict) else None
        if style and not reg.style(style):
            warns.append(f"template {tid}.style 引用了不存在的 style：{style}")

    rules = reg.rules.get("rules") if isinstance(reg.rules, dict) else None
    return {"ok": not errors, "errors": errors, "warns": warns,
            "counts": {"models": len(reg.models), "styles": len(reg.styles),
                       "recipes": len(reg.recipes), "templates": len(reg.templates),
                       "aliases": len(reg.aliases), "actions": len(reg.actions),
                       "rules": len(rules) if isinstance(rules, list) else 0}}
