"""Skills & experience library API.

All entries are editable from the platform:

* DSH skills      ``~/.dsh/skills/*/SKILL.md`` (or MANJU_DSH_SKILLS_DIR)
* Reference pack  ``$MANJU_REF_ROOT/**/*.md`` (optional; default ``<home>/references`` if present)
* Platform docs   ``<home>/docs/**/*.md``
* Experience notes  ``knowledge_notes`` table

File-backed entries are edited in place with line-level YAML frontmatter edits
(unknown keys, nested structures and comments stay untouched) and a backup in
``<home>/data/knowledge_backups/<ts>/<rootkey>/<relpath>``; deletes move the
file (or whole skill directory) to ``<home>/data/knowledge_trash/<ts>/...``.
Hidden duplicate-body copies (the same body in DSH + reference pack + docs) are kept in
sync on edit/delete.  Nothing here touches production projects, jobs or media.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import actor_of, require_token
from app.core.ids import new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import ManjuError, NotFoundError, ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]

KIND_LABELS = {
    "note": "我的经验",
    "skill": "技能",
    "spec": "规范",
    "reference": "参考",
    "doc": "平台文档",
}
KIND_ORDER = {"note": 0, "skill": 1, "spec": 2, "reference": 3, "doc": 4}
TAG_MAX = 12
ENTRY_KINDS = ("note", "skill", "spec", "reference", "doc")
BATCH_MAX_IDS = 200
TZ = timezone(timedelta(hours=8))
# Context injection limits for the AI assistant "引用技能/经验" feature.
KNOWLEDGE_REF_MAX = 8
KNOWLEDGE_REF_PER_LIMIT = 12000
KNOWLEDGE_REF_TOTAL_LIMIT = 24000


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


# --------------------------------------------------------------------- markdown helpers
def _unquote_scalar(raw: str) -> str:
    """Unquote one scalar value: JSON double-quoted or YAML single-quoted.

    Only matching outer quotes are removed; malformed values fall back to the
    raw text (no more greedy ``strip('"')`` that mangled embedded quotes).
    """
    val = raw.strip()
    if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
        try:
            parsed = json.loads(val)
            if isinstance(parsed, str):
                return parsed
        except Exception:  # noqa: BLE001 - malformed string: fall back to outer pair
            pass
        return val[1:-1]
    if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
        return val[1:-1].replace("''", "'")
    return val


def _split_frontmatter(text: str) -> tuple[dict[str, str], str]:
    if text.lstrip("\ufeff").startswith("---"):
        m = re.match(r"^\ufeff?---\s*\n(.*?)\n---\s*\n?", text, re.S)
        if m:
            meta: dict[str, str] = {}
            lines = m.group(1).splitlines()
            i = 0
            while i < len(lines):
                line = lines[i]
                i += 1
                if not line.strip() or line.lstrip().startswith("#") or ":" not in line:
                    continue
                k, v = line.split(":", 1)
                key = k.strip().lower()
                val = v.strip()
                # YAML block scalar (description: | / > / |- / >- ...)
                is_block = val in ("|", "|-", "|+", ">", ">-", ">+")
                if is_block:
                    buf: list[str] = []
                    while i < len(lines):
                        nxt = lines[i]
                        if nxt.strip() == "" or nxt.startswith((" ", "\t")):
                            buf.append(nxt)
                            i += 1
                        else:
                            break
                    if not val.endswith("+"):
                        # Chomping: strip trailing blank lines (default / "-").
                        while buf and buf[-1].strip() == "":
                            buf.pop()
                    indents = [len(x) - len(x.lstrip(" \t")) for x in buf if x.strip()]
                    cut = min(indents) if indents else 0
                    dedented = [x[cut:] if x.strip() else "" for x in buf]
                    if val.startswith(">"):
                        val = " ".join(x.strip() for x in dedented if x.strip())
                    else:
                        val = "\n".join(x.rstrip() for x in dedented)
                else:
                    val = _unquote_scalar(val)
                if key:
                    meta[key] = val
            return meta, text[m.end():]
    return {}, text


def _first_heading(body: str) -> str:
    m = re.search(r"^#\s+(.+?)\s*$", body, re.M)
    return m.group(1).strip() if m else ""


def _plain(text: str, *, limit: int = 220) -> str:
    out = re.sub(r"```.*?```", " ", text, flags=re.S)
    out = re.sub(r"`([^`]*)`", r"\1", out)
    out = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", out)
    out = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", out)
    out = re.sub(r"^\s{0,3}#{1,6}\s+", "", out, flags=re.M)
    out = re.sub(r"^\s{0,3}>\s?", "", out, flags=re.M)
    out = re.sub(r"^\s{0,3}[-*+]\s+", "· ", out, flags=re.M)
    out = re.sub(r"[*_~]", "", out)
    out = re.sub(r"\s+", " ", out).strip()
    return out[:limit] + ("…" if len(out) > limit else "")


def _strip_body_for_hash(body: str) -> str:
    return re.sub(r"\s+", " ", body).strip()


def _entry_id(prefix: str, key: str) -> str:
    return f"{prefix}-{hashlib.sha1(key.encode('utf-8', 'replace')).hexdigest()[:12]}"


# ----------------------------------------------------------- raw frontmatter editing
# A file-backed entry is edited by line-editing only the changed top-level keys
# inside its existing `--- ... ---` block, so unknown keys, nested maps, comments
# and the untouched body bytes survive verbatim (never re-serialize all metadata).
_FM_HEAD_RE = re.compile(r"^(\ufeff?---[ \t]*\r?\n)(.*?)(^---[ \t]*(?:\r?\n|$))", re.M | re.S)
_TOP_KEY_RE = re.compile(r"^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:")
_PLAIN_UNSAFE_START = set("-?:,[]{}#&*!|>'\"%@`")


def _normalize_body(text: str) -> str:
    """Normalize a markdown body: LF line endings, no trailing whitespace, one final newline."""
    s = str(text or "").replace("\r\n", "\n").replace("\r", "\n").rstrip()
    return s + "\n" if s else ""


def _raw_body_hash(text: str) -> str | None:
    """Normalized body hash (None for an empty body, which never dedupes/syncs)."""
    norm = _strip_body_for_hash(_split_frontmatter(text)[1])
    if not norm:
        return None
    return hashlib.sha1(norm.encode("utf-8", "replace")).hexdigest()


def _fm_scalar(value: str) -> str:
    """Encode a scalar value so ``_unquote_scalar`` reads it back exactly."""
    v = str(value)
    if v == "":
        return '""'
    if (
        v == v.strip()
        and "\n" not in v
        and "\r" not in v
        and "\t" not in v
        and ": " not in v
        and " #" not in v
        and not v.endswith(":")
        and v[0] not in _PLAIN_UNSAFE_START
    ):
        return v
    return json.dumps(v, ensure_ascii=False)


def _fm_key_lines(key: str, value: Any, eol: str) -> list[str]:
    """Render one top-level frontmatter key: single-line scalar or literal block."""
    v = "" if value is None else str(value)
    if "\n" in v or "\r" in v:
        out = [f"{key}: |{eol}"]
        for ln in v.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
            out.append((f"  {ln}{eol}") if ln.strip() else eol)
        return out
    return [f"{key}: {_fm_scalar(v)}{eol}"]


def _edit_frontmatter_inner(inner: str, edits: list[tuple[str, str | None]], eol: str) -> str:
    """Apply ``[(key, value_or_None)]`` to the raw frontmatter inner text.

    * existing top-level key -> replace only that key's own block (a block scalar
      or nested value is replaced as a whole; trailing blank lines are kept);
    * missing key -> append at the end of the frontmatter block;
    * ``value is None`` -> remove that key's block (no-op when absent).
    """
    lines = inner.splitlines(keepends=True) if inner else []
    for key, value in edits:
        idx: int | None = None
        for i, ln in enumerate(lines):
            content = ln.rstrip("\r\n")
            if not content or content[0] in (" ", "\t", "#"):
                continue
            m = _TOP_KEY_RE.match(content)
            if m and m.group(1).lower() == key:
                idx = i
                break
        if idx is None:
            if value is None:
                continue
            if lines and not lines[-1].endswith(("\n", "\r")):
                lines[-1] = lines[-1] + eol
            lines.extend(_fm_key_lines(key, value, eol))
            continue
        j = idx + 1
        while j < len(lines):
            raw = lines[j]
            if raw.strip() == "" or raw[:1] in (" ", "\t"):
                j += 1
            else:
                break
        k = j
        while k > idx + 1 and lines[k - 1].strip() == "":
            k -= 1
        lines[idx:k] = [] if value is None else _fm_key_lines(key, value, eol)
    return "".join(lines)


def _apply_raw_edit(text: str, edits: list[tuple[str, str | None]], new_body: str | None) -> str:
    """Apply frontmatter line edits + optional body replacement to raw file text.

    Existing frontmatter: only the listed keys change; everything else (unknown
    keys, nested fields, comments, order) and the original body bytes are kept
    unless ``new_body`` is given.  No frontmatter: metadata edits add a minimal
    block; key removals are ignored; body-only edits add nothing.
    """
    m = _FM_HEAD_RE.match(text)
    if m:
        head, inner, close = m.group(1), m.group(2), m.group(3)
        body = text[m.end():]
        eol = "\r\n" if "\r\n" in head else "\n"
        new_inner = _edit_frontmatter_inner(inner, edits, eol) if edits else inner
        if not new_inner.strip():
            # All keys removed: drop the block instead of leaving an empty `---\n---`.
            return new_body if new_body is not None else body.lstrip("\r\n")
        close_out = close
        if new_body is not None and not close_out.endswith(("\n", "\r")):
            close_out += eol
        return head + new_inner + close_out + (new_body if new_body is not None else body)
    adds = [(k, v) for k, v in edits if v is not None]
    if not adds:
        return new_body if new_body is not None else text
    inner = "".join(part for k, v in adds for part in _fm_key_lines(k, v, "\n"))
    out = "---\n" + inner + "---\n"
    body = new_body if new_body is not None else text
    if body and not body.startswith(("\n", "\r")):
        out += "\n"
    return out + body


def _compose_file_text(lines: list[tuple[str, Any]], body: str) -> str:
    inner = "".join(part for k, v in lines for part in _fm_key_lines(k, v, "\n"))
    return "---\n" + inner + "---\n\n" + _normalize_body(body)


def _parse_tags(raw: Any) -> list[str]:
    if isinstance(raw, str):
        parts = re.split(r"[,，;；\s]+", raw)
    elif isinstance(raw, list):
        parts = [str(x) for x in raw]
    else:
        parts = []
    out: list[str] = []
    for p in parts:
        p = p.strip().strip("#")
        if p and p not in out:
            out.append(p)
        if len(out) >= TAG_MAX:
            break
    return out


def _entry(*, kid: str, title: str, kind: str, source: str, category: str,
           description: str, tags: list[str], content: str, updated_at: str,
           path: str | None = None, editable: bool = False, pinned: bool = False,
           note_id: str | None = None, related_files: list[str] | None = None,
           size: int | None = None) -> dict:
    body_text = content
    excerpt = _plain(body_text, limit=220) if description in ("", None) else description
    return {
        "id": kid,
        "title": title,
        "kind": kind,
        "kind_label": KIND_LABELS.get(kind, kind),
        "source": source,
        "category": category or "",
        "description": description or "",
        "tags": tags,
        "excerpt": excerpt,
        "content": content,
        "updated_at": updated_at,
        "path": path,
        "editable": editable,
        "pinned": bool(pinned),
        "note_id": note_id,
        "related_files": related_files or [],
        "size": size if size is not None else len(content.encode("utf-8", "replace")),
    }


# --------------------------------------------------------------------- roots
def _dsh_root() -> Path:
    return Path(os.environ.get("MANJU_DSH_SKILLS_DIR") or (Path.home() / ".dsh" / "skills"))


def _ref_root(st) -> Path:
    """Optional reference-pack root.

    Set ``MANJU_REF_ROOT`` to point at your own reference docs; otherwise the
    public default ``<home>/references`` is used and only scanned when it exists.
    """
    raw = (os.environ.get("MANJU_REF_ROOT") or "").strip()
    if raw:
        return Path(raw)
    return Path(st.home) / "references"


def _ref_enabled(st) -> bool:
    return bool((os.environ.get("MANJU_REF_ROOT") or "").strip()) or _ref_root(st).is_dir()


def _docs_root(st) -> Path:
    return Path(st.home) / "docs"


def _root_specs(st) -> list[tuple[str, Path]]:
    """(rootkey, root) for the editable file-backed knowledge roots."""
    specs: list[tuple[str, Path]] = [("dsh-skills", _dsh_root())]
    if _ref_enabled(st):
        specs.append(("ref", _ref_root(st)))
    specs.append(("docs", _docs_root(st)))
    return specs


def _locate_file(st, path: Path | str) -> dict | None:
    """Resolve a path under an allowed knowledge root.

    Returns ``{rootkey, root, resolved, rel, source, category_derived, title_fallback}``
    or ``None`` when the path escapes all roots (``..`` / symlink / outside).
    """
    try:
        resolved = Path(path).resolve()
    except OSError:
        return None
    for rootkey, root in _root_specs(st):
        try:
            root_res = root.resolve()
            rel = resolved.relative_to(root_res)
        except (OSError, ValueError):
            continue
        rel_posix = rel.as_posix()
        if rootkey == "dsh-skills":
            return {
                "rootkey": rootkey, "root": root_res, "resolved": resolved, "rel": rel_posix,
                "source": "DSH 技能", "category_derived": "DSH SKILL",
                "title_fallback": resolved.parent.name if resolved.name == "SKILL.md" else resolved.stem,
            }
        if rootkey == "ref":
            return {
                "rootkey": rootkey, "root": root_res, "resolved": resolved, "rel": rel_posix,
                "source": "参考技能与规范",
                "category_derived": rel_posix.split("/", 1)[0] if "/" in rel_posix else "规范",
                "title_fallback": resolved.stem,
            }
        return {
            "rootkey": rootkey, "root": root_res, "resolved": resolved, "rel": rel_posix,
            "source": "平台文档", "category_derived": "平台", "title_fallback": resolved.stem,
        }
    return None


def _ref_kind(meta: dict[str, str], path: Path, rel: str) -> str:
    mk = str(meta.get("kind") or "").strip().lower()
    if mk in ("skill", "spec", "reference"):
        return mk
    if path.name == "SKILL.md":
        return "skill"
    if rel.startswith("rules/") or path.name.upper().startswith("README"):
        return "spec"
    return "reference"


def _ref_category(meta: dict[str, str], rel: str) -> str:
    return str(meta.get("category") or "").strip() or (rel.split("/", 1)[0] if "/" in rel else "规范")


# --------------------------------------------------------------------- scanning
def _scan_readonly(st, dedupe: bool = True) -> list[dict]:
    """Scan file-backed entries (DSH skills, optional reference pack, platform docs).

    ``dedupe=True`` (default, used by listings) hides later copies whose
    normalized body matches an earlier file; ``dedupe=False`` returns every copy
    (used by edit/delete duplicate sync and lookups).
    """
    entries: list[dict] = []
    seen_body: set[str] = set()

    def add_file(path: Path, *, kid: str, kind: Any, source: str, category: Any,
                 title_fallback: str, related: list[str] | None = None) -> None:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return
        meta, body = _split_frontmatter(text)
        norm = _strip_body_for_hash(body)
        if dedupe and norm:
            h = hashlib.sha1(norm.encode("utf-8", "replace")).hexdigest()
            if h in seen_body:
                return
            seen_body.add(h)
        kind = kind(meta) if callable(kind) else kind
        category = category(meta) if callable(category) else category
        # Skills may keep a stable ASCII `name` (DSH skill id) and a human
        # `display_name`; prefer display_name for the library title.
        title = meta.get("display_name") or meta.get("name") or _first_heading(body) or title_fallback
        desc = meta.get("description") or _plain(body, limit=180)
        tags = _parse_tags(meta.get("tags") or "")
        if meta.get("version") and "v" + meta["version"] not in tags and meta["version"] not in tags:
            tags.insert(0, f"v{meta['version']}")
        try:
            mtime = path.stat().st_mtime
        except OSError:
            mtime = 0
        updated = datetime.fromtimestamp(mtime, tz=TZ).isoformat(timespec="seconds")
        entries.append(_entry(
            kid=kid, title=title, kind=kind, source=source, category=category,
            description=desc, tags=tags, content=body.strip() + "\n",
            updated_at=updated, path=str(path), related_files=related or [],
            size=len(text.encode("utf-8", "replace")), editable=True,
        ))

    # 1) DSH skills: ~/.dsh/skills/<name>/SKILL.md (skip the duplicated nested skills dir)
    dsh_root = _dsh_root()
    if dsh_root.is_dir():
        try:
            children = sorted(dsh_root.iterdir())
        except OSError:
            children = []
        for child in children:
            if not child.is_dir() or child.name == "skills":
                continue
            skill_md = child / "SKILL.md"
            if not skill_md.is_file():
                continue
            try:
                rels = sorted(
                    p.relative_to(child).as_posix() for p in child.rglob("*.md") if p != skill_md
                )
            except OSError:
                rels = []
            add_file(skill_md, kid=f"skill-{re.sub(r'[^a-zA-Z0-9._-]+', '-', child.name)}",
                     kind="skill", source="DSH 技能",
                     category=lambda meta: str(meta.get("category") or "").strip() or "DSH SKILL",
                     title_fallback=child.name, related=rels)

    # 2) Optional curated reference pack: MANJU_REF_ROOT (or <home>/references if present)
    ref_root = _ref_root(st)
    if _ref_enabled(st) and ref_root.is_dir():
        try:
            ref_files = sorted(ref_root.rglob("*.md"))
        except OSError:
            ref_files = []
        for path in ref_files:
            try:
                rel = path.relative_to(ref_root).as_posix()
            except ValueError:
                continue
            add_file(path, kid=_entry_id("ref", rel),
                     kind=lambda meta, path=path, rel=rel: _ref_kind(meta, path, rel),
                     source="参考技能与规范",
                     category=lambda meta, rel=rel: _ref_category(meta, rel),
                     title_fallback=path.stem)

    # 3) Platform docs (plans, analyses, operations)
    docs_root = _docs_root(st)
    if docs_root.is_dir():
        try:
            doc_files = sorted(docs_root.rglob("*.md"))
        except OSError:
            doc_files = []
        for path in doc_files:
            try:
                rel = path.relative_to(docs_root).as_posix()
            except ValueError:
                continue
            add_file(path, kid=_entry_id("doc", rel), kind="doc", source="平台文档",
                     category=lambda meta: str(meta.get("category") or "").strip() or "平台",
                     title_fallback=path.stem)

    return entries


def _scan_notes(st) -> list[dict]:
    conn = connect(st.db_path)
    try:
        rows = conn.execute(
            "SELECT * FROM knowledge_notes ORDER BY pinned DESC, updated_at DESC, id DESC"
        ).fetchall()
    except Exception:  # noqa: BLE001 - table might not exist before migration in odd runs
        rows = []
    finally:
        conn.close()
    out: list[dict] = []
    for r in rows:
        tags = []
        try:
            import json
            raw = json.loads(r["tags_json"] or "[]")
            tags = [str(x) for x in raw] if isinstance(raw, list) else []
        except Exception:  # noqa: BLE001
            tags = []
        out.append(_entry(
            kid=f"note-{r['id']}", title=str(r["title"]), kind="note", source="我的经验",
            category=str(r["category"] or "经验"), description="", tags=tags,
            content=str(r["content"] or ""), updated_at=str(r["updated_at"]),
            editable=True, pinned=bool(r["pinned"]), note_id=str(r["id"]),
        ))
    return out


def _scan_all(st) -> list[dict]:
    items = _scan_readonly(st) + _scan_notes(st)
    items.sort(key=lambda e: (
        0 if e.get("pinned") else 1,
        KIND_ORDER.get(str(e.get("kind") or ""), 9),
        _neg_ts(str(e.get("updated_at") or "")),
        str(e.get("title") or ""),
    ))
    return items


def _neg_ts(ts: str) -> str:
    # ISO timestamps sort lexicographically; invert for newest-first without parsing.
    return "".join(chr(0x10FFFF - ord(c)) for c in ts)


def _list_payload(st, *, q: str = "", kind: str = "", source: str = "") -> dict:
    all_items = _scan_all(st)
    counts: dict[str, int] = {"all": len(all_items)}
    for e in all_items:
        k = str(e.get("kind") or "")
        counts[k] = counts.get(k, 0) + 1
    sources: dict[str, int] = {}
    for e in all_items:
        s = str(e.get("source") or "")
        sources[s] = sources.get(s, 0) + 1
    items = all_items
    want_kind = str(kind or "").strip().lower()
    if want_kind in ("experience", "notes", "mine"):
        want_kind = "note"
    if want_kind and want_kind != "all":
        items = [e for e in items if str(e.get("kind")) == want_kind]
    want_source = str(source or "").strip()
    if want_source:
        items = [e for e in items if str(e.get("source")) == want_source]
    needle = str(q or "").strip().casefold()
    if needle:
        def hit(e: dict) -> bool:
            hay = " ".join([
                str(e.get("title") or ""), str(e.get("description") or ""),
                str(e.get("category") or ""), str(e.get("source") or ""),
                " ".join(str(t) for t in (e.get("tags") or [])),
                str(e.get("content") or ""),
            ]).casefold()
            return needle in hay
        items = [e for e in items if hit(e)]
    out = []
    for e in items:
        d = dict(e)
        d.pop("content", None)
        out.append(d)
    return {"items": out, "total": len(out), "counts": counts, "sources": sources,
            "kinds": KIND_LABELS}


def knowledge_refs(
    st,
    ids: Any,
    *,
    per_limit: int = KNOWLEDGE_REF_PER_LIMIT,
    total_limit: int = KNOWLEDGE_REF_TOTAL_LIMIT,
) -> list[dict]:
    """Resolve knowledge ids into capped references for the AI assistant context.

    Returns ``[{id,title,kind,kind_label,source,category,path,content,truncated}]``
    in *request* order.  Duplicate/blank ids are ignored, unknown or deleted ids
    are skipped, each ``content`` is capped at ``per_limit`` characters and the
    sum of all contents is capped at ``total_limit`` characters.  ``truncated``
    marks an entry whose content was cut (per-entry or by the total budget); its
    content ends with a short marker pointing at the full-text endpoint.
    """
    if not isinstance(ids, (list, tuple)):
        return []
    ordered: list[str] = []
    seen: set[str] = set()
    for raw in ids:
        kid = str(raw or "").strip()
        if not kid or kid in seen:
            continue
        seen.add(kid)
        ordered.append(kid)
    if not ordered:
        return []
    entries = _scan_all(st)
    by_id = {str(e.get("id")): e for e in entries if str(e.get("id")) in seen}
    per_cap = max(1, int(per_limit))
    total_cap = max(0, int(total_limit))
    used = 0
    refs: list[dict] = []
    for kid in ordered:
        e = by_id.get(kid)
        if e is None:
            continue
        full = str(e.get("content") or "")
        marker = f"\n…（内容过长，已截断；完整正文请用 mw_api_request GET /api/knowledge/{kid} 读取）"
        room = min(per_cap, max(0, total_cap - used))
        truncated = False
        if len(full) <= room:
            content = full
        else:
            truncated = True
            if room <= 0:
                content = ""
            else:
                tail = marker if len(marker) < room else ""
                content = full[: room - len(tail)] + tail
        used += len(content)
        refs.append(
            {
                "id": kid,
                "title": str(e.get("title") or ""),
                "kind": str(e.get("kind") or ""),
                "kind_label": str(e.get("kind_label") or KIND_LABELS.get(str(e.get("kind") or ""), "")),
                "source": str(e.get("source") or ""),
                "category": str(e.get("category") or ""),
                "path": e.get("path"),
                "content": content,
                "truncated": truncated,
            }
        )
    return refs


# --------------------------------------------------------------------- API
@router.get("/knowledge", dependencies=AUTH)
async def list_knowledge(request: Request, q: str | None = Query(default=None),
                         kind: str | None = Query(default=None),
                         source: str | None = Query(default=None)):
    st = _st(request)
    return _ok(_list_payload(st, q=q or "", kind=kind or "", source=source or ""))


@router.get("/knowledge/{kid}", dependencies=AUTH)
async def get_knowledge(request: Request, kid: str):
    st = _st(request)
    for e in _scan_all(st):
        if e["id"] == kid:
            return _ok(e)
    raise NotFoundError("技能/经验", kid)


@router.post("/knowledge/notes", dependencies=AUTH)
async def create_knowledge_note(request: Request, body: dict = Body(default={}),
                                actor: dict = Depends(actor_of)):
    payload = _validate_note(body, partial=False)
    st = _st(request)
    nid = new_id("kn")
    now = now_iso()
    conn = connect(st.db_path, write=True)
    try:
        with transaction(conn):
            conn.execute(
                "INSERT INTO knowledge_notes(id,title,category,tags_json,content,pinned,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (nid, payload["title"], payload["category"], _dump_json(payload["tags"]),
                 payload["content"], payload["pinned"], now, now),
            )
    finally:
        conn.close()
    return _ok(_note_by_id(st, nid), 201)


@router.patch("/knowledge/notes/{nid}", dependencies=AUTH)
async def update_knowledge_note(request: Request, nid: str, body: dict = Body(default={}),
                                actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        row = conn.execute("SELECT * FROM knowledge_notes WHERE id=?", (nid,)).fetchone()
        if not row:
            raise NotFoundError("经验笔记", nid)
        current = {
            "title": row["title"], "category": row["category"],
            "tags": _load_tags(row["tags_json"]), "content": row["content"],
            "pinned": bool(row["pinned"]),
        }
        merged = {**current, **{k: v for k, v in (body or {}).items() if k in ("title", "category", "tags", "content", "pinned")}}
        payload = _validate_note(merged, partial=False)
        now = now_iso()
        with transaction(conn):
            conn.execute(
                "UPDATE knowledge_notes SET title=?, category=?, tags_json=?, content=?, pinned=?, updated_at=? WHERE id=?",
                (payload["title"], payload["category"], _dump_json(payload["tags"]),
                 payload["content"], payload["pinned"], now, nid),
            )
    finally:
        conn.close()
    return _ok(_note_by_id(st, nid))


@router.delete("/knowledge/notes/{nid}", dependencies=AUTH)
async def delete_knowledge_note(request: Request, nid: str,
                                actor: dict = Depends(actor_of)):
    st = _st(request)
    conn = connect(st.db_path, write=True)
    try:
        row = conn.execute("SELECT id FROM knowledge_notes WHERE id=?", (nid,)).fetchone()
        if not row:
            raise NotFoundError("经验笔记", nid)
        with transaction(conn):
            conn.execute("DELETE FROM knowledge_notes WHERE id=?", (nid,))
    finally:
        conn.close()
    return _ok({"id": nid, "deleted": True})


# ------------------------------------------------- unified entries (all kinds)
@router.post("/knowledge/entries", dependencies=AUTH)
async def create_knowledge_entry(request: Request, body: dict = Body(default={}),
                                 actor: dict = Depends(actor_of)):
    """Create a note or a file-backed skill / spec / reference / doc entry (201)."""
    st = _st(request)
    if not isinstance(body, dict):
        raise ValidationError("请求体必须是 JSON 对象")
    kind = str(body.get("kind") or "note").strip().lower() or "note"
    if kind not in ENTRY_KINDS:
        raise ValidationError(f"不支持的 kind：{kind}", fix="kind 仅支持 note / skill / spec / reference / doc")
    if kind == "note":
        return _ok(_create_note_row(st, body), 201)
    return _ok(_create_file_entry(st, kind, body), 201)


@router.patch("/knowledge/entries/{kid}", dependencies=AUTH)
async def update_knowledge_entry(request: Request, kid: str, body: dict = Body(default={}),
                                 actor: dict = Depends(actor_of)):
    """Edit any note or file-backed entry; returns the full updated entry."""
    st = _st(request)
    requested = _clean_patch_fields(body)
    return _ok(_patch_entry(st, kid, requested))


@router.delete("/knowledge/entries/{kid}", dependencies=AUTH)
async def delete_knowledge_entry(request: Request, kid: str,
                                 confirm: bool = Query(default=False),
                                 body: dict | None = Body(default=None),
                                 actor: dict = Depends(actor_of)):
    """Delete a note or move a file-backed entry (skill dir / .md) to the trash."""
    st = _st(request)
    confirmed = bool(confirm) or _as_bool(body.get("confirm") if isinstance(body, dict) else None)
    if not _is_note_id(kid) and not confirmed:
        raise ValidationError(
            "删除文件来源的技能/规范/文档需要确认",
            fix="这些条目来自本机文件（DSH 技能 / 参考规范 / 平台文档），删除会移到回收站；请带 ?confirm=true 重试",
        )
    return _ok(_delete_entry(st, kid))


@router.post("/knowledge/batch", dependencies=AUTH)
async def batch_knowledge(request: Request, body: dict = Body(default={}),
                          actor: dict = Depends(actor_of)):
    """Batch delete / update over entry ids (max 200); never a silent partial failure."""
    st = _st(request)
    if not isinstance(body, dict):
        raise ValidationError("请求体必须是 JSON 对象")
    action = str(body.get("action") or "").strip().lower()
    if action not in ("delete", "update"):
        raise ValidationError("action 仅支持 delete / update", fix='请求体形如 {"action":"delete","ids":[...],"confirm":true}')
    ids = _clean_id_list(body.get("ids"))
    if action == "delete":
        file_ids = [kid for kid in ids if not _is_note_id(kid)]
        confirmed = _as_bool(body.get("confirm"))
        if file_ids and not confirmed:
            raise ValidationError(
                "批量删除包含文件来源的技能/规范/文档，需要确认",
                fix="这些条目来自本机文件（DSH 技能 / 参考规范 / 平台文档），删除会移到回收站；请传 confirm=true",
            )
        deleted: list[dict] = []
        skipped: list[dict] = []
        failed: list[dict] = []
        for kid in ids:
            try:
                res = _delete_entry(st, kid)
            except ManjuError as exc:
                failed.append({"id": kid, "code": exc.code, "message": exc.message})
                continue
            except Exception as exc:  # noqa: BLE001 - one bad item must not 500 the batch
                failed.append({"id": kid, "code": "E_UNKNOWN", "message": f"{type(exc).__name__}: {exc}"})
                continue
            if res["status"] == "deleted":
                deleted.append({"id": res["id"], "kind": res["kind"], "moved_to": res["moved_to"]})
            else:
                skipped.append({"id": kid, "kind": res["kind"], "reason": "已不存在或已删除"})
        return _ok({"action": "delete", "ok": not failed, "total": len(ids),
                    "deleted": deleted, "skipped": skipped, "failed": failed})

    fields = _clean_batch_fields(body.get("fields"))
    updated: list[dict] = []
    skipped_u: list[dict] = []
    failed_u: list[dict] = []
    for kid in ids:
        try:
            entry = _lookup_entry(st, kid)
            if entry is None:
                raise NotFoundError("技能/经验", kid)
            req, skip_reason = _batch_update_request(entry, fields)
            if skip_reason:
                skipped_u.append({"id": kid, "kind": str(entry.get("kind") or ""), "reason": skip_reason})
                continue
            updated.append(_patch_entry(st, kid, req))
        except ManjuError as exc:
            failed_u.append({"id": kid, "code": exc.code, "message": exc.message})
        except Exception as exc:  # noqa: BLE001
            failed_u.append({"id": kid, "code": "E_UNKNOWN", "message": f"{type(exc).__name__}: {exc}"})
    return _ok({"action": "update", "ok": not failed_u, "total": len(ids),
                "updated": updated, "skipped": skipped_u, "failed": failed_u})


# --------------------------------------------------------------------- note helpers
def _dump_json(value: Any) -> str:
    import json
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _load_tags(raw: Any) -> list[str]:
    try:
        import json
        out = json.loads(raw or "[]")
        return [str(x) for x in out] if isinstance(out, list) else []
    except Exception:  # noqa: BLE001
        return []


def _validate_note(body: dict, *, partial: bool) -> dict:
    title = str(body.get("title") or "").strip()
    content = str(body.get("content") or "").strip()
    if not title:
        raise ValidationError("标题不能为空", errors=[{"code": "E_VALIDATION", "message": "title 必填"}])
    if not content:
        raise ValidationError("内容不能为空", errors=[{"code": "E_VALIDATION", "message": "content 必填"}])
    if len(title) > 160:
        raise ValidationError("标题过长（最多 160 字）", errors=[{"code": "E_VALIDATION", "message": "title 过长"}])
    category = str(body.get("category") or "经验").strip() or "经验"
    if len(category) > 40:
        raise ValidationError("分类过长（最多 40 字）", errors=[{"code": "E_VALIDATION", "message": "category 过长"}])
    tags = _parse_tags(body.get("tags") or [])
    return {
        "title": title, "category": category, "tags": tags,
        "content": content, "pinned": 1 if body.get("pinned") else 0,
    }


def _note_by_id(st, nid: str) -> dict:
    conn = connect(st.db_path)
    try:
        r = conn.execute("SELECT * FROM knowledge_notes WHERE id=?", (nid,)).fetchone()
    finally:
        conn.close()
    if not r:
        raise NotFoundError("经验笔记", nid)
    return _entry(
        kid=f"note-{r['id']}", title=str(r["title"]), kind="note", source="我的经验",
        category=str(r["category"] or "经验"), description="",
        tags=_load_tags(r["tags_json"]), content=str(r["content"] or ""),
        updated_at=str(r["updated_at"]), editable=True, pinned=bool(r["pinned"]),
        note_id=str(r["id"]),
    )


# ------------------------------------------------------- unified entry helpers
def _is_note_id(kid: str) -> bool:
    return str(kid or "").startswith("note-")


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "y", "on")
    return False


def _stamp() -> str:
    """Unique timestamp directory name for backups / trash (Asia/Shanghai)."""
    return datetime.now(TZ).strftime("%Y%m%d-%H%M%S-%f")


def _norm_hash(text: str) -> str | None:
    norm = _strip_body_for_hash(text)
    if not norm:
        return None
    return hashlib.sha1(norm.encode("utf-8", "replace")).hexdigest()


def _safe_read_text(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        raise ValidationError(f"读取源文件失败：{path}（{exc}）", fix="检查文件是否存在、是否被占用") from exc


def _entry_for_path(st, path: Path, *, dedupe: bool = False) -> dict | None:
    try:
        resolved = path.resolve()
    except OSError:
        return None
    for e in _scan_readonly(st, dedupe=dedupe):
        try:
            if Path(str(e.get("path") or "")).resolve() == resolved:
                return e
        except OSError:
            continue
    return None


def _lookup_entry(st, kid: str) -> dict | None:
    """Find any entry (note or file-backed, hidden duplicates included) by id."""
    if _is_note_id(kid):
        return next((e for e in _scan_notes(st) if e["id"] == kid), None)
    return next((e for e in _scan_readonly(st, dedupe=False) if e["id"] == kid), None)


def _guess_kind(kid: str) -> str:
    if kid.startswith("note-"):
        return "note"
    if kid.startswith("skill-"):
        return "skill"
    if kid.startswith("doc-"):
        return "doc"
    return ""


def _backup_original(st, path: Path, loc: dict, stamp: str) -> Path:
    """Copy the pre-edit file to ``<home>/data/knowledge_backups/<stamp>/<rootkey>/<rel>``."""
    dest = Path(st.home) / "data" / "knowledge_backups" / stamp / loc["rootkey"] / loc["rel"]
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    except OSError as exc:
        raise ValidationError(f"备份原文件失败：{path}（{exc}）", fix="检查 data/knowledge_backups 目录是否可写") from exc
    return dest


def _atomic_write(path: Path, text: str) -> None:
    """Write UTF-8 text via tmp file + os.replace (atomic on same volume)."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except OSError as exc:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise ValidationError(f"写入文件失败：{path}（{exc}）", fix="检查文件是否只读/被占用，或知识库目录是否可写") from exc


def _safe_category_dir(raw: str) -> str:
    """Make a single safe directory name for a spec/reference category."""
    s = str(raw or "").strip()
    if not s:
        return ""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "-", s)
    s = re.sub(r"-{2,}", "-", s).strip(" .-")
    if s in ("", ".", ".."):
        return ""
    return s[:40].strip(" .-")


def _slug_from_title(title: str) -> str:
    s = str(title or "").lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-.")
    s = re.sub(r"-{2,}", "-", s)
    return s[:48].strip("-.")


_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def _explicit_slug(raw: Any) -> str | None:
    s = str(raw or "").strip()
    if not s:
        return None
    if ".." in s or not _SLUG_RE.match(s) or s.endswith("."):
        raise ValidationError(
            "slug 非法",
            fix="slug 仅支持 ASCII 字母/数字/._-（1-64 位，不能以 . 开头、不能含 .. 或路径分隔符）；留空则自动生成",
        )
    return s


def _unique_path(base_dir: Path, slug: str, *, ext: str) -> tuple[str, Path]:
    """Return ``(slug, path)`` avoiding collisions with ``-2`` / ``-3`` ... suffixes."""
    for n in range(1, 201):
        cand = slug if n == 1 else f"{slug}-{n}"
        path = base_dir / (f"{cand}{ext}" if ext else cand)
        if not path.exists():
            return cand, path
    raise ValidationError("无法生成唯一文件名", fix="请换一个 slug 或清理同名文件后重试")


def _unique_dest(dest: Path) -> Path:
    if not dest.exists():
        return dest
    n = 2
    while True:
        cand = dest.parent / f"{dest.name}-{n}"
        if not cand.exists():
            return cand
        n += 1


def _file_snapshot(text: str, loc: dict, path: Path) -> dict:
    """Effective metadata for a file as the scanner currently sees it."""
    meta, body = _split_frontmatter(text)
    if loc["rootkey"] == "dsh-skills":
        kind = "skill"
        category = str(meta.get("category") or "").strip() or "DSH SKILL"
    elif loc["rootkey"] == "ref":
        kind = _ref_kind(meta, path, loc["rel"])
        category = str(meta.get("category") or "").strip() or loc["category_derived"]
    else:
        kind = "doc"
        category = str(meta.get("category") or "").strip() or "平台"
    title = (str(meta.get("display_name") or "").strip()
             or str(meta.get("name") or "").strip()
             or _first_heading(body) or loc["title_fallback"])
    description = str(meta.get("description") or "").strip() or _plain(body, limit=180)
    tags = _parse_tags(meta.get("tags") or "")
    if meta.get("version") and "v" + meta["version"] not in tags and meta["version"] not in tags:
        tags.insert(0, f"v{meta['version']}")
    return {"meta": meta, "body": body, "kind": kind, "category": category,
            "title": title, "description": description, "tags": tags}


def _plan_edit_for_text(text: str, loc: dict, path: Path,
                        requested: dict) -> tuple[list[tuple[str, str | None]], str | None]:
    """Compute (frontmatter line edits, new body or None) for one file.

    Only fields explicitly present in ``requested`` are considered; a field whose
    new value equals the current effective value produces no edit.
    """
    snap = _file_snapshot(text, loc, path)
    edits: list[tuple[str, str | None]] = []
    if "title" in requested and requested["title"] != snap["title"]:
        if snap["kind"] == "skill":
            # Keep DSH `name` (skill id) stable/ASCII; the editable human title
            # lives in `display_name` (also used by existing DSH skills).
            edits.append(("display_name", requested["title"]))
        else:
            edits.append(("name", requested["title"]))
    if "category" in requested and requested["category"] != snap["category"]:
        edits.append(("category", requested["category"]))
    if "tags" in requested:
        new_tags = list(requested["tags"])
        if new_tags != snap["tags"]:
            edits.append(("tags", ", ".join(new_tags) if new_tags else None))
    if "description" in requested:
        new_desc = requested["description"]
        if new_desc == "":
            if "description" in snap["meta"]:
                edits.append(("description", None))
        elif new_desc != snap["description"]:
            edits.append(("description", new_desc))
    new_body: str | None = None
    if "content" in requested:
        cand = _normalize_body(requested["content"])
        if cand != _normalize_body(snap["body"]):
            new_body = cand
    return edits, new_body


def _create_note_row(st, body: dict) -> dict:
    payload = _validate_note(body, partial=False)
    nid = new_id("kn")
    now = now_iso()
    conn = connect(st.db_path, write=True)
    try:
        with transaction(conn):
            conn.execute(
                "INSERT INTO knowledge_notes(id,title,category,tags_json,content,pinned,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (nid, payload["title"], payload["category"], _dump_json(payload["tags"]),
                 payload["content"], payload["pinned"], now, now),
            )
    finally:
        conn.close()
    return _note_by_id(st, nid)


def _patch_note_row(st, nid: str, requested: dict) -> dict:
    conn = connect(st.db_path, write=True)
    try:
        row = conn.execute("SELECT * FROM knowledge_notes WHERE id=?", (nid,)).fetchone()
        if not row:
            raise NotFoundError("经验笔记", nid)
        current = {
            "title": row["title"], "category": row["category"],
            "tags": _load_tags(row["tags_json"]), "content": row["content"],
            "pinned": bool(row["pinned"]),
        }
        merged = {**current, **{k: v for k, v in (requested or {}).items()
                                if k in ("title", "category", "tags", "content", "pinned") and v is not None}}
        payload = _validate_note(merged, partial=False)
        now = now_iso()
        with transaction(conn):
            conn.execute(
                "UPDATE knowledge_notes SET title=?, category=?, tags_json=?, content=?, pinned=?, updated_at=? WHERE id=?",
                (payload["title"], payload["category"], _dump_json(payload["tags"]),
                 payload["content"], payload["pinned"], now, nid),
            )
    finally:
        conn.close()
    return _note_by_id(st, nid)


def _clean_patch_fields(body: Any) -> dict:
    """Validate the unified PATCH subset; only present, non-null fields are returned."""
    if not isinstance(body, dict):
        raise ValidationError("请求体必须是 JSON 对象")
    out: dict[str, Any] = {}
    for key in ("title", "content", "category", "description"):
        if key in body and body[key] is not None:
            out[key] = str(body[key]).strip()
    if "title" in out:
        if not out["title"]:
            raise ValidationError("标题不能为空", errors=[{"code": "E_VALIDATION", "message": "title 必填"}])
        if len(out["title"]) > 160:
            raise ValidationError("标题过长（最多 160 字）", errors=[{"code": "E_VALIDATION", "message": "title 过长"}])
    if "content" in out and not _normalize_body(out["content"]).strip():
        raise ValidationError("内容不能为空", errors=[{"code": "E_VALIDATION", "message": "content 必填"}])
    if "category" in out:
        if not out["category"]:
            raise ValidationError("分类不能为空", errors=[{"code": "E_VALIDATION", "message": "category 必填"}])
        if len(out["category"]) > 80:
            raise ValidationError("分类过长（最多 80 字）", errors=[{"code": "E_VALIDATION", "message": "category 过长"}])
    if "description" in out and len(out["description"]) > 1000:
        raise ValidationError("描述过长（最多 1000 字）", errors=[{"code": "E_VALIDATION", "message": "description 过长"}])
    if "tags" in body and body.get("tags") is not None:
        out["tags"] = _parse_tags(body.get("tags") or [])
    if "pinned" in body and body.get("pinned") is not None:
        out["pinned"] = _as_bool(body.get("pinned"))
    return out


def _patch_entry(st, kid: str, requested: dict, *, stamp: str | None = None) -> dict:
    """Edit one note or file-backed entry; returns the full updated entry.

    File edits: line-edit only changed top-level frontmatter keys (raw frontmatter
    preserved), back up originals, atomic write, and apply the same requested
    edits to every file-backed copy sharing the target's pre-edit body.
    """
    if _is_note_id(kid):
        return _patch_note_row(st, kid[len("note-"):], requested)
    entries = _scan_readonly(st, dedupe=False)
    target = next((e for e in entries if e["id"] == kid), None)
    if target is None:
        raise NotFoundError("技能/经验", kid)
    loc = _locate_file(st, str(target.get("path") or ""))
    if loc is None or loc["resolved"].suffix.lower() != ".md":
        raise ValidationError(
            f"文件路径不在可编辑的知识库目录内：{target.get('path')}",
            fix="只允许编辑 DSH 技能 / 参考规范 / 平台文档目录下的 .md 文件",
        )
    target_path = loc["resolved"]
    target_text = _read_text(target_path)
    target_edits, target_body = _plan_edit_for_text(target_text, loc, target_path, requested)
    if not target_edits and target_body is None:
        return _entry_for_path(st, target_path, dedupe=False) or target
    target_hash = _raw_body_hash(target_text)
    victims: list[tuple[Path, dict, str]] = [(target_path, loc, target_text)]
    seen: set[str] = {str(target_path)}
    if target_hash is not None:
        for e in entries:
            loc_e = _locate_file(st, str(e.get("path") or ""))
            if loc_e is None or loc_e["resolved"].suffix.lower() != ".md":
                continue
            rp = loc_e["resolved"]
            if str(rp) in seen or not rp.is_file():
                continue
            text = _safe_read_text(rp)
            if text is None or _raw_body_hash(text) != target_hash:
                continue
            seen.add(str(rp))
            victims.append((rp, loc_e, text))
    stamp = stamp or _stamp()
    for path, loc_e, text in victims:
        edits, new_body = _plan_edit_for_text(text, loc_e, path, requested)
        if not edits and new_body is None:
            continue
        new_text = _apply_raw_edit(text, edits, new_body)
        if new_text == text:
            continue
        _backup_original(st, path, loc_e, stamp)
        _atomic_write(path, new_text)
    return _entry_for_path(st, target_path, dedupe=False) or target


def _delete_entry(st, kid: str) -> dict:
    """Delete one entry. Returns ``{id, deleted, kind, moved_to, status}``.

    Notes delete their DB row.  File-backed entries move to
    ``<home>/data/knowledge_trash/<stamp>/<rootkey>/<rel>``: the whole skill
    directory when the matched file is a ``SKILL.md`` below a root, otherwise the
    single ``.md``; every duplicate-body copy is moved too.  Idempotent: an id
    whose files are already gone returns ``status: skipped``.
    """
    if _is_note_id(kid):
        nid = kid[len("note-"):]
        conn = connect(st.db_path, write=True)
        try:
            row = conn.execute("SELECT id FROM knowledge_notes WHERE id=?", (nid,)).fetchone()
            if row:
                with transaction(conn):
                    conn.execute("DELETE FROM knowledge_notes WHERE id=?", (nid,))
        finally:
            conn.close()
        return {"id": kid, "deleted": True, "kind": "note", "moved_to": [],
                "status": "deleted" if row else "skipped"}
    entries = _scan_readonly(st, dedupe=False)
    target = next((e for e in entries if e["id"] == kid), None)
    if target is None:
        return {"id": kid, "deleted": True, "kind": _guess_kind(kid), "moved_to": [], "status": "skipped"}
    loc = _locate_file(st, str(target.get("path") or ""))
    if loc is None or loc["resolved"].suffix.lower() != ".md":
        raise ValidationError(
            f"文件路径不在可删除的知识库目录内：{target.get('path')}",
            fix="只允许删除 DSH 技能 / 参考规范 / 平台文档目录下的 .md 文件",
        )
    target_path = loc["resolved"]
    target_text = _safe_read_text(target_path)
    target_hash = _raw_body_hash(target_text) if target_text is not None else None
    ordered = [target] + [e for e in entries if e["id"] != kid]
    matched: list[tuple[Path, dict]] = []
    seen: set[str] = set()
    for e in ordered:
        loc_e = _locate_file(st, str(e.get("path") or ""))
        if loc_e is None or loc_e["resolved"].suffix.lower() != ".md":
            continue
        rp = loc_e["resolved"]
        if str(rp) in seen or not rp.is_file():
            continue
        if target_hash is not None:
            text = _safe_read_text(rp)
            if text is None or _raw_body_hash(text) != target_hash:
                continue
        elif e["id"] != kid:
            # Empty/vanished target body never syncs hidden twins.
            continue
        seen.add(str(rp))
        matched.append((rp, loc_e))
    move_map: dict[Path, tuple[str, Path]] = {}
    for p, loc_e in matched:
        if p.name.lower() == "skill.md" and p.parent != loc_e["root"]:
            src = p.parent
            rel_dir = loc_e["rel"].rsplit("/", 1)[0] if "/" in loc_e["rel"] else p.parent.name
            rel = Path(rel_dir)
        else:
            src = p
            rel = Path(loc_e["rel"])
        move_map[src] = (loc_e["rootkey"], rel)
    final_srcs: list[Path] = []
    for src in sorted(move_map, key=lambda s: len(s.parts)):
        if any(src == f or f in src.parents for f in final_srcs):
            continue
        final_srcs.append(src)
    stamp = _stamp()
    moved_to: list[str] = []
    for src in final_srcs:
        if not src.exists():
            continue
        rootkey, rel = move_map[src]
        dest = _unique_dest(Path(st.home) / "data" / "knowledge_trash" / stamp / rootkey / rel)
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dest))
        except OSError as exc:
            raise ValidationError(
                f"移动到回收站失败：{src}（{exc}）",
                fix="检查 data/knowledge_trash 目录是否可写，或文件是否被占用",
            ) from exc
        moved_to.append(str(dest))
    return {"id": kid, "deleted": True, "kind": str(target.get("kind") or ""),
            "moved_to": moved_to, "status": "deleted" if moved_to else "skipped"}


def _clean_id_list(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        raise ValidationError("ids 必须是数组", fix='请求体形如 {"ids":["note-...","skill-..."]}')
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        kid = str(item or "").strip()
        if not kid or kid in seen:
            continue
        seen.add(kid)
        out.append(kid)
    if not out:
        raise ValidationError("ids 不能为空")
    if len(out) > BATCH_MAX_IDS:
        raise ValidationError(f"ids 过多（{len(out)} 个，上限 {BATCH_MAX_IDS}）", fix=f"单次最多 {BATCH_MAX_IDS} 条，请分批操作")
    return out


def _clean_batch_fields(raw: Any) -> dict:
    if not isinstance(raw, dict):
        raise ValidationError("fields 必须是对象", fix="fields 支持 category / add_tags / remove_tags / pinned")
    out: dict[str, Any] = {}
    if "category" in raw and raw["category"] is not None:
        cat = str(raw["category"]).strip()
        if not cat:
            raise ValidationError("fields.category 不能为空", fix="传非空分类名，或省略 category")
        if len(cat) > 80:
            raise ValidationError("fields.category 过长（最多 80 字）")
        out["category"] = cat
    for key in ("add_tags", "remove_tags"):
        if key in raw and raw[key] is not None:
            out[key] = _parse_tags(raw[key] or [])
    if "pinned" in raw and raw["pinned"] is not None:
        out["pinned"] = _as_bool(raw["pinned"])
    if not out:
        raise ValidationError("缺少 fields", fix="fields 至少包含 category / add_tags / remove_tags / pinned 之一")
    return out


def _batch_update_request(entry: dict, fields: dict) -> tuple[dict, str | None]:
    """Translate batch ``fields`` into a PATCH subset for one entry (or a skip reason)."""
    kind = str(entry.get("kind") or "")
    req: dict[str, Any] = {}
    if "category" in fields:
        req["category"] = fields["category"]
    if "add_tags" in fields or "remove_tags" in fields:
        remove = set(fields.get("remove_tags", []))
        merged: list[str] = []
        for tag in list(entry.get("tags") or []) + list(fields.get("add_tags", [])):
            if tag in remove or tag in merged:
                continue
            merged.append(tag)
        req["tags"] = merged[:TAG_MAX]
    if "pinned" in fields and kind == "note":
        req["pinned"] = bool(fields["pinned"])
    if not req:
        if kind != "note" and set(fields) == {"pinned"}:
            return {}, "pinned 仅对经验笔记生效"
        return {}, "没有可应用的字段"
    return req, None


def _create_file_entry(st, kind: str, body: dict) -> dict:
    """Create a file-backed entry (skill/spec/reference/doc) and return it."""
    title = str(body.get("title") or "").strip()
    if not title:
        raise ValidationError("标题不能为空", errors=[{"code": "E_VALIDATION", "message": "title 必填"}])
    if len(title) > 160:
        raise ValidationError("标题过长（最多 160 字）", errors=[{"code": "E_VALIDATION", "message": "title 过长"}])
    content = _normalize_body(body.get("content") or "")
    if not content:
        raise ValidationError("内容不能为空", errors=[{"code": "E_VALIDATION", "message": "content 必填"}])
    description = str(body.get("description") or "").strip()
    if len(description) > 1000:
        raise ValidationError("描述过长（最多 1000 字）", errors=[{"code": "E_VALIDATION", "message": "description 过长"}])
    category = str(body.get("category") or "").strip()
    if len(category) > 80:
        raise ValidationError("分类过长（最多 80 字）", errors=[{"code": "E_VALIDATION", "message": "category 过长"}])
    tags = _parse_tags(body.get("tags") or [])
    if not description:
        description = _plain(content, limit=160)
    slug_in = _explicit_slug(body.get("slug"))
    # Reject a body identical to any existing file-backed copy (hidden twins included).
    new_hash = _norm_hash(content)
    if new_hash is not None:
        for e in _scan_readonly(st, dedupe=False):
            text = _safe_read_text(Path(str(e.get("path") or "")))
            if text is None or _raw_body_hash(text) != new_hash:
                continue
            raise ValidationError(
                f"正文与已有文件重复：{e.get('title')}（{e.get('source')}）",
                fix="已有正文相同的技能/经验；请直接编辑那一条，或修改正文后再新建",
            )
    ts = datetime.now(TZ).strftime("%Y%m%d-%H%M%S")
    base_slug = slug_in or _slug_from_title(title) or f"{kind}-{ts}"
    path: Path
    try:
        if kind == "skill":
            root = _dsh_root()
            root.mkdir(parents=True, exist_ok=True)
            actual_slug, skill_dir = _unique_path(root, base_slug, ext="")
            path = skill_dir / "SKILL.md"
            # `name` is the DSH skill id (stable ASCII slug); the human-readable
            # title goes into `display_name` so Chinese/custom titles are safe.
            lines: list[tuple[str, Any]] = [
                ("name", actual_slug),
                ("display_name", title),
                ("description", description),
            ]
            if tags:
                lines.append(("tags", ", ".join(tags)))
            if category:
                lines.append(("category", category))
            skill_dir.mkdir(parents=True, exist_ok=False)
            _atomic_write(path, _compose_file_text(lines, content))
        elif kind in ("spec", "reference"):
            root = _ref_root(st)
            default_cat = "规范" if kind == "spec" else "参考"
            cat_dir = _safe_category_dir(category) or default_cat
            root.mkdir(parents=True, exist_ok=True)
            cat_path = root / cat_dir
            cat_path.mkdir(parents=True, exist_ok=True)
            _, path = _unique_path(cat_path, base_slug, ext=".md")
            lines = [("name", title), ("description", description), ("kind", kind), ("category", cat_dir)]
            if tags:
                lines.append(("tags", ", ".join(tags)))
            _atomic_write(path, _compose_file_text(lines, content))
        else:  # doc
            root = _docs_root(st)
            root.mkdir(parents=True, exist_ok=True)
            _, path = _unique_path(root, base_slug, ext=".md")
            lines = [("name", title), ("description", description)]
            if category:
                lines.append(("category", category))
            if tags:
                lines.append(("tags", ", ".join(tags)))
            _atomic_write(path, _compose_file_text(lines, content))
    except OSError as exc:
        raise ValidationError(f"创建文件失败：{exc}", fix="检查知识库目录是否可写") from exc
    entry = _entry_for_path(st, path, dedupe=False)
    if entry is None:
        raise ValidationError("文件已写入但未能重新索引，请刷新列表", fix=f"检查 {path} 是否可读")
    return entry
