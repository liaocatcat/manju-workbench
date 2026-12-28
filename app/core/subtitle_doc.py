"""字幕台文档模型 / 校验 / ops / 导入导出（kind=subtitles, scope=ep:N）。

设计契约见 ``docs/创作工作台-设计.md`` §3。本模块只负责文档 CRUD 与
ops 校验；渲染（烧字幕）由 edit-backend 负责。台词逐字不改写：
``from-segments`` 直接复用 ``finish.segment_dialogue`` / ``finish.build_cues``，
``import-srt`` 直接复用 ``finish.parse_srt``，``export`` 直接复用
``finish.format_srt``。
"""
from __future__ import annotations

import copy
import math
import re
from typing import Any

from app.config import Settings
from app.core import creative_docs
from app.core import finish as finish_mod
from app.core import store
from app.core.ids import new_id
from app.db.conn import connect
from app.errors import ValidationError

SCHEMA_VERSION = 1

STYLE_FIELDS = (
    "font",
    "font_size",
    "color",
    "outline",
    "outline_color",
    "position",
    "margin_v",
    "alignment",
)
POSITIONS = ("bottom", "top", "middle")

# 默认 style：按设计文档 §3 / 任务契约（竖屏成片口径）。
DEFAULT_STYLE: dict[str, Any] = {
    "font": "Microsoft YaHei",
    "font_size": 48,
    "color": "#FFFFFF",
    "outline": 2,
    "outline_color": "#000000",
    "position": "bottom",
    "margin_v": 80,
    "alignment": 2,
}

_COLOR_RE = re.compile(r"^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$")
_CUE_PATCH_FIELDS = ("start", "end", "text", "speaker")
_CUE_OPS = (
    "add_cue",
    "update_cue",
    "delete_cue",
    "split_cue",
    "merge_cues",
    "set_style",
    "replace_cues",
)


# ================================================================ helpers
def _fail(message: str, *, field: str | None = None, fix: str | None = None) -> None:
    err: dict[str, Any] = {"code": "E_VALIDATION", "message": message}
    if field:
        err["field"] = field
    raise ValidationError(message, errors=[err], fix=fix or "检查字幕文档字段")


def _number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail(f"{field} 必须是数字", field=field)
    number = float(value)
    if not math.isfinite(number):
        _fail(f"{field} 必须是有限数字", field=field)
    return number


def _clean_number(value: Any, field: str) -> int | float:
    number = _number(value, field)
    return int(number) if number.is_integer() else number


def default_style() -> dict[str, Any]:
    return dict(DEFAULT_STYLE)


def default_doc(ep: int = 1) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "ep": int(ep),
        "cues": [],
        "style": default_style(),
    }


def _validate_color(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _COLOR_RE.match(value.strip()):
        _fail(f"{field} 必须是 #RGB 或 #RRGGBB 颜色", field=field)
    return value.strip()


def validate_style(style: Any, *, base: dict | None = None) -> dict[str, Any]:
    """Validate a (partial) style object against the whitelist and merge it."""
    if style is None:
        style = {}
    if not isinstance(style, dict):
        _fail("style 必须是对象", field="style")
    unknown = sorted(set(style) - set(STYLE_FIELDS))
    if unknown:
        _fail("style 含未知字段：" + "、".join(unknown), field="style")
    out = dict(DEFAULT_STYLE if base is None else base)
    for key, value in style.items():
        field = f"style.{key}"
        if key == "font":
            if not isinstance(value, str) or not value.strip():
                _fail("style.font 必须是非空字符串", field=field)
            out[key] = value.strip()
        elif key == "font_size":
            number = _number(value, field)
            if number <= 0:
                _fail("style.font_size 必须大于 0", field=field)
            out[key] = int(number) if number.is_integer() else number
        elif key in ("color", "outline_color"):
            out[key] = _validate_color(value, field)
        elif key == "outline":
            number = _number(value, field)
            if number < 0:
                _fail("style.outline 不能为负数", field=field)
            out[key] = int(number) if number.is_integer() else number
        elif key == "position":
            if value not in POSITIONS:
                _fail("style.position 只能是 bottom/top/middle", field=field)
            out[key] = value
        elif key == "margin_v":
            number = _number(value, field)
            if number < 0:
                _fail("style.margin_v 不能为负数", field=field)
            out[key] = int(number) if number.is_integer() else number
        elif key == "alignment":
            number = _number(value, field)
            if not number.is_integer() or not (1 <= number <= 9):
                _fail("style.alignment 必须是 1–9 的整数", field=field)
            out[key] = int(number)
    return out


def _normalize_cues(cues: Any, *, generate_ids: bool = True) -> tuple[list[dict], list[str]]:
    if not isinstance(cues, list):
        _fail("cues 必须是数组", field="cues")
    out: list[dict] = []
    generated: list[str] = []
    seen: set[str] = set()
    for index, raw in enumerate(cues, 1):
        if not isinstance(raw, dict):
            _fail(f"第 {index} 条 cue 必须是对象")
        cue = dict(raw)
        cid = cue.get("id")
        if cid is None or (isinstance(cid, str) and not cid.strip()):
            if not generate_ids:
                _fail(f"第 {index} 条 cue 缺少 id")
            cid = new_id("cue")
            generated.append(cid)
        if not isinstance(cid, str) or not cid.strip():
            _fail(f"第 {index} 条 cue 的 id 必须是非空字符串")
        cid = cid.strip()
        if cid in seen:
            _fail(f"cue id 重复：{cid}")
        seen.add(cid)
        cue["id"] = cid

        start = round(_number(cue.get("start"), f"cues[{index}].start"), 3)
        end = round(_number(cue.get("end"), f"cues[{index}].end"), 3)
        if start < 0:
            _fail(f"第 {index} 条 cue 的 start 不能为负数")
        if end <= start:
            _fail(f"第 {index} 条 cue 的 end 必须大于 start")
        cue["start"] = start
        cue["end"] = end

        text = cue.get("text")
        if not isinstance(text, str) or not text.strip():
            _fail(f"第 {index} 条 cue 的 text 不能为空")
        cue["text"] = text

        speaker = cue.get("speaker", "")
        if speaker is None:
            speaker = ""
        if not isinstance(speaker, str):
            _fail(f"第 {index} 条 cue 的 speaker 必须是字符串")
        cue["speaker"] = speaker
        out.append(cue)

    out.sort(key=lambda c: (c["start"], c["end"]))
    return out, generated


def normalize_cues(cues: Any) -> list[dict]:
    return _normalize_cues(cues)[0]


def normalize_doc(doc: Any, ep: int = 1) -> dict[str, Any]:
    """Validate a full subtitle document and return a normalized copy."""
    if not isinstance(doc, dict):
        _fail("doc 必须是 JSON 对象", field="doc")
    out = copy.deepcopy(doc)
    version = doc.get("schema_version", SCHEMA_VERSION)
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        _fail("schema_version 必须是正整数", field="schema_version")
    out["schema_version"] = version
    out["ep"] = int(ep)
    raw_style = doc.get("style")
    out["style"] = validate_style(
        {} if raw_style is None else raw_style, base=DEFAULT_STYLE
    )
    out["cues"], _ = _normalize_cues(doc.get("cues", []))
    return out


# ================================================================ ops
def _find_cue_index(cues: list[dict], cid: Any) -> int:
    if not isinstance(cid, str) or not cid.strip():
        _fail("cue id 必须是非空字符串")
    target = cid.strip()
    for index, cue in enumerate(cues):
        if cue["id"] == target:
            return index
    _fail(f"cue 不存在：{target}")


def _split_cut(text: str, preferred: int) -> int | None:
    """Pick a character offset near ``preferred`` leaving non-empty text on both sides."""
    n = len(text)
    if n < 2:
        return None
    preferred = max(1, min(n - 1, int(preferred)))
    for distance in range(0, n):
        for cut in (preferred - distance, preferred + distance):
            if 1 <= cut <= n - 1 and text[:cut].strip() and text[cut:].strip():
                return cut
    return None


def apply_ops(doc: dict, ops: Any, *, ep: int) -> tuple[dict, list[str]]:
    """Apply subtitle ops sequentially; raise ValidationError on the first bad op.

    The caller runs this inside ``creative_docs.update_doc`` (one transaction),
    so a raised error leaves the stored document untouched.
    """
    if not isinstance(ops, list) or not ops:
        _fail("ops 必须是非空数组", field="ops")
    out = normalize_doc(doc, ep)
    created: list[str] = []

    for index, raw in enumerate(ops, 1):
        if not isinstance(raw, dict):
            _fail(f"第 {index} 个 op 必须是对象")
        name = raw.get("op")
        if not isinstance(name, str) or not name.strip():
            _fail(f"第 {index} 个 op 缺少 op 名称")
        name = name.strip()
        if name not in _CUE_OPS:
            _fail(f"未知字幕操作：{name}")

        if name == "add_cue":
            cue = {k: raw[k] for k in ("id", "start", "end", "text", "speaker") if k in raw}
            if not cue.get("id"):
                cue["id"] = new_id("cue")
            created.append(cue["id"])
            out["cues"].append(cue)
            out["cues"], _ = _normalize_cues(out["cues"])

        elif name == "update_cue":
            cue_index = _find_cue_index(out["cues"], raw.get("id"))
            patch = raw.get("patch")
            if not isinstance(patch, dict) or not patch:
                _fail("update_cue 需要非空 patch 对象")
            unknown = sorted(set(patch) - set(_CUE_PATCH_FIELDS))
            if unknown:
                _fail("update_cue 的 patch 含未知字段：" + "、".join(unknown))
            target = dict(out["cues"][cue_index])
            target.update(patch)
            out["cues"][cue_index] = target
            out["cues"], _ = _normalize_cues(out["cues"])

        elif name == "delete_cue":
            cue_index = _find_cue_index(out["cues"], raw.get("id"))
            out["cues"].pop(cue_index)

        elif name == "split_cue":
            cue_index = _find_cue_index(out["cues"], raw.get("id"))
            cue = out["cues"][cue_index]
            at = round(_number(raw.get("at"), "at"), 3)
            start = float(cue["start"])
            end = float(cue["end"])
            if not (start < at < end):
                _fail("split_cue 的 at 必须严格位于 cue 的 start 与 end 之间")
            text = str(cue["text"])
            ratio = (at - start) / (end - start)
            cut = _split_cut(text, int(round(len(text) * ratio)))
            if cut is None:
                _fail("cue 文本过短，无法分割")
            first = dict(cue)
            first["end"] = at
            first["text"] = text[:cut]
            second = dict(cue)
            second["id"] = new_id("cue")
            second["start"] = at
            second["text"] = text[cut:]
            out["cues"][cue_index] = first
            out["cues"].insert(cue_index + 1, second)
            out["cues"], _ = _normalize_cues(out["cues"])
            created.append(second["id"])

        elif name == "merge_cues":
            ids = raw.get("ids")
            if not isinstance(ids, list) or len(ids) < 2:
                _fail("merge_cues 需要至少两个 cue id")
            if not all(isinstance(x, str) and x.strip() for x in ids):
                _fail("merge_cues 的 ids 必须是非空字符串数组")
            if len(set(ids)) != len(ids):
                _fail("merge_cues 的 ids 不能重复")
            positions = [_find_cue_index(out["cues"], cid) for cid in ids]
            if positions != sorted(positions):
                _fail("merge_cues 的 ids 必须按 cue 顺序给出")
            if positions != list(range(positions[0], positions[0] + len(positions))):
                _fail("merge_cues 只能合并连续的 cue")
            first_index = positions[0]
            merged = dict(out["cues"][first_index])
            merged["text"] = "".join(out["cues"][p]["text"] for p in positions)
            merged["start"] = out["cues"][first_index]["start"]
            merged["end"] = out["cues"][positions[-1]]["end"]
            for position in reversed(positions[1:]):
                out["cues"].pop(position)
            out["cues"][first_index] = merged
            out["cues"], _ = _normalize_cues(out["cues"])

        elif name == "set_style":
            style = raw.get("style")
            if not isinstance(style, dict) or not style:
                _fail("set_style 需要非空 style 对象")
            out["style"] = validate_style(style, base=out["style"])

        elif name == "replace_cues":
            cues = raw.get("cues")
            if not isinstance(cues, list):
                _fail("replace_cues 需要 cues 数组")
            out["cues"], generated = _normalize_cues(cues)
            created.extend(generated)

    return out, created


# ================================================================ from segments
def _clip_duration(conn, pid: str, segment: dict) -> float | None:
    cid = segment.get("selected_clip_id")
    if not cid:
        return None
    row = conn.execute(
        "SELECT duration_sec FROM clips WHERE id=? AND project_id=?", (cid, pid)
    ).fetchone()
    if row is None:
        return None
    try:
        duration = float(row["duration_sec"])
    except (TypeError, ValueError):
        return None
    if not math.isfinite(duration) or duration <= 0:
        return None
    return duration


def cues_from_segments(settings: Settings, pid: str, ep: int) -> list[dict]:
    """Build subtitle cues from the segment table (dialogue verbatim, time proportional).

    Segment duration prefers the selected clip's measured ``duration_sec`` and
    falls back to ``segment.duration_sec``. Dialogue comes from the selected /
    latest prompt ``<d>…</d>`` or ``segment.meta.dialogue`` via
    ``finish.segment_dialogue``. Time allocation reuses ``finish.build_cues``.
    """
    conn = connect(settings.db_path)
    try:
        segments = store.list_segments(conn, pid, ep)
        timeline: list[dict] = []
        offset = 0.0
        for seg in segments:
            duration = _clip_duration(conn, pid, seg)
            if duration is None:
                try:
                    duration = float(seg.get("duration_sec") or 0.0)
                except (TypeError, ValueError):
                    duration = 0.0
            if not math.isfinite(duration) or duration < 0:
                duration = 0.0
            start = round(offset, 3)
            end = round(offset + duration, 3)
            timeline.append({
                "idx": int(seg.get("idx") or 0),
                "code": seg.get("code") or "",
                "start": start,
                "end": end,
                "dialogue": finish_mod.segment_dialogue(conn, seg),
            })
            offset += duration
        built = finish_mod.build_cues(timeline)
    finally:
        conn.close()

    cues: list[dict] = []
    for cue in built["cues"]:
        cues.append({
            "id": new_id("cue"),
            "start": round(float(cue["start"]), 3),
            "end": round(float(cue["end"]), 3),
            "text": cue["text"],
            "speaker": "",
        })
    return cues


def from_segments(settings: Settings, pid: str, ep: int) -> dict:
    """Replace cues with those generated from the segment table (style preserved)."""
    cues = cues_from_segments(settings, pid, ep)

    def _mutate(doc: dict) -> dict:
        out = normalize_doc(doc, ep)
        out["cues"] = cues
        return out

    return creative_docs.update_doc(
        settings, pid, "subtitles", creative_docs.scope_for_ep(ep),
        default_doc(ep), _mutate,
    )


# ================================================================ SRT
def cues_from_srt(text: Any) -> list[dict]:
    """Parse SRT with ``finish.parse_srt``; raise ValidationError (422) on format errors."""
    if not isinstance(text, str) or not text.strip():
        _fail("SRT 文本不能为空", field="text")
    parsed = finish_mod.parse_srt(text)
    errors = list(parsed.get("errors") or [])
    if errors:
        raise ValidationError(
            "SRT 格式错误：" + errors[0],
            errors=[{"code": "E_VALIDATION", "message": e} for e in errors],
            fix="检查序号/时间轴/块间空行/字幕文本（UTF-8）",
        )
    if not parsed.get("cues"):
        _fail("SRT 中没有字幕条", field="text")
    cues: list[dict] = []
    for cue in parsed["cues"]:
        cues.append({
            "id": new_id("cue"),
            "start": round(int(cue["start_ms"]) / 1000.0, 3),
            "end": round(int(cue["end_ms"]) / 1000.0, 3),
            "text": cue["text"],
            "speaker": "",
        })
    cues, _ = _normalize_cues(cues)
    return cues


def import_srt(settings: Settings, pid: str, ep: int, text: Any) -> dict:
    """Parse SRT and replace the episode cues (style preserved)."""
    cues = cues_from_srt(text)

    def _mutate(doc: dict) -> dict:
        out = normalize_doc(doc, ep)
        out["cues"] = cues
        return out

    return creative_docs.update_doc(
        settings, pid, "subtitles", creative_docs.scope_for_ep(ep),
        default_doc(ep), _mutate,
    )


def export_srt(doc: dict) -> str:
    """Render the subtitle document to SRT via ``finish.format_srt`` (LF + blank lines)."""
    cues = doc.get("cues") if isinstance(doc, dict) else None
    if not isinstance(cues, list):
        cues = []
    srt_cues = [
        {
            "start_ms": int(round(float(cue.get("start") or 0.0) * 1000)),
            "end_ms": int(round(float(cue.get("end") or 0.0) * 1000)),
            "text": cue.get("text") or "",
        }
        for cue in cues
        if isinstance(cue, dict)
    ]
    return finish_mod.format_srt(srt_cues)


__all__ = [
    "SCHEMA_VERSION",
    "STYLE_FIELDS",
    "DEFAULT_STYLE",
    "default_style",
    "default_doc",
    "validate_style",
    "normalize_cues",
    "normalize_doc",
    "apply_ops",
    "cues_from_segments",
    "from_segments",
    "cues_from_srt",
    "import_srt",
    "export_srt",
]
