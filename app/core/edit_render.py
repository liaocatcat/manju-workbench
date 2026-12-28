"""Synchronous render for the video edit timeline (kind=edit).

Reads the edit document, the episode's ``subtitles`` / ``cards`` documents and
renders::

    projects/<pid>/06_edit/epNN/<timestamp>/
        edit_1x.mp4      1:1 timeline (hard subtitles + cards burned in)
        edit_1.25x.mp4   whole 1x file sped up (setpts/atempo), optional
        subtitles.srt    when the subtitles doc has cues
        report.json

Timeline gaps become black video + silent audio.  Everything is normalised to
H.264/yuv420p/24fps + AAC 32k stereo.  Cards are generated as transparent PNGs
with Pillow (exact text, rounded background) and overlaid with ``overlay``;
subtitles are burned with libass via the same helpers used by
:mod:`app.core.finish`.  Missing fonts / libass / cards are reported honestly
as warnings and the corresponding ``burned`` flag stays false.
"""
from __future__ import annotations

import math
import os
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from app.config import Settings
from app.core import creative_docs, edit_doc
from app.core import finish as finish_mod
from app.core.creative_docs import scope_for_ep
from app.core.ids import TZ, now_iso
from app.errors import ManjuError, ValidationError

FPS = 24
AUDIO_SR = 32000
AUDIO_CH = 2
AUDIO_BITRATE = "128k"
VIDEO_PRESET = "veryfast"
VIDEO_CRF = "23"
SPEED = 1.25
DEFAULT_CANVAS = (672, 1216)
RENDER_TIMEOUT = 3600.0

_FONT_FILES: dict[str, tuple[str, ...]] = {
    "microsoft yahei": ("msyh.ttc", "msyh.ttf", "msyhbd.ttc"),
    "微软雅黑": ("msyh.ttc", "msyh.ttf", "msyhbd.ttc"),
    "simhei": ("simhei.ttf", "simhei.ttc"),
    "黑体": ("simhei.ttf",),
    "simsun": ("simsun.ttc",),
    "宋体": ("simsun.ttc",),
    "noto sans cjk sc": ("NotoSansCJK-Regular.ttc",),
    "noto sans sc": ("NotoSansSC-Regular.otf",),
}

_RENDER_LOCK = threading.Lock()


# ================================================================ small helpers
def _as_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on", "y")
    return bool(value)


def _make_run_dir(st: Settings, pid: str, ep: int) -> tuple[Path, str]:
    base = Path(st.projects_dir) / pid / "06_edit" / f"ep{int(ep):02d}"
    base.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(TZ).strftime("%Y%m%d-%H%M%S")
    for n in range(1, 1000):
        name = stamp if n == 1 else f"{stamp}-{n}"
        cand = base / name
        try:
            cand.mkdir(parents=False, exist_ok=False)
            return cand, name
        except FileExistsError:
            continue
    raise ManjuError("E_EDIT_RENDER_FAILED", "无法创建剪辑输出目录（同秒冲突过多）",
                     http_status=500)


def _tail(text: str, n: int = 400) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s[-n:] if len(s) > n else s


def _fonts_dir() -> Path:
    windir = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or r"C:\Windows"
    return Path(windir) / "Fonts"


def _font_file_for(name: Any) -> str | None:
    """Resolve a card font name (or explicit font file) to an existing file."""
    fonts = _fonts_dir()
    raw = str(name or "").strip()
    if raw:
        p = Path(raw)
        if p.suffix.lower() in (".ttf", ".ttc", ".otf") and p.is_file():
            return str(p)
        files = _FONT_FILES.get(raw.lower())
        if files:
            for fn in files:
                cand = fonts / fn
                if cand.is_file():
                    return str(cand)
        if p.suffix.lower() in (".ttf", ".ttc", ".otf"):
            cand = fonts / raw
            if cand.is_file():
                return str(cand)
    for _family, files in finish_mod.DEFAULT_FONT_CANDIDATES:
        for fn in files:
            cand = fonts / fn
            if cand.is_file():
                return str(cand)
    return None


def _parse_color(raw: Any, default: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    """Parse #RGB/#RRGGBB/#RRGGBBAA, rgb()/rgba() and a few named colors."""
    if raw is None:
        return default
    if isinstance(raw, (list, tuple)):
        vals = list(raw)
        if len(vals) == 3:
            vals.append(1.0)
        if len(vals) == 4:
            try:
                r, g, b = (int(round(float(v))) for v in vals[:3])
                a_raw = float(vals[3])
                a = a_raw * 255 if a_raw <= 1 else a_raw
                return (max(0, min(255, r)), max(0, min(255, g)),
                        max(0, min(255, b)), max(0, min(255, int(round(a)))))
            except (TypeError, ValueError):
                return default
        return default
    s = str(raw).strip().lower()
    if not s or s in ("none", "transparent"):
        return (0, 0, 0, 0)
    named = {
        "black": (0, 0, 0, 255), "white": (255, 255, 255, 255),
        "red": (255, 0, 0, 255), "green": (0, 128, 0, 255),
        "blue": (0, 0, 255, 255), "yellow": (255, 255, 0, 255),
        "gray": (128, 128, 128, 255), "grey": (128, 128, 128, 255),
    }
    if s in named:
        return named[s]
    if s.startswith("#"):
        h = s[1:]
        try:
            if len(h) == 3:
                r, g, b = (int(ch * 2, 16) for ch in h)
                return (r, g, b, 255)
            if len(h) == 4:
                r, g, b, a = (int(ch * 2, 16) for ch in h)
                return (r, g, b, a)
            if len(h) == 6:
                return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 255)
            if len(h) == 8:
                return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16))
        except ValueError:
            return default
        return default
    m = re.match(r"rgba?\(([^)]+)\)", s)
    if m:
        parts = [p for p in re.split(r"[,/\s]+", m.group(1).strip()) if p]
        if len(parts) < 3:
            return default

        def _channel(part: str) -> int:
            if part.endswith("%"):
                return int(round(float(part[:-1]) * 255.0 / 100.0))
            return int(round(float(part)))

        try:
            r, g, b = (_channel(parts[0]), _channel(parts[1]), _channel(parts[2]))
            if len(parts) >= 4:
                a_part = parts[3]
                if a_part.endswith("%"):
                    a = float(a_part[:-1]) / 100.0
                else:
                    a = float(a_part)
                alpha = int(round(max(0.0, min(1.0, a)) * 255.0))
            else:
                alpha = 255
            return (max(0, min(255, r)), max(0, min(255, g)),
                    max(0, min(255, b)), alpha)
        except (TypeError, ValueError):
            return default
    return default


def _ass_colour(raw: Any, default: tuple[int, int, int, int]) -> str:
    """Convert a CSS-ish colour to ASS ``&HAABBGGRR`` (00 alpha = opaque)."""
    r, g, b, a = _parse_color(raw, default)
    alpha = max(0, min(255, 255 - int(a)))
    return f"&H{alpha:02X}{b:02X}{g:02X}{r:02X}"


def _subtitle_force_style(style: dict, font: str, width: int, height: int) -> str:
    """Convert subtitles-doc style (1080-width px base) to libass force_style.

    The workbench UI previews ``font_size`` / ``outline`` / ``margin_v`` as
    pixels on a 1080-wide base.  libass uses a 288-unit script space for SRT
    input, so the pixel values are scaled by output width/1080 and then by
    288/output height.  This keeps the preview and the burned result aligned.
    """
    w = max(1, int(width))
    h = max(1, int(height))

    def _num(key: str, default: float) -> float:
        try:
            return float(style.get(key, default))
        except (TypeError, ValueError):
            return float(default)

    font_px = max(1.0, _num("font_size", 48)) * (w / 1080.0)
    outline_px = max(0.0, _num("outline", 2)) * (w / 1080.0)
    margin_px = max(0.0, _num("margin_v", 80)) * (w / 1080.0)
    side_px = max(0.0, 0.045 * w)
    scale_to_ass = 288.0 / h

    position = str(style.get("position") or "bottom").lower()
    if position not in ("top", "middle", "bottom"):
        position = "bottom"
    try:
        alignment = int(style.get("alignment") or 2)
    except (TypeError, ValueError):
        alignment = 2
    horizontal = ((alignment - 1) % 3) + 1  # 1 left / 2 center / 3 right
    vertical_base = {"bottom": 0, "middle": 3, "top": 6}[position]
    ass_alignment = vertical_base + horizontal
    margin_v = 0.0 if position == "middle" else margin_px * scale_to_ass

    safe_font = str(font or "Microsoft YaHei").replace("'", "").replace(",", " ")
    primary = _ass_colour(style.get("color"), (255, 255, 255, 255))
    outline_colour = _ass_colour(style.get("outline_color"), (0, 0, 0, 255))
    return (
        f"FontName={safe_font},FontSize={max(4.0, font_px * scale_to_ass):.2f},"
        f"PrimaryColour={primary},OutlineColour={outline_colour},"
        f"BorderStyle=1,Outline={outline_px * scale_to_ass:.2f},Shadow=0,"
        f"Alignment={ass_alignment},MarginV={margin_v:.2f},"
        f"MarginL={side_px * scale_to_ass:.2f},MarginR={side_px * scale_to_ass:.2f}"
    )


def _subtitle_filter(srt_name: str, *, style: dict, font: str,
                     fonts_dir: str | None, width: int, height: int) -> str:
    """Build ``subtitles=`` filter with the subtitles-doc style applied."""
    force = _subtitle_force_style(style, font, width, height)
    parts = [f"filename={srt_name}", f"force_style='{force}'"]
    if fonts_dir:
        parts.append(f"fontsdir='{finish_mod._escape_filter_path(fonts_dir)}'")
    return "subtitles=" + ":".join(parts)


# ================================================================ card rendering
def _wrap_text(text: str, font: Any, max_width: float) -> list[str]:
    """Wrap per character (CJK friendly) without dropping or rewriting any char."""
    out: list[str] = []
    for raw in str(text or "").split("\n"):
        if raw == "":
            out.append("")
            continue
        cur = ""
        for ch in raw:
            trial = cur + ch
            if cur and font.getlength(trial) > max_width:
                out.append(cur)
                cur = ch
            else:
                cur = trial
        out.append(cur)
    return out


def _render_card_png(card: dict, width: int, height: int, sx: float, sy: float,
                     font_path: str, png_path: Path) -> dict:
    from PIL import Image, ImageDraw, ImageFont

    style = card.get("style") if isinstance(card.get("style"), dict) else {}
    title = str(card.get("title") or "")
    text = str(card.get("text") or "")
    align = str(style.get("align") or "left").lower()
    if align not in ("left", "center", "right"):
        align = "left"
    scale = min(sx, sy)
    try:
        base_size = int(round(float(style.get("font_size", 36)) * scale))
    except (TypeError, ValueError):
        base_size = 36
    base_size = max(8, base_size)
    try:
        padding = max(0, int(round(float(style.get("padding", 18)) * scale)))
    except (TypeError, ValueError):
        padding = 18
    try:
        radius = max(0, int(round(float(style.get("border_radius", 18)) * scale)))
    except (TypeError, ValueError):
        radius = 18
    bg = _parse_color(style.get("background", "rgba(0,0,0,0.55)"), (0, 0, 0, 140))
    color = _parse_color(style.get("color", "#FFFFFF"), (255, 255, 255, 255))

    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    if bg[3] > 0:
        r = min(radius, width // 2, height // 2)
        draw.rounded_rectangle((0, 0, width - 1, height - 1), radius=r, fill=bg)

    avail_w = max(1, width - 2 * padding)
    avail_h = max(1, height - 2 * padding)
    chosen = None
    min_size = 6
    for size in range(base_size, min_size - 1, -1):
        font = ImageFont.truetype(font_path, size)
        title_lines = _wrap_text(title, font, avail_w)
        text_lines = _wrap_text(text, font, avail_w)
        line_h = max(1, int(round(size * 1.28)))
        gap = int(round(size * 0.35)) if title_lines and text_lines else 0
        total_h = len(title_lines) * line_h + len(text_lines) * line_h + gap
        if total_h <= avail_h:
            chosen = (font, title_lines, text_lines, line_h, gap)
            break
    warning = None
    if chosen is None:
        font = ImageFont.truetype(font_path, min_size)
        title_lines = _wrap_text(title, font, avail_w)
        text_lines = _wrap_text(text, font, avail_w)
        line_h = max(1, int(round(min_size * 1.28)))
        gap = int(round(min_size * 0.35)) if title_lines and text_lines else 0
        chosen = (font, title_lines, text_lines, line_h, gap)
        warning = "文本超出卡片尺寸，已用最小字号绘制（可能被裁切）"

    font, title_lines, text_lines, line_h, gap = chosen
    y = padding

    def _draw_line(line: str) -> None:
        nonlocal y
        if line:
            tw = draw.textlength(line, font=font)
            if align == "center":
                x = (width - tw) / 2.0
            elif align == "right":
                x = width - padding - tw
            else:
                x = padding
            draw.text((x, y), line, font=font, fill=color, anchor="lt")
        y += line_h

    for line in title_lines:
        _draw_line(line)
    if title_lines and text_lines:
        y += gap
    for line in text_lines:
        _draw_line(line)

    png_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(png_path, "PNG")
    return {"width": width, "height": height, "warning": warning}


def _prepare_cards(st: Settings, pid: str, doc: Any, canvas: tuple[int, int],
                   total: float, run_dir: Path) -> dict:
    """Generate card PNGs and overlay metadata for the cards document."""
    result: dict[str, Any] = {
        "cards": [], "count": 0, "warnings": [],
        "canvas": [1088, 1920], "pad": 96, "font": None,
        # anchor is relative to the safe area (like auto_finish.py's full-canvas
        # card PNGs cropped at pad): final overlay position = anchor * scale.
        "pad_note": "pad is the safe-area reference; overlay x/y = anchor * canvas→video scale",
    }
    if not isinstance(doc, dict):
        return result
    raw_cards = doc.get("cards")
    if not isinstance(raw_cards, list) or not raw_cards:
        return result

    cw, ch = int(canvas[0]), int(canvas[1])
    canvas_ref = doc.get("canvas")
    if isinstance(canvas_ref, (list, tuple)) and len(canvas_ref) == 2:
        try:
            rw, rh = float(canvas_ref[0]), float(canvas_ref[1])
            if rw > 0 and rh > 0:
                result["canvas"] = [int(round(rw)), int(round(rh))]
        except (TypeError, ValueError):
            pass
    try:
        result["pad"] = float(doc.get("pad", 96))
    except (TypeError, ValueError):
        result["pad"] = 96.0
    sx = cw / float(result["canvas"][0])
    sy = ch / float(result["canvas"][1])

    valid: list[tuple[int, dict, float, float, str, str]] = []
    for i, card in enumerate(raw_cards):
        if not isinstance(card, dict):
            result["warnings"].append(f"卡片 #{i + 1} 不是对象，已跳过")
            continue
        if card.get("visible") is False:
            continue
        try:
            start = float(card.get("start"))
            end = float(card.get("end"))
        except (TypeError, ValueError):
            result["warnings"].append(f"卡片 #{i + 1} 时间无效，已跳过")
            continue
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            result["warnings"].append(f"卡片 #{i + 1} end<=start，已跳过")
            continue
        title = str(card.get("title") or "")
        text = str(card.get("text") or "")
        if not title.strip() and not text.strip():
            result["warnings"].append(f"卡片 #{i + 1} 文本为空，已跳过")
            continue
        eff_start = max(0.0, start)
        eff_end = min(float(total), end)
        if eff_end <= eff_start + 1e-6:
            result["warnings"].append(f"卡片 #{i + 1} 不在时间线内，已跳过")
            continue
        if eff_end - eff_start < 1.0 / FPS:
            result["warnings"].append(f"卡片 #{i + 1} 时长不足一帧，已跳过")
            continue
        valid.append((i, card, eff_start, eff_end, title, text))
    result["count"] = len(valid)
    if not valid:
        return result

    try:
        import PIL  # noqa: F401
    except Exception:  # noqa: BLE001
        result["warnings"].append("缺少 Pillow，无法生成悬浮卡片 PNG；本次未叠卡片")
        return result

    png_dir = run_dir / "cards"
    png_dir.mkdir(parents=True, exist_ok=True)
    font_cache: dict[str, str | None] = {}
    warned_fallback: set[str] = set()
    for idx, (i, card, eff_start, eff_end, title, text) in enumerate(valid):
        style = card.get("style") if isinstance(card.get("style"), dict) else {}
        font_name = str(style.get("font") or "").strip() or None
        font_path: str | None = None
        if font_name:
            if font_name not in font_cache:
                font_cache[font_name] = _font_file_for(font_name)
            font_path = font_cache[font_name]
        if not font_path:
            font_path = _font_file_for(None)
            if font_path and font_name and font_name not in warned_fallback:
                warned_fallback.add(font_name)
                result["warnings"].append(
                    f"卡片字体 {font_name} 未找到，使用系统默认中文字体"
                )
        if not font_path:
            result["warnings"].append(
                "未找到中文字体文件（微软雅黑/SimHei），无法生成悬浮卡片 PNG；本次未叠卡片"
            )
            result["cards"] = []
            return result

        size = card.get("size")
        if not (isinstance(size, (list, tuple)) and len(size) == 2):
            size = [360, 140]
        try:
            size_w, size_h = float(size[0]), float(size[1])
            if size_w <= 0 or size_h <= 0:
                raise ValueError("size")
        except (TypeError, ValueError):
            result["warnings"].append(f"卡片 {card.get('id') or i} size 无效，已跳过")
            continue
        card_w = max(1, int(round(size_w * sx)))
        card_h = max(1, int(round(size_h * sy)))
        anchor = card.get("anchor")
        try:
            if isinstance(anchor, dict):
                ax = float(anchor.get("x", 0.0))
                ay = float(anchor.get("y", 0.0))
            elif isinstance(anchor, (list, tuple)) and len(anchor) == 2:
                ax = float(anchor[0])
                ay = float(anchor[1])
            else:
                ax = ay = 0.0
        except (TypeError, ValueError):
            ax = ay = 0.0
        x = int(round(ax * sx))
        y = int(round(ay * sy))

        fade = card.get("fade") if isinstance(card.get("fade"), dict) else {}
        try:
            fade_in = max(0.0, float(fade.get("in", 0.25)))
        except (TypeError, ValueError):
            fade_in = 0.25
        try:
            fade_out = max(0.0, float(fade.get("out", 0.3)))
        except (TypeError, ValueError):
            fade_out = 0.3
        duration = eff_end - eff_start
        if fade_in + fade_out > duration and fade_in + fade_out > 0:
            k = duration / (fade_in + fade_out)
            fade_in *= k
            fade_out *= k

        png_path = png_dir / f"card_{idx + 1:02d}.png"
        try:
            meta = _render_card_png(card, card_w, card_h, sx, sy, font_path, png_path)
        except Exception as exc:  # noqa: BLE001
            result["warnings"].append(f"卡片 {card.get('id') or i} PNG 生成失败：{exc}")
            continue
        if meta.get("warning"):
            result["warnings"].append(f"卡片 {card.get('id') or i}：{meta['warning']}")
        result["cards"].append({
            "id": str(card.get("id") or f"card_{idx + 1}"),
            "kind": str(card.get("kind") or "text"),
            "title": title,
            "text": text,
            "start": round(eff_start, 3),
            "end": round(eff_end, 3),
            "x": x,
            "y": y,
            "width": card_w,
            "height": card_h,
            "png_path": str(png_path),
            "png_rel": finish_mod._rel_to_project(st, pid, png_path),
            "fade_in": round(fade_in, 3),
            "fade_out": round(fade_out, 3),
            "fade_out_start": round(eff_end - fade_out, 3),
            "duration": round(duration, 3),
        })
        result["font"] = font_path

    if not result["cards"]:
        result["warnings"].append("所有卡片均未生成，本次未叠卡片")
    return result


# ================================================================ subtitles
def overlay_cards_on_video(
    st: Settings,
    pid: str,
    src_video: Path,
    dst_video: Path,
    cards_doc: Any,
    canvas: tuple[int, int],
    total: float,
    run_dir: Path,
) -> dict:
    """Overlay the episode's floating cards onto an already-rendered 1x video.

    Used by the M5 ``FT-CARDS-HARDSUB`` finish template.  The source video is
    left untouched; the caller replaces it only when this returns applied=True.
    Card timing / sizing / fading follow the same cards-document contract as the
    edit timeline renderer.  Failures are reported, never faked.
    """
    prepared = _prepare_cards(st, pid, cards_doc, canvas, total, run_dir)
    warnings = list(prepared.get("warnings") or [])
    cards = prepared.get("cards") or []
    if not cards:
        if not warnings:
            warnings.append("本集没有可叠加的悬浮卡片（或全部不可见/超出时长）")
        return {
            "applied": False,
            "count": 0,
            "warnings": warnings,
            "cards": cards,
            "font": prepared.get("font"),
        }

    inputs: list[str] = ["-i", str(src_video)]
    chains: list[str] = ["[0:v]setpts=PTS-STARTPTS[base]"]
    cur = "base"
    for idx, card in enumerate(cards):
        input_idx = idx + 1
        duration = float(card["duration"])
        start = float(card["start"])
        end = float(card["end"])
        inputs += [
            "-loop", "1", "-framerate", str(FPS), "-t", f"{duration:.3f}",
            "-i", str(card["png_path"]),
        ]
        chain = (
            f"[{input_idx}:v]format=rgba,setsar=1,"
            f"setpts=PTS-STARTPTS+{start:.3f}/TB"
        )
        if float(card.get("fade_in") or 0.0) > 0:
            chain += (
                f",fade=t=in:st={start:.3f}:d={float(card['fade_in']):.3f}:alpha=1"
            )
        if float(card.get("fade_out") or 0.0) > 0:
            chain += (
                f",fade=t=out:st={float(card['fade_out_start']):.3f}:"
                f"d={float(card['fade_out']):.3f}:alpha=1"
            )
        chain += f"[cardv{idx}]"
        chains.append(chain)
        nxt = f"vov{idx}"
        chains.append(
            f"[{cur}][cardv{idx}]overlay=x={card['x']}:y={card['y']}:eof_action=pass:"
            f"enable='between(t,{start:.3f},{end:.3f})'[{nxt}]"
        )
        cur = nxt

    script = run_dir / "filter_cards.txt"
    script.write_text(";".join(chains), encoding="utf-8", newline="\n")
    cmd = [st.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y"] + inputs + [
        "-filter_complex_script", script.name,
        "-map", f"[{cur}]", "-map", "0:a?",
        "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "copy", "-movflags", "+faststart", str(dst_video),
    ]
    try:
        rc, _out, err = finish_mod._exec(cmd, cwd=run_dir, timeout=RENDER_TIMEOUT)
    except Exception as exc:  # noqa: BLE001
        rc, err = -1, f"{type(exc).__name__}: {exc}"
    if rc != 0:
        warnings.append(f"悬浮卡片叠加失败，保留无卡片 1x：{_tail(err, 400) or f'rc={rc}'}")
        return {
            "applied": False,
            "count": 0,
            "warnings": warnings,
            "cards": cards,
            "font": prepared.get("font"),
        }
    return {
        "applied": True,
        "count": len(cards),
        "warnings": warnings,
        "cards": cards,
        "font": prepared.get("font"),
    }


def _normalize_cues(raw: Any) -> tuple[list[dict], list[str]]:
    warnings: list[str] = []
    if not isinstance(raw, list):
        return [], ["字幕文档 cues 不是数组，已忽略"]
    out: list[dict] = []
    for i, cue in enumerate(raw):
        if not isinstance(cue, dict):
            warnings.append(f"字幕 #{i + 1} 不是对象，已跳过")
            continue
        text = str(cue.get("text") or "").strip()
        if not text:
            warnings.append(f"字幕 #{i + 1} 文本为空，已跳过")
            continue
        try:
            start = float(cue.get("start"))
            end = float(cue.get("end"))
        except (TypeError, ValueError):
            warnings.append(f"字幕 #{i + 1} 时间无效，已跳过")
            continue
        if not math.isfinite(start) or not math.isfinite(end) or end <= start or end <= 0:
            warnings.append(f"字幕 #{i + 1} end<=start，已跳过")
            continue
        start = max(0.0, start)
        if end <= start:
            warnings.append(f"字幕 #{i + 1} 时间无效，已跳过")
            continue
        out.append({
            "id": cue.get("id"),
            "start": round(start, 3),
            "end": round(end, 3),
            "text": text,
            "speaker": str(cue.get("speaker") or ""),
        })
    out.sort(key=lambda c: (c["start"], c["end"]))
    return out, warnings


# ================================================================ filter graph
def _build_filter_graph(segments: list[dict], canvas: tuple[int, int],
                        cards: list[dict], sub_filter: str | None,
                        *, use_cards: bool, use_subs: bool) -> tuple[str, str, str, list[str]]:
    w, h = int(canvas[0]), int(canvas[1])
    inputs: list[str] = []
    chains: list[str] = []
    labels: list[str] = []
    input_idx = 0

    for i, seg in enumerate(segments):
        dur = float(seg["duration"])
        if seg["kind"] == "gap":
            chains.append(
                f"color=c=black:s={w}x{h}:r={FPS}:d={dur:.3f},format=yuv420p,setsar=1[v{i}]"
            )
            chains.append(
                f"anullsrc=r={AUDIO_SR}:cl=stereo,atrim=duration={dur:.3f},"
                f"asetpts=PTS-STARTPTS[a{i}]"
            )
        else:
            k = input_idx
            input_idx += 1
            inputs += ["-ss", f"{float(seg['in']):.3f}", "-t", f"{dur:.3f}",
                       "-i", str(seg["path"])]
            chains.append(
                f"[{k}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps={FPS},"
                f"format=yuv420p,trim=duration={dur:.3f},setpts=PTS-STARTPTS[v{i}]"
            )
            if seg.get("has_audio"):
                chains.append(
                    f"[{k}:a]aresample={AUDIO_SR},"
                    f"aformat=sample_fmts=fltp:sample_rates={AUDIO_SR}:channel_layouts=stereo,"
                    f"apad,atrim=duration={dur:.3f},asetpts=PTS-STARTPTS[a{i}]"
                )
            else:
                chains.append(
                    f"anullsrc=r={AUDIO_SR}:cl=stereo,atrim=duration={dur:.3f},"
                    f"asetpts=PTS-STARTPTS[a{i}]"
                )
        labels.append(f"[v{i}][a{i}]")

    n = len(segments)
    if n == 1:
        cur, acat = "v0", "a0"
    else:
        chains.append(f"{''.join(labels)}concat=n={n}:v=1:a=1[vcat][acat]")
        cur, acat = "vcat", "acat"

    if use_cards and cards:
        for ci, card in enumerate(cards):
            k = input_idx
            input_idx += 1
            inputs += ["-loop", "1", "-framerate", str(FPS), "-t",
                       f"{card['duration']:.3f}", "-i", str(card["png_path"])]
            chain = (f"[{k}:v]format=rgba,setsar=1,"
                     f"setpts=PTS-STARTPTS+{card['start']:.3f}/TB")
            if card["fade_in"] > 0:
                chain += (f",fade=t=in:st={card['start']:.3f}:"
                          f"d={card['fade_in']:.3f}:alpha=1")
            if card["fade_out"] > 0:
                chain += (f",fade=t=out:st={card['fade_out_start']:.3f}:"
                          f"d={card['fade_out']:.3f}:alpha=1")
            chain += f"[cardv{ci}]"
            chains.append(chain)
            nxt = f"vov{ci}"
            chains.append(
                f"[{cur}][cardv{ci}]overlay=x={card['x']}:y={card['y']}:eof_action=pass:"
                f"enable='between(t,{card['start']:.3f},{card['end']:.3f})'[{nxt}]"
            )
            cur = nxt

    if use_subs and sub_filter:
        chains.append(f"[{cur}]{sub_filter}[vout]")
        cur = "vout"

    return ";".join(chains), f"[{cur}]", f"[{acat}]", inputs


def _run_ffmpeg(st: Settings, run_dir: Path, segments: list[dict],
                canvas: tuple[int, int], cards: list[dict], sub_filter: str | None,
                *, use_cards: bool, use_subs: bool, out_path: Path) -> tuple[int, str, str]:
    fc, vlabel, alabel, inputs = _build_filter_graph(
        segments, canvas, cards, sub_filter, use_cards=use_cards, use_subs=use_subs,
    )
    script = run_dir / "filter_1x.txt"
    script.write_text(fc, encoding="utf-8", newline="\n")
    cmd = [st.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y"] + inputs + [
        "-filter_complex_script", script.name,
        "-map", vlabel, "-map", alabel,
        "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
        "-movflags", "+faststart", str(out_path),
    ]
    return finish_mod._exec(cmd, cwd=run_dir, timeout=RENDER_TIMEOUT)


def _speed_cmd(ffmpeg: str, src: Path, dst: Path) -> list[str]:
    fc = f"[0:v]setpts=PTS/{SPEED},fps={FPS}[v];[0:a]atempo={SPEED}[a]"
    return [
        ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", str(src),
        "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
        "-movflags", "+faststart", str(dst),
    ]


def _file_entry(st: Settings, pid: str, tier: str, path: Path) -> dict:
    pr = finish_mod.probe_media(st.ffprobe, path)
    rel = finish_mod._rel_to_project(st, pid, path)
    return {
        "tier": tier,
        "path": str(path),
        "rel_path": rel,
        "url": finish_mod._media_url(pid, rel),
        "duration_sec": round(float(pr.get("duration_sec") or 0.0), 3),
        "width": int(pr.get("width") or 0),
        "height": int(pr.get("height") or 0),
        "size_bytes": path.stat().st_size,
    }


# ================================================================ main entry
def render_edit(st: Settings, pid: str, body: dict | None = None) -> dict:
    """Synchronously render the episode edit timeline; returns structured data."""
    body = body if isinstance(body, dict) else {}
    ep = edit_doc.parse_ep(body.get("ep", 1))
    want_subtitles = _as_bool(body.get("subtitles", True), True)
    want_cards = _as_bool(body.get("cards", True), True)
    rate_1_25 = _as_bool(body.get("rate_1_25", True), True)
    started_at = now_iso()

    with _RENDER_LOCK:
        edit = edit_doc.read_edit(st, pid, ep)
        edit_version = edit["version"]
        norm = edit_doc.normalize_doc(edit["doc"], ep)
        edit_doc.validate_doc(st, pid, norm)
        track = edit_doc.main_video_track(norm)
        if track is None:
            raise ValidationError("edit 文档没有视频轨",
                                  errors=[{"code": "E_VALIDATION", "message": "没有视频轨"}])
        clips = sorted(
            track.get("clips") or [],
            key=lambda c: (float(c.get("start") or 0.0), str(c.get("id") or "")),
        )
        if not clips:
            raise ValidationError(
                "时间线没有片段，无法渲染",
                errors=[{"code": "E_VALIDATION", "message": "时间线没有片段", "ep": ep}],
                fix="先向时间线添加片段",
            )

        warnings: list[str] = []
        timeline_clips: list[dict] = []
        for clip in clips:
            src = clip.get("source") or {}
            path, _rel = edit_doc.resolve_project_file(st, pid, src.get("path"))
            pr = finish_mod.probe_media(st.ffprobe, path)
            width = int(pr.get("width") or 0)
            height = int(pr.get("height") or 0)
            if not pr.get("has_video") or width <= 0 or height <= 0:
                raise ValidationError(
                    f"片段 {clip.get('id')} 源文件没有有效视频流：{src.get('path')}",
                    errors=[{"code": "E_VALIDATION", "message": "源视频无有效视频流",
                             "clip_id": clip.get("id"), "path": src.get("path")}],
                    fix="检查素材文件是否完整可解码",
                )
            actual = float(pr.get("video_duration_sec") or pr.get("duration_sec") or 0.0)
            if actual <= 0.01:
                raise ValidationError(
                    f"片段 {clip.get('id')} 源视频时长无效",
                    errors=[{"code": "E_VALIDATION", "message": "源视频时长无效",
                             "clip_id": clip.get("id")}],
                )
            in_val = float(clip.get("in") or 0.0)
            dur = float(clip.get("duration") or 0.0)
            if in_val + dur > actual + 0.1:
                raise ValidationError(
                    f"片段 {clip.get('id')} 超出源视频实际时长："
                    f"in+duration={in_val + dur:.3f} > {actual:.3f}",
                    errors=[{"code": "E_VALIDATION",
                             "message": "片段超出源视频实际时长",
                             "clip_id": clip.get("id"), "in": in_val,
                             "duration": dur, "actual_duration": round(actual, 3)}],
                    fix="调整 in/duration 后重试",
                )
            if in_val + dur > actual + 0.02:
                warnings.append(
                    f"片段 {clip.get('id')} 请求 in+duration={in_val + dur:.3f}s，"
                    f"源视频实际只有 {actual:.3f}s，超出部分不会产生画面"
                )
            timeline_clips.append({
                "clip_id": str(clip.get("id")),
                "path": path,
                "rel_path": _rel,
                "start": float(clip.get("start") or 0.0),
                "in": in_val,
                "duration": dur,
                "has_audio": bool(pr.get("has_audio")),
                "width": width,
                "height": height,
                "source_duration": float(src.get("duration") or 0.0),
                "actual_duration": round(actual, 3),
                "label": src.get("label"),
                "clip_source_id": src.get("clip_id"),
            })

        first = timeline_clips[0]
        canvas = finish_mod.fit_canvas(first["width"], first["height"])
        if int(canvas[0]) <= 0 or int(canvas[1]) <= 0:
            canvas = DEFAULT_CANVAS
        canvas_source = "first_clip_fit"
        cw, ch = int(canvas[0]), int(canvas[1])

        segments: list[dict] = []
        gaps: list[dict] = []
        cursor = 0.0
        for tc in timeline_clips:
            start = round(float(tc["start"]), 3)
            if start > cursor + 1e-6:
                gap = {"kind": "gap", "start": round(cursor, 3),
                       "duration": round(start - cursor, 3)}
                segments.append(gap)
                gaps.append(gap)
            segments.append({"kind": "clip", **tc})
            cursor = start + float(tc["duration"])
        total = round(cursor, 3)
        if total <= 0:
            raise ValidationError("时间线总时长为 0，无法渲染",
                                  errors=[{"code": "E_VALIDATION", "message": "时间线总时长为 0"}])

        # ---- subtitles document
        cues: list[dict] = []
        sub_style: dict = {}
        sub_version: int | None = None
        if want_subtitles:
            sub_res = creative_docs.read_doc(
                st, pid, "subtitles", scope_for_ep(ep),
                default={"schema_version": 1, "ep": ep, "cues": [], "style": {}},
            )
            sub_version = int(sub_res.get("version") or 0)
            sub_doc = sub_res.get("doc") if isinstance(sub_res.get("doc"), dict) else {}
            cues, cue_warnings = _normalize_cues(sub_doc.get("cues"))
            warnings.extend(cue_warnings)
            if isinstance(sub_doc.get("style"), dict):
                sub_style = sub_doc["style"]
            if cues and cues[-1]["end"] > total + 0.05:
                warnings.append(
                    f"字幕结束时间 {cues[-1]['end']:.3f}s 超出成片时长 {total:.3f}s，"
                    "超出部分不会显示"
                )

        # ---- cards document
        cards_doc: dict = {}
        cards_version: int | None = None
        if want_cards:
            cards_res = creative_docs.read_doc(
                st, pid, "cards", scope_for_ep(ep),
                default={"schema_version": 1, "ep": ep, "canvas": [1088, 1920],
                         "pad": 96, "cards": []},
            )
            cards_version = int(cards_res.get("version") or 0)
            cards_doc = cards_res.get("doc") if isinstance(cards_res.get("doc"), dict) else {}

        run_dir, run_name = _make_run_dir(st, pid, ep)
        rel_dir = finish_mod._rel_to_project(st, pid, run_dir)

        # ---- SRT + subtitle burn decision
        srt_path: Path | None = None
        chosen_font, fonts_dir, font_found = finish_mod._pick_font()
        style_font = str(sub_style.get("font") or "").strip()
        if style_font and not Path(style_font).suffix and _font_file_for(style_font):
            chosen_font = style_font
            font_found = True
        libass = finish_mod.ffmpeg_has_filter(st.ffmpeg, "subtitles")
        sub_available = bool(want_subtitles and cues and libass)
        sub_filter: str | None = None
        if want_subtitles and cues:
            srt_cues = [
                {"start_ms": int(round(c["start"] * 1000)),
                 "end_ms": int(round(c["end"] * 1000)),
                 "text": c["text"]}
                for c in cues
            ]
            srt_path = run_dir / "subtitles.srt"
            finish_mod._write_text(srt_path, finish_mod.format_srt(srt_cues))
            if not libass:
                warnings.append("ffmpeg 缺少 libass subtitles 滤镜，未能烧录硬字幕")
            elif not font_found:
                warnings.append(
                    f"未找到中文字体文件（微软雅黑/SimHei，{fonts_dir or 'fonts dir'}），"
                    f"硬字幕使用 libass 回退字体（FontName={chosen_font}）"
                )
            if libass:
                sub_filter = _subtitle_filter(
                    "subtitles.srt", style=sub_style, font=chosen_font,
                    fonts_dir=fonts_dir, width=cw, height=ch,
                )

        # ---- cards
        cards_info = {"cards": [], "count": 0, "warnings": [],
                      "canvas": [1088, 1920], "pad": 96, "font": None}
        if want_cards and cards_doc:
            cards_info = _prepare_cards(st, pid, cards_doc, canvas, total, run_dir)
            warnings.extend(cards_info["warnings"])
        cards_prepared = cards_info["cards"]
        cards_available = bool(cards_prepared)

        # ---- 1x render with an honest fallback ladder
        out_1x = run_dir / "edit_1x.mp4"
        attempts: list[tuple[bool, bool]] = []
        if sub_available and cards_available:
            attempts.append((True, True))
        if cards_available:
            attempts.append((False, True))
        if sub_available:
            attempts.append((True, False))
        attempts.append((False, False))
        seen: set[tuple[bool, bool]] = set()
        unique_attempts = [a for a in attempts if not (a in seen or seen.add(a))]

        first_error = ""
        used_subs = used_cards = False
        for use_subs, use_cards in unique_attempts:
            rc, _out, err = _run_ffmpeg(
                st, run_dir, segments, canvas, cards_prepared, sub_filter,
                use_cards=use_cards, use_subs=use_subs, out_path=out_1x,
            )
            if rc == 0:
                used_subs, used_cards = use_subs, use_cards
                break
            if not first_error:
                first_error = _tail(err) or f"rc={rc}"
            if rc in (124, 126, 127):
                # Timeout / ffmpeg missing or not executable: retrying other
                # feature combinations would just repeat the same failure.
                reason = "超时" if rc == 124 else "无法执行 ffmpeg"
                raise ManjuError(
                    "E_EDIT_RENDER_FAILED",
                    f"ffmpeg 合成剪辑成片{reason}：{_tail(err) or f'rc={rc}'}",
                    fix="确认 ffmpeg 可用且素材可完整解码后重试",
                    details={"stderr_tail": _tail(err, 800), "output_dir": rel_dir},
                    http_status=500,
                )
        else:
            raise ManjuError(
                "E_EDIT_RENDER_FAILED",
                f"ffmpeg 合成剪辑成片失败：{_tail(first_error) or '未知错误'}",
                fix="检查源视频是否可完整解码、ffmpeg 是否可用；查看输出目录中的 filter_1x.txt",
                details={"stderr_tail": first_error, "output_dir": rel_dir},
                http_status=500,
            )

        if sub_available and not used_subs:
            warnings.append(f"硬字幕烧录失败，已回退为无字幕成片：{first_error}")
        if cards_available and not used_cards:
            warnings.append(f"悬浮卡片叠加失败，已回退为无卡片成片：{first_error}")

        # ---- probe 1x
        pr_1x = finish_mod.probe_media(st.ffprobe, out_1x)
        d1 = float(pr_1x.get("duration_sec") or 0.0)
        if d1 <= 0:
            raise ManjuError("E_EDIT_RENDER_FAILED", "1x 成片时长为 0，合成失败",
                             fix="检查 ffmpeg 日志后重试", http_status=500)
        tol = round(0.25 + 0.02 * len(segments), 3)
        if abs(d1 - total) > tol:
            warnings.append(
                f"1x 实测时长 {d1:.3f}s 与时间线 {total:.3f}s 偏差超容差 ±{tol}s"
            )

        # ---- 1.25x from the complete 1x file
        out_125: Path | None = None
        if rate_1_25:
            out_125 = run_dir / "edit_1.25x.mp4"
            rc, _out, err = finish_mod._exec(
                _speed_cmd(st.ffmpeg, out_1x, out_125), timeout=RENDER_TIMEOUT,
            )
            if rc != 0:
                raise ManjuError(
                    "E_EDIT_RENDER_FAILED",
                    f"ffmpeg 生成 1.25x 成片失败：{_tail(err) or 'rc=%s' % rc}",
                    fix="检查 ffmpeg 日志后重试",
                    details={"stderr_tail": _tail(err, 800), "output_dir": rel_dir},
                    http_status=500,
                )

        # ---- file entries
        files: list[dict] = []
        files.append(_file_entry(st, pid, "1x", out_1x))
        if out_125 is not None and out_125.is_file():
            files.append(_file_entry(st, pid, "1.25x", out_125))
        d1 = round(float(pr_1x.get("duration_sec") or 0.0), 3)

        srt_rel = finish_mod._rel_to_project(st, pid, srt_path) if srt_path else None
        sub_info = {
            "requested": bool(want_subtitles),
            "doc_version": sub_version,
            "cues": len(cues),
            "burned": bool(used_subs and cues),
            "srt_path": str(srt_path) if srt_path and srt_path.is_file() else None,
            "srt_rel_path": srt_rel,
            "srt_url": finish_mod._media_url(pid, srt_rel) if srt_rel else None,
            "font": chosen_font if used_subs else None,
            "attempted_font": chosen_font if want_subtitles and cues else None,
            "font_found": bool(font_found) if want_subtitles and cues else None,
            "libass": bool(libass),
            "style": "subtitles doc style (font_size/outline/margin_v on 1080-width base; libass force_style)",
            "style_doc": sub_style,
        }
        card_info_public = {
            "requested": bool(want_cards),
            "doc_version": cards_version,
            "count": int(cards_info.get("count") or 0),
            "applied_count": len(cards_prepared) if used_cards else 0,
            "burned": bool(used_cards and cards_prepared),
            "canvas": cards_info.get("canvas"),
            "pad": cards_info.get("pad"),
            "pad_note": cards_info.get("pad_note"),
            "font": cards_info.get("font"),
            "items": [
                {
                    "id": c["id"], "kind": c["kind"], "title": c["title"],
                    "text": c["text"],
                    "start": c["start"], "end": c["end"],
                    "x": c["x"], "y": c["y"],
                    "width": c["width"], "height": c["height"],
                    "png_path": c["png_path"], "png_rel": c["png_rel"],
                    "fade_in": c["fade_in"], "fade_out": c["fade_out"],
                    "fade_out_start": c["fade_out_start"],
                }
                for c in cards_prepared
            ] if used_cards else [],
        }

        report = {
            "schema_version": 1,
            "status": "succeeded",
            "project_id": pid,
            "ep": ep,
            "created_at": started_at,
            "edit_version": edit_version,
            "canvas": [cw, ch],
            "canvas_source": canvas_source,
            "fps": FPS,
            "audio": {"codec": "aac", "sample_rate": AUDIO_SR, "channels": AUDIO_CH,
                      "bitrate": AUDIO_BITRATE},
            "duration_sec": d1,
            "timeline_duration_sec": total,
            "rate_1_25": bool(rate_1_25),
            "clip_count": len(timeline_clips),
            "gap_count": len(gaps),
            "clips": [
                {
                    "clip_id": c["clip_id"],
                    "label": c.get("label"),
                    "clip_source_id": c.get("clip_source_id"),
                    "path": str(c["path"]),
                    "rel_path": c["rel_path"],
                    "start": round(c["start"], 3),
                    "in": round(c["in"], 3),
                    "duration": round(c["duration"], 3),
                    "has_audio": c["has_audio"],
                    "width": c["width"],
                    "height": c["height"],
                    "source_duration": round(c["source_duration"], 3),
                    "actual_duration": c["actual_duration"],
                }
                for c in timeline_clips
            ],
            "gaps": gaps,
            "files": files,
            "subtitles": sub_info,
            "cards": card_info_public,
            "warnings": warnings,
            "ffmpeg": st.ffmpeg,
            "ffprobe": st.ffprobe,
            "output_dir": rel_dir,
        }
        report_path = run_dir / "report.json"
        finish_mod._write_json(report_path, report)

        return {
            "files": files,
            "duration_sec": d1,
            "subtitles": sub_info,
            "cards": card_info_public,
            "report_path": str(report_path),
            "warnings": warnings,
            "ep": ep,
            "canvas": [cw, ch],
            "output_dir": rel_dir,
        }


__all__ = ["render_edit"]
