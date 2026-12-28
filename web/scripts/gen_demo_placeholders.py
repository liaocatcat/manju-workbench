#!/usr/bin/env python3
"""Generate neutral demo four-view placeholders for Manju Workbench.

The public repository does NOT ship real style-reference images.  Demo/offline
mode uses these original gradient placeholders so the UI can exercise the style
gallery and lightbox without bundling any third-party or personal artwork.

Output (same filenames as the demo data expects):

    web/public/demo/fourviews/<style>.jpg       (large, 4:3)
    web/public/demo/fourviews/<style>-sm.jpg    (small, 4:3)

Each image is an original abstract gradient + a 2x2 "four-view" panel motif +
the style code/name.  No people, no photos, no copyrighted assets.

Usage (requires Pillow):

    python web/scripts/gen_demo_placeholders.py

Run from anywhere; paths are resolved relative to this script.
"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

WEB = Path(__file__).resolve().parents[1]
OUT = WEB / "public" / "demo" / "fourviews"

LARGE_SIZE = (1000, 750)
SMALL_SIZE = (400, 300)
TARGET_TOTAL_KB = 300

# key, Chinese name, palette (start, mid, end), accent, motif index
STYLES: list[tuple[str, str, tuple[str, str, str], str, int]] = [
    ("real_a", "真人A · 清冷单特写", ("#1b2638", "#334a66", "#8fa8c2"), "#d7e6f5", 0),
    ("real_b", "真人B · 双人生活流", ("#3a2a1e", "#7a5334", "#d9b184"), "#ffe9c9", 1),
    ("d25_a", "2.5D A · 清透少女", ("#4a2a3d", "#a8506f", "#f0b7c8"), "#fff0f5", 2),
    ("d25_b", "2.5D B · 柔和日常", ("#203a36", "#4f7d72", "#b9d6c8"), "#eafff6", 3),
    ("d25_c", "2.5D C · 暗黑蔷薇少女", ("#1d1426", "#4a2748", "#9a4f76"), "#f3d6e6", 0),
    ("d25_d", "2.5D D · 成熟精致", ("#2c2418", "#7a5c3a", "#d8b77c"), "#fff3dc", 1),
    ("d25_e", "2.5D E · 原图复刻", ("#1b1a3a", "#3f3a86", "#9a8fe0"), "#e9e6ff", 2),
    ("anime", "日漫赛璐璐 · 2D 动画", ("#1b3550", "#3f78b8", "#a9d8f5"), "#fff4e0", 3),
]

FONT_CANDIDATES_BOLD = [
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/Dengb.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
FONT_CANDIDATES_REGULAR = [
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/Deng.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def hex_rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def load_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in candidates:
        p = Path(path)
        if p.is_file():
            try:
                return ImageFont.truetype(str(p), size)
            except OSError:
                continue
    return ImageFont.load_default()


def has_cjk_font(font: ImageFont.FreeTypeFont | ImageFont.ImageFont) -> bool:
    return not isinstance(font, ImageFont.ImageFont) and Path(str(getattr(font, "path", ""))).is_file()


def blend(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))  # type: ignore[return-value]


def gradient(size: tuple[int, int], stops: tuple[str, str, str]) -> Image.Image:
    """Smooth diagonal three-stop gradient (rendered small, then upscaled)."""
    c0, c1, c2 = (hex_rgb(s) for s in stops)
    n = 96
    small = Image.new("RGB", (n, n))
    px = small.load()
    for y in range(n):
        for x in range(n):
            t = (x / (n - 1) + y / (n - 1)) / 2.0
            color = blend(c0, c1, t * 2) if t <= 0.5 else blend(c1, c2, (t - 0.5) * 2)
            px[x, y] = color
    return small.resize(size, Image.BICUBIC)


def rgba(value: str, alpha: int) -> tuple[int, int, int, int]:
    r, g, b = hex_rgb(value)
    return (r, g, b, alpha)


def draw_glow(img: Image.Image, center: tuple[int, int], radius: int, color: str, alpha: int) -> None:
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    cx, cy = center
    for i in range(6):
        k = 1.0 - i * 0.15
        r = int(radius * k)
        a = int(alpha * (0.35 + i * 0.13))
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=rgba(color, a))
    img.alpha_composite(overlay)


def draw_motif(d: ImageDraw.ImageDraw, box: tuple[int, int, int, int], accent: str, index: int, scale: float) -> None:
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    r = int(min(x1 - x0, y1 - y0) * 0.26 * scale)
    line = rgba(accent, 150)
    soft = rgba(accent, 42)
    if index == 0:
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=line, width=max(2, int(3 * scale)))
        d.ellipse([cx - r // 3, cy - r // 3, cx + r // 3, cy + r // 3], fill=soft)
    elif index == 1:
        d.arc([cx - r, cy - r, cx + r, cy + r], start=200, end=340, fill=line, width=max(2, int(3 * scale)))
        d.line([cx - r, cy + r // 3, cx, cy - r // 2, cx + r, cy + r // 3], fill=line, width=max(2, int(3 * scale)))
    elif index == 2:
        for k in (-1, 0, 1):
            y = cy + k * int(r * 0.55)
            w = int(r * (0.55 + 0.3 * (1 - abs(k))))
            d.line([cx - w, y, cx + w, y], fill=line, width=max(2, int(3 * scale)))
    else:
        pts = [(cx, cy - r), (cx + r, cy), (cx, cy + r), (cx - r, cy)]
        d.line(pts + [pts[0]], fill=line, width=max(2, int(3 * scale)))
        d.ellipse([cx - r // 4, cy - r // 4, cx + r // 4, cy + r // 4], fill=soft)


def draw_panels(img: Image.Image, area: tuple[int, int, int, int], accent: str, motif: int, scale: float, labels: bool) -> None:
    x0, y0, x1, y1 = area
    gap = max(8, int(22 * scale))
    pw = (x1 - x0 - gap) // 2
    ph = (y1 - y0 - gap) // 2
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    radius = max(8, int(18 * scale))
    font = load_font(FONT_CANDIDATES_REGULAR, max(10, int(15 * scale)))
    idx = 0
    for row in range(2):
        for col in range(2):
            bx0 = x0 + col * (pw + gap)
            by0 = y0 + row * (ph + gap)
            box = (bx0, by0, bx0 + pw, by0 + ph)
            d.rounded_rectangle(box, radius=radius, fill=(255, 255, 255, 16), outline=(255, 255, 255, 46), width=max(1, int(2 * scale)))
            draw_motif(d, box, accent, motif if idx % 2 == 0 else (motif + 1) % 4, scale)
            if labels:
                d.text((bx0 + int(14 * scale), by0 + int(10 * scale)), f"0{idx + 1}", font=font, fill=rgba(accent, 120))
            idx += 1
    img.alpha_composite(overlay)


def fit_text(d: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_width: int) -> str:
    if d.textlength(text, font=font) <= max_width:
        return text
    cut = text
    while len(cut) > 1 and d.textlength(cut + "…", font=font) > max_width:
        cut = cut[:-1]
    return cut + "…"


def make_image(key: str, name: str, palette: tuple[str, str, str], accent: str, motif: int, size: tuple[int, int], large: bool) -> Image.Image:
    w, h = size
    scale = w / 1200.0
    img = gradient(size, palette).convert("RGBA")
    draw_glow(img, (int(w * 0.82), int(h * 0.16)), int(w * 0.42), accent, 60)
    draw_glow(img, (int(w * 0.12), int(h * 0.88)), int(w * 0.34), palette[2], 46)

    # subtle vignette so text stays readable
    vignette = Image.new("RGBA", size, (0, 0, 0, 0))
    vd = ImageDraw.Draw(vignette)
    vd.rectangle([0, 0, w, h], fill=(6, 8, 12, 26))
    img.alpha_composite(vignette)

    d = ImageDraw.Draw(img)
    font_bold = load_font(FONT_CANDIDATES_BOLD, max(14, int(58 * scale)))
    font_name = load_font(FONT_CANDIDATES_REGULAR, max(12, int(30 * scale)))
    font_small = load_font(FONT_CANDIDATES_REGULAR, max(10, int(17 * scale)))
    font_badge = load_font(FONT_CANDIDATES_BOLD, max(10, int(15 * scale)))
    cjk = has_cjk_font(font_name)

    pad = int(54 * scale)
    # top badge
    badge = "MANJU WORKBENCH · DEMO PLACEHOLDER" if large else "MANJU · DEMO"
    bw = int(d.textlength(badge, font=font_badge)) + int(28 * scale)
    bh = int(max(24, 34 * scale))
    d.rounded_rectangle([pad, pad, pad + bw, pad + bh], radius=bh // 2, fill=(8, 10, 14, 120), outline=rgba(accent, 90), width=max(1, int(2 * scale)))
    ty = pad + (bh - int(15 * scale)) // 2 - max(1, int(2 * scale))
    d.text((pad + int(14 * scale), ty), badge, font=font_badge, fill=rgba(accent, 235))

    # four-view panel motif
    top = pad + int(74 * scale)
    bottom = int(h * (0.70 if large else 0.64))
    draw_panels(img, (pad, top, w - pad, bottom), accent, motif, scale, labels=large)
    d = ImageDraw.Draw(img)

    # footer text
    code_y = int(h * (0.73 if large else 0.68))
    d.rectangle([pad, code_y + int(8 * scale), pad + int(6 * scale), code_y + int(64 * scale)], fill=rgba(accent, 220))
    d.text((pad + int(22 * scale), code_y), key, font=font_bold, fill=(255, 255, 255, 242))
    name_y = code_y + int(72 * scale)
    display_name = name if cjk else name.split("·")[-1].strip() or key
    d.text((pad + int(22 * scale), name_y), fit_text(d, display_name, font_name, w - pad * 2 - int(22 * scale)), font=font_name, fill=rgba(accent, 238))

    sub_y = name_y + int(46 * scale)
    if large:
        sub = "四视图占位图 · 非真实参考图 · 仅用于离线演示" if cjk else "Four-view placeholder · not a real style reference"
        d.text((pad + int(22 * scale), sub_y), fit_text(d, sub, font_small, w - pad * 2 - int(22 * scale)), font=font_small, fill=(255, 255, 255, 176))
        right = "FOUR-VIEW / PLACEHOLDER"
        rw = d.textlength(right, font=font_small)
        d.text((w - pad - rw, sub_y), right, font=font_small, fill=rgba(accent, 170))
    else:
        sub = "占位图 · 非真实参考图" if cjk else "Demo placeholder"
        d.text((pad + int(22 * scale), sub_y), sub, font=font_small, fill=(255, 255, 255, 170))

    return img.convert("RGB")


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    total = 0
    for key, name, palette, accent, motif in STYLES:
        large = make_image(key, name, palette, accent, motif, LARGE_SIZE, large=True)
        small = make_image(key, name, palette, accent, motif, SMALL_SIZE, large=False)
        large_path = OUT / f"{key}.jpg"
        small_path = OUT / f"{key}-sm.jpg"
        large.save(large_path, "JPEG", quality=74, optimize=True, progressive=True)
        small.save(small_path, "JPEG", quality=68, optimize=True, progressive=True)
        lkb = large_path.stat().st_size / 1024
        skb = small_path.stat().st_size / 1024
        total += lkb + skb
        print(f"[gen] {key:7} large {lkb:5.1f}KB  small {skb:4.1f}KB")
    print(f"[gen] {len(STYLES)} styles, {len(STYLES) * 2} files, total {total:.1f}KB -> {OUT}")
    if total > TARGET_TOTAL_KB:
        print(f"[gen] warning: total {total:.1f}KB exceeds target {TARGET_TOTAL_KB}KB", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
