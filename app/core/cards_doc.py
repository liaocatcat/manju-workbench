"""悬浮卡片文档模型 / 校验 / ops（kind=cards, scope=ep:N）。

设计契约见 ``docs/创作工作台-设计.md`` §4。本模块只负责卡片文档 CRUD 与
ops 校验；透明 PNG 渲染由 edit-backend 读取本模块持久化的文档后完成。
"""
from __future__ import annotations

import copy
import math
import re
from typing import Any

from app.core import creative_docs
from app.core.ids import new_id
from app.errors import ValidationError

SCHEMA_VERSION = 1

CARD_KINDS = ("character", "scene", "text")
CARD_STYLE_FIELDS = (
    "font",
    "font_size",
    "color",
    "background",
    "border_radius",
    "padding",
    "align",
)
CARD_ALIGNS = ("left", "center", "right")
CARD_PATCH_FIELDS = (
    "kind",
    "title",
    "text",
    "start",
    "end",
    "anchor",
    "size",
    "style",
    "fade",
    "visible",
)
CARD_OPS = ("add_card", "update_card", "delete_card", "set_canvas")

DEFAULT_CANVAS = [1088, 1920]
DEFAULT_PAD = 96
DEFAULT_ANCHOR = {"x": 60, "y": 120}
DEFAULT_SIZE = [360, 140]
DEFAULT_CARD_STYLE: dict[str, Any] = {
    "font": "Microsoft YaHei",
    "font_size": 36,
    "color": "#FFFFFF",
    "background": "rgba(0,0,0,0.55)",
    "border_radius": 18,
    "padding": 18,
    "align": "left",
}
DEFAULT_FADE: dict[str, Any] = {"in": 0.25, "out": 0.3}

_COLOR_RE = re.compile(r"^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$")


# ================================================================ helpers
def _fail(message: str, *, field: str | None = None, fix: str | None = None) -> None:
    err: dict[str, Any] = {"code": "E_VALIDATION", "message": message}
    if field:
        err["field"] = field
    raise ValidationError(message, errors=[err], fix=fix or "检查卡片文档字段")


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
    return dict(DEFAULT_CARD_STYLE)


def default_doc(ep: int = 1) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "ep": int(ep),
        "canvas": list(DEFAULT_CANVAS),
        "pad": DEFAULT_PAD,
        "cards": [],
    }


def _validate_color(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _COLOR_RE.match(value.strip()):
        _fail(f"{field} 必须是 #RGB 或 #RRGGBB 颜色", field=field)
    return value.strip()


def validate_card_style(style: Any, *, base: dict | None = None) -> dict[str, Any]:
    if style is None:
        style = {}
    if not isinstance(style, dict):
        _fail("style 必须是对象", field="style")
    unknown = sorted(set(style) - set(CARD_STYLE_FIELDS))
    if unknown:
        _fail("style 含未知字段：" + "、".join(unknown), field="style")
    out = dict(DEFAULT_CARD_STYLE if base is None else base)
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
        elif key == "color":
            out[key] = _validate_color(value, field)
        elif key == "background":
            if not isinstance(value, str) or not value.strip():
                _fail("style.background 必须是非空字符串", field=field)
            out[key] = value.strip()
        elif key in ("border_radius", "padding"):
            number = _number(value, field)
            if number < 0:
                _fail(f"style.{key} 不能为负数", field=field)
            out[key] = int(number) if number.is_integer() else number
        elif key == "align":
            if value not in CARD_ALIGNS:
                _fail("style.align 只能是 left/center/right", field=field)
            out[key] = value
    return out


def validate_fade(fade: Any, *, base: dict | None = None) -> dict[str, Any]:
    if fade is None:
        fade = {}
    if not isinstance(fade, dict):
        _fail("fade 必须是对象", field="fade")
    unknown = sorted(set(fade) - {"in", "out"})
    if unknown:
        _fail("fade 含未知字段：" + "、".join(unknown), field="fade")
    out = dict(DEFAULT_FADE if base is None else base)
    for key, value in fade.items():
        number = _number(value, f"fade.{key}")
        if number < 0:
            _fail(f"fade.{key} 不能为负数", field=f"fade.{key}")
        out[key] = int(number) if number.is_integer() else number
    return out


def validate_anchor(anchor: Any) -> dict[str, Any]:
    if anchor is None:
        return dict(DEFAULT_ANCHOR)
    if isinstance(anchor, dict):
        unknown = sorted(set(anchor) - {"x", "y"})
        if unknown:
            _fail("anchor 含未知字段：" + "、".join(unknown), field="anchor")
        x, y = anchor.get("x"), anchor.get("y")
    elif isinstance(anchor, (list, tuple)) and len(anchor) == 2:
        x, y = anchor
    else:
        _fail("anchor 必须是 {x,y} 对象或 [x,y] 数组", field="anchor")
    return {"x": _clean_number(x, "anchor.x"), "y": _clean_number(y, "anchor.y")}


def validate_size(size: Any) -> list:
    if size is None:
        return list(DEFAULT_SIZE)
    if isinstance(size, dict) and set(size) <= {"w", "h"}:
        w, h = size.get("w"), size.get("h")
    elif isinstance(size, (list, tuple)) and len(size) == 2:
        w, h = size
    else:
        _fail("size 必须是 [w,h] 数组", field="size")
    width = _number(w, "size.w")
    height = _number(h, "size.h")
    if width <= 0 or height <= 0:
        _fail("size 的宽高必须大于 0", field="size")
    return [_clean_number(width, "size.w"), _clean_number(height, "size.h")]


def validate_canvas(canvas: Any) -> list:
    if canvas is None:
        return list(DEFAULT_CANVAS)
    if not isinstance(canvas, (list, tuple)) or len(canvas) != 2:
        _fail("canvas 必须是 [w,h] 数组", field="canvas")
    width = _number(canvas[0], "canvas.w")
    height = _number(canvas[1], "canvas.h")
    if width <= 0 or height <= 0:
        _fail("canvas 的宽高必须大于 0", field="canvas")
    return [_clean_number(width, "canvas.w"), _clean_number(height, "canvas.h")]


def _normalize_cards(cards: Any) -> tuple[list[dict], list[str]]:
    if not isinstance(cards, list):
        _fail("cards 必须是数组", field="cards")
    out: list[dict] = []
    generated: list[str] = []
    seen: set[str] = set()
    for index, raw in enumerate(cards, 1):
        if not isinstance(raw, dict):
            _fail(f"第 {index} 张卡片必须是对象")
        card = dict(raw)
        cid = card.get("id")
        if cid is None or (isinstance(cid, str) and not cid.strip()):
            cid = new_id("card")
            generated.append(cid)
        if not isinstance(cid, str) or not cid.strip():
            _fail(f"第 {index} 张卡片的 id 必须是非空字符串")
        cid = cid.strip()
        if cid in seen:
            _fail(f"卡片 id 重复：{cid}")
        seen.add(cid)
        card["id"] = cid

        kind = card.get("kind", "text")
        if kind not in CARD_KINDS:
            _fail(f"第 {index} 张卡片的 kind 只能是 character/scene/text")
        card["kind"] = kind

        title = card.get("title", "")
        if title is None:
            title = ""
        if not isinstance(title, str):
            _fail(f"第 {index} 张卡片的 title 必须是字符串")
        card["title"] = title

        text = card.get("text")
        if not isinstance(text, str) or not text.strip():
            _fail(f"第 {index} 张卡片的 text 不能为空")
        card["text"] = text

        start = round(_number(card.get("start"), f"cards[{index}].start"), 3)
        end = round(_number(card.get("end"), f"cards[{index}].end"), 3)
        if start < 0:
            _fail(f"第 {index} 张卡片的 start 不能为负数")
        if end <= start:
            _fail(f"第 {index} 张卡片的 end 必须大于 start")
        card["start"] = start
        card["end"] = end

        card["anchor"] = validate_anchor(card.get("anchor"))
        card["size"] = validate_size(card.get("size"))
        raw_style = card.get("style")
        card["style"] = validate_card_style(
            {} if raw_style is None else raw_style, base=DEFAULT_CARD_STYLE
        )
        raw_fade = card.get("fade")
        card["fade"] = validate_fade(
            {} if raw_fade is None else raw_fade, base=DEFAULT_FADE
        )

        visible = card.get("visible", True)
        if not isinstance(visible, bool):
            _fail(f"第 {index} 张卡片的 visible 必须是布尔值")
        card["visible"] = visible
        out.append(card)
    return out, generated


def normalize_cards(cards: Any) -> list[dict]:
    return _normalize_cards(cards)[0]


def normalize_doc(doc: Any, ep: int = 1) -> dict[str, Any]:
    if not isinstance(doc, dict):
        _fail("doc 必须是 JSON 对象", field="doc")
    out = copy.deepcopy(doc)
    version = doc.get("schema_version", SCHEMA_VERSION)
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        _fail("schema_version 必须是正整数", field="schema_version")
    out["schema_version"] = version
    out["ep"] = int(ep)
    out["canvas"] = validate_canvas(doc.get("canvas"))
    pad = _number(doc.get("pad", DEFAULT_PAD), "pad")
    if pad < 0:
        _fail("pad 不能为负数", field="pad")
    out["pad"] = _clean_number(pad, "pad")
    out["cards"], _ = _normalize_cards(doc.get("cards", []))
    return out


# ================================================================ ops
def _find_card_index(cards: list[dict], cid: Any) -> int:
    if not isinstance(cid, str) or not cid.strip():
        _fail("card id 必须是非空字符串")
    target = cid.strip()
    for index, card in enumerate(cards):
        if card["id"] == target:
            return index
    _fail(f"卡片不存在：{target}")


def apply_ops(doc: dict, ops: Any, *, ep: int) -> tuple[dict, list[str]]:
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
        if name not in CARD_OPS:
            _fail(f"未知卡片操作：{name}")

        if name == "add_card":
            card = {
                key: raw[key]
                for key in (
                    "id", "kind", "title", "text", "start", "end",
                    "anchor", "size", "style", "fade", "visible",
                )
                if key in raw
            }
            if not card.get("id"):
                card["id"] = new_id("card")
            created.append(card["id"])
            out["cards"].append(card)
            out["cards"], _ = _normalize_cards(out["cards"])

        elif name == "update_card":
            card_index = _find_card_index(out["cards"], raw.get("id"))
            patch = raw.get("patch")
            if not isinstance(patch, dict) or not patch:
                _fail("update_card 需要非空 patch 对象")
            unknown = sorted(set(patch) - set(CARD_PATCH_FIELDS))
            if unknown:
                _fail("update_card 的 patch 含未知字段：" + "、".join(unknown))
            target = dict(out["cards"][card_index])
            for key, value in patch.items():
                if key == "style":
                    target["style"] = validate_card_style(
                        value, base=target.get("style") or DEFAULT_CARD_STYLE
                    )
                elif key == "fade":
                    target["fade"] = validate_fade(
                        value, base=target.get("fade") or DEFAULT_FADE
                    )
                else:
                    target[key] = value
            out["cards"][card_index] = target
            out["cards"], _ = _normalize_cards(out["cards"])

        elif name == "delete_card":
            card_index = _find_card_index(out["cards"], raw.get("id"))
            out["cards"].pop(card_index)

        elif name == "set_canvas":
            changed = False
            if "canvas" in raw:
                out["canvas"] = validate_canvas(raw.get("canvas"))
                changed = True
            if "pad" in raw:
                pad = _number(raw.get("pad"), "pad")
                if pad < 0:
                    _fail("pad 不能为负数", field="pad")
                out["pad"] = _clean_number(pad, "pad")
                changed = True
            if not changed:
                _fail("set_canvas 至少需要 canvas 或 pad")

    return out, created


__all__ = [
    "SCHEMA_VERSION",
    "CARD_KINDS",
    "CARD_STYLE_FIELDS",
    "DEFAULT_CANVAS",
    "DEFAULT_PAD",
    "DEFAULT_CARD_STYLE",
    "DEFAULT_FADE",
    "default_style",
    "default_doc",
    "validate_card_style",
    "validate_fade",
    "validate_anchor",
    "validate_size",
    "validate_canvas",
    "normalize_cards",
    "normalize_doc",
    "apply_ops",
]
