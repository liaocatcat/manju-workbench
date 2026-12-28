"""M5 成片/交付核心（ffmpeg）：段表探测 → SRT → 1x 硬字幕 → 1.25x → 配乐四档 → 交付/验收。

设计依据：v2 终稿 §8.2「成片 finish」、§11.2 端点；评审 05 §4。
务实实现，但以下规则写死并可在 ``validate_delivery`` 中复验：

* 段表：每段必须有 ``selected_clip_id`` 且视频文件存在，按 ep/seg 排序拼接；
* 字幕：逐字取自提示词 ``<d>…</d>``（``[中文]``/``[Chinese]`` 与类别前缀剥离），
  或回退 ``segment.meta.dialogue``；单条 ≤26 字、按标点切；SRT UTF-8/LF、
  每条 ``\\n`` 结尾、块间空行；时间轴段内分配、不重叠、不超总时长；
* 硬字幕：libass ``subtitles`` 滤镜 + ``force_style``（微软雅黑/SimHei，``fontsdir``）；
  libass 不可用或烧录失败 → 不假成功：回退无字幕成片并标明 ``burned:false`` + 原因；
* 视频规范化：首段尺寸（限制最大短边 720 / 长边 1280，保持比例 scale+pad）、24fps、
  H.264 yuv420p；音频 AAC 32000Hz 立体声（无音轨补 32k 静音）；concat 用 filter 重编码，
  禁止 ``-c:a copy``；
* 1.25×：``setpts=PTS/1.25`` + ``atempo=1.25``，显式输出，不覆盖 1x；
* 配乐可选：``music`` 指向存在音频 → 1x_music（``-c:v copy`` 保持视频流 MD5==1x）+
  1.25x_music；无配乐仅两档并记 ``music_missing:true``；
* 交付：``delivery.json``、DB ``deliveries``/``artifacts``/``events(finish.completed)``、
  旧版本保留（新时间戳子目录）；``deliver`` 写 ``deliver-manifest.json`` 并标记 delivered；
* 只读验收：文件/四档或两档/时长/1.25× 比例/32k/24fps/解码 0 行/SRT 条数+空行+逐字+
  时间轴/字幕烧录/视频流 MD5。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from app.config import Settings
from app.core import store
from app.core.ids import TZ, new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import ManjuError, NotFoundError, ValidationError

# ---------------------------------------------------------------- constants
DEFAULT_TEMPLATE = "FT-STD-HARDSUB"
RAW_TEMPLATE = "FT-RAW"
CARD_TEMPLATE = "FT-CARDS-HARDSUB"
RULES_VERSION = "2.22"

FPS = 24
AUDIO_SR = 32000
AUDIO_CH = 2
AUDIO_BITRATE = "128k"
VIDEO_PRESET = "veryfast"
VIDEO_CRF = "23"
SPEED = 1.25
MAX_SHORT_SIDE = 720
MAX_LONG_SIDE = 1280
MAX_CUE_CHARS = 26
CUE_MARGIN_SEC = 0.05
DURATION_RATIO_TOL = 0.30  # 1.25x ≈ 1x/1.25 容差（秒）
# Long-form stitching: render in chunks once an episode has more segments than
# this.  A single ffmpeg filter graph with 120+ inputs exceeds the Windows
# command-line limit and needs one huge decode; chunked render keeps each
# ffmpeg call short and concatenates the encoded chunks losslessly.
FINISH_CHUNK_SEGMENTS = 40
FINISH_RENDER_TIMEOUT = 3600.0

TIER_FILES: dict[str, str] = {
    "1x": "成片_1x.mp4",
    "1.25x": "成片_1.25x.mp4",
    "1x_music": "成片_1x_配乐.mp4",
    "1.25x_music": "成片_1.25x_配乐.mp4",
}
MUSIC_TIERS = ("1x_music", "1.25x_music")
BASE_TIERS = ("1x", "1.25x")

DEFAULT_FONT_CANDIDATES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Microsoft YaHei", ("msyh.ttc", "msyh.ttf", "msyhbd.ttc")),
    ("SimHei", ("simhei.ttf",)),
)

_FINISH_LOCK = threading.Lock()
_PROCESS_LOCK = threading.Lock()
_FILTER_CACHE: dict[str, set[str]] = {}

# ---------------------------------------------------------------- regexes
_D_TAG_RE = re.compile(r"<d>\s*(.*?)</d>", re.S | re.I)
_LANG_TAG_RE = re.compile(
    r"^(?:\[(?:中文|chinese|中文字幕|中文对白|中文台词|中文配音|zh|cn)\]|【(?:中文|chinese)】)\s*",
    re.I,
)
_CATEGORY_TAG_RE = re.compile(
    r"^(?:\[(?:对白|旁白|独白|内心|内心独白|画外音|台词|对话|配音|解说|os|vo|v\.o\.|dialogue|narration|speech)\]"
    r"|【(?:对白|旁白|独白|内心|画外音|台词|对话|配音|解说)】)\s*",
    re.I,
)
_TIMING_RE = re.compile(
    r"^(\d{2}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2}):(\d{2}):(\d{2}),(\d{3})$"
)
_SENT_ATOM_RE = re.compile(r"[^。！？!?；;…，,、：:]+[。！？!?；;…，,、：:]*|[。！？!?；;…，,、：:]+")


# ================================================================ small utils
def _json_load(value: Any, default: Any = None) -> Any:
    if value is None or value == "":
        return default
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except Exception:  # noqa: BLE001
        return default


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


def _write_text(path: Path, text: str) -> None:
    """Write UTF-8 (no BOM) with LF newlines regardless of platform."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(str(text).encode("utf-8"))


def _write_json(path: Path, data: Any) -> None:
    _write_text(path, json.dumps(data, ensure_ascii=False, indent=1) + "\n")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _tail(text: str, n: int = 280) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s[-n:] if len(s) > n else s


def _project_root(st: Settings, pid: str) -> Path:
    return Path(st.projects_dir) / pid


def _rel_to_project(st: Settings, pid: str, path: Path) -> str:
    root = _project_root(st, pid).resolve()
    target = Path(path).resolve()
    try:
        return target.relative_to(root).as_posix()
    except ValueError:
        return target.as_posix()


def _media_url(pid: str, rel_path: str) -> str:
    return f"/api/media/{pid}/{rel_path}"


def _parse_ep(body: dict) -> int:
    raw = (body or {}).get("ep", 1)
    if raw is None or raw == "":
        raw = 1
    if isinstance(raw, bool):
        raise ValidationError(f"ep 必须是正整数：{raw!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    try:
        ep = int(raw)
    except (TypeError, ValueError):
        raise ValidationError(f"ep 必须是正整数：{raw!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    if ep < 1:
        raise ValidationError(f"ep 必须是正整数：{raw!r}",
                              errors=[{"code": "E_VALIDATION", "message": "ep 必须是正整数"}],
                              fix="传 ep=1,2,...")
    return ep


def _parse_ep_optional(body: dict) -> int | None:
    if "ep" not in (body or {}) or (body or {}).get("ep") is None or (body or {}).get("ep") == "":
        return None
    return _parse_ep(body)


# ================================================================ subprocess
def _exec(cmd: list[str], *, cwd: Path | None = None, timeout: float = 300.0) -> tuple[int, str, str]:
    """Run a command without a shell; never raises for non-zero exit."""
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd) if cwd is not None else None,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        return proc.returncode, proc.stdout or "", proc.stderr or ""
    except FileNotFoundError:
        return 127, "", f"可执行文件不存在: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, "", f"命令超时（>{int(timeout)}s）: {Path(cmd[0]).name}"
    except OSError as exc:  # noqa: BLE001
        return 126, "", f"无法执行 {cmd[0]}: {exc}"


def ffmpeg_filters(ffmpeg: str) -> set[str]:
    """Return the set of filter names supported by ``ffmpeg`` (cached)."""
    key = str(ffmpeg)
    with _PROCESS_LOCK:
        cached = _FILTER_CACHE.get(key)
    if cached is not None:
        return cached
    rc, out, err = _exec([ffmpeg, "-hide_banner", "-filters"], timeout=30.0)
    names: set[str] = set()
    if rc == 0:
        for line in (out + "\n" + err).splitlines():
            m = re.match(r"^\s*[.TSC|]{2,4}\s+(\S+)\s+", line)
            if m:
                names.add(m.group(1))
    with _PROCESS_LOCK:
        _FILTER_CACHE[key] = names
    return names


def ffmpeg_has_filter(ffmpeg: str, name: str) -> bool:
    return name in ffmpeg_filters(ffmpeg)


def _parse_fps(raw: Any) -> float:
    if not raw:
        return 0.0
    s = str(raw)
    if "/" in s:
        try:
            num, den = s.split("/", 1)
            den_f = float(den)
            return round(float(num) / den_f, 3) if den_f else 0.0
        except (TypeError, ValueError, ZeroDivisionError):
            return 0.0
    try:
        return round(float(s), 3)
    except (TypeError, ValueError):
        return 0.0


def _display_size(stream: dict | None) -> tuple[int, int]:
    if not stream:
        return 0, 0
    try:
        w = int(stream.get("width") or 0)
        h = int(stream.get("height") or 0)
    except (TypeError, ValueError):
        return 0, 0
    rotation = 0.0
    tags = stream.get("tags") or {}
    if isinstance(tags, dict) and tags.get("rotate") is not None:
        try:
            rotation = float(tags["rotate"])
        except (TypeError, ValueError):
            rotation = 0.0
    for sd in stream.get("side_data_list") or []:
        if isinstance(sd, dict) and sd.get("rotation") is not None:
            try:
                rotation = float(sd["rotation"])
            except (TypeError, ValueError):
                pass
    if abs(rotation) % 180 == 90:
        w, h = h, w
    return w, h


def probe_media(ffprobe: str, path: str | Path, *, timeout: float = 60.0) -> dict:
    """Probe a media file with ffprobe and normalise the fields we care about."""
    p = Path(path)
    if not p.is_file():
        raise ManjuError("E_FINISH_FAILED", f"媒体文件不存在：{p}", fix="检查素材路径", http_status=422)
    rc, out, err = _exec(
        [ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(p)],
        timeout=timeout,
    )
    if rc != 0:
        raise ManjuError("E_FINISH_FAILED", f"ffprobe 探测失败：{p.name}（{_tail(err, 160) or 'rc=%s' % rc}）",
                         fix="确认文件是完整可解码的视频/音频", http_status=422,
                         details={"path": str(p), "stderr_tail": _tail(err, 500)})
    try:
        data = json.loads(out or "{}")
    except Exception as exc:  # noqa: BLE001
        raise ManjuError("E_FINISH_FAILED", f"ffprobe 输出无法解析：{p.name}: {exc}", http_status=422)
    streams = data.get("streams") or []
    fmt = data.get("format") or {}
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    width, height = _display_size(v)
    dur = 0.0
    for cand in (fmt.get("duration"), (v or {}).get("duration"), (a or {}).get("duration")):
        try:
            d = float(cand)
        except (TypeError, ValueError):
            d = 0.0
        if d > dur:
            dur = d
    fps = _parse_fps((v or {}).get("avg_frame_rate")) or _parse_fps((v or {}).get("r_frame_rate"))
    sr = (a or {}).get("sample_rate")
    ch = (a or {}).get("channels")

    def _stream_dur(s: dict | None) -> float:
        try:
            return round(float((s or {}).get("duration") or 0.0), 3)
        except (TypeError, ValueError):
            return 0.0

    return {
        "path": str(p),
        "format": fmt.get("format_name"),
        "duration_sec": round(dur, 3),
        "video_duration_sec": _stream_dur(v),
        "audio_duration_sec": _stream_dur(a),
        "has_video": v is not None,
        "has_audio": a is not None,
        "width": width,
        "height": height,
        "fps": fps,
        "nb_frames": (v or {}).get("nb_frames"),
        "video_codec": (v or {}).get("codec_name") if v else None,
        "pix_fmt": (v or {}).get("pix_fmt") if v else None,
        "audio_codec": (a or {}).get("codec_name") if a else None,
        "audio_sample_rate": int(sr) if sr not in (None, "") else None,
        "audio_channels": int(ch) if ch not in (None, "") else None,
    }


def _probe_public(pr: dict) -> dict:
    return {k: v for k, v in (pr or {}).items() if k != "path"}


# ================================================================ media helpers
def fit_canvas(width: int, height: int) -> tuple[int, int]:
    """Target canvas: keep first segment's aspect, bounded to short≤720 / long≤1280, even dims."""
    w = max(2, int(width or 0))
    h = max(2, int(height or 0))
    short, long_ = min(w, h), max(w, h)
    scale = 1.0
    if short > MAX_SHORT_SIDE:
        scale = min(scale, MAX_SHORT_SIDE / float(short))
    if long_ > MAX_LONG_SIDE:
        scale = min(scale, MAX_LONG_SIDE / float(long_))
    out_w = max(2, int(round(w * scale / 2.0)) * 2)
    out_h = max(2, int(round(h * scale / 2.0)) * 2)
    return out_w, out_h


def resolve_media_path(st: Settings, project_root: Path, raw: Any) -> Path | None:
    """Resolve a user/DB media path (absolute, or relative to project/projects/home/cwd)."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    p = Path(s)
    if p.is_absolute():
        cands = [p]
    else:
        cands = [Path(project_root) / p, Path(st.projects_dir) / p, Path(st.home) / p, Path.cwd() / p]
    for cand in cands:
        try:
            if cand.is_file():
                return cand.resolve()
        except OSError:
            continue
    return None


# ================================================================ dialogue / SRT
def clean_dialogue_text(raw: Any) -> str:
    """Strip language/category prefixes such as ``[中文]`` / ``[Chinese]`` / ``[旁白]``."""
    text = str(raw or "").strip()
    if not text:
        return ""
    prev = None
    while prev != text:
        prev = text
        text = _LANG_TAG_RE.sub("", text)
        text = _CATEGORY_TAG_RE.sub("", text)
        text = text.strip()
    return re.sub(r"\s+", " ", text).strip()


def extract_dialogues_from_prompt(prompt_text: Any) -> list[str]:
    """Extract dialogue lines verbatim from ``<d>…</d>`` blocks (tags/prefixes stripped)."""
    text = str(prompt_text or "")
    out: list[str] = []
    for block in _D_TAG_RE.findall(text):
        for line in str(block).splitlines():
            cleaned = clean_dialogue_text(line)
            if cleaned:
                out.append(cleaned)
    return out


def _normalize_meta_dialogue(dlg: Any) -> list[str]:
    items: list[Any]
    if isinstance(dlg, str):
        items = [dlg]
    elif isinstance(dlg, list):
        items = dlg
    else:
        items = []
    out: list[str] = []
    for item in items:
        if isinstance(item, dict):
            txt = item.get("text")
            if txt is None:
                txt = item.get("line")
            if txt is None:
                txt = item.get("content")
            if txt is None:
                txt = item.get("dialogue")
            cleaned = clean_dialogue_text(txt)
        else:
            cleaned = clean_dialogue_text(item)
        if cleaned:
            out.append(cleaned)
    return out


def segment_dialogue(conn, seg: dict) -> list[str]:
    """D dialogue for one segment: selected/latest prompt ``<d>`` first, then meta.dialogue."""
    prompt_text: str | None = None
    row = None
    sel = seg.get("selected_prompt_version")
    if sel not in (None, ""):
        try:
            row = conn.execute(
                "SELECT prompt_text FROM prompt_versions WHERE segment_id=? AND version=?",
                (seg["id"], int(sel)),
            ).fetchone()
        except (TypeError, ValueError):
            row = None
    if row is None:
        row = conn.execute(
            "SELECT prompt_text FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1",
            (seg["id"],),
        ).fetchone()
    if row is not None and row["prompt_text"]:
        prompt_text = str(row["prompt_text"])
        lines = extract_dialogues_from_prompt(prompt_text)
        if lines:
            return lines
    meta = seg.get("meta")
    if not isinstance(meta, dict):
        meta = _json_load(seg.get("meta_json", "{}"), {}) or {}
    return _normalize_meta_dialogue(meta.get("dialogue"))


def _hard_split(text: str, max_chars: int) -> list[str]:
    """Split a single over-long clause into ≤max_chars chunks (prefer punctuation breaks)."""
    out: list[str] = []
    rest = text
    while len(rest) > max_chars:
        window = rest[:max_chars]
        cut = -1
        for i in range(len(window) - 1, max(0, int(max_chars * 0.5)) - 1, -1):
            if window[i] in "。！？!?；;…，,、：:":
                cut = i + 1
                break
        if cut <= 0:
            cut = max_chars
        out.append(rest[:cut].strip())
        rest = rest[cut:].strip()
    if rest:
        out.append(rest)
    # Never leave a cue that is only punctuation: pull 1-2 chars from the previous cue.
    if len(out) >= 2 and out[-1] and all(ch in "。！？!?；;…，,、：: " for ch in out[-1]):
        prev = out[-2]
        while len(out[-1]) < 2 and len(prev) > 1:
            out[-1] = prev[-1] + out[-1]
            prev = prev[:-1]
        out[-2] = prev
    return [c.strip() for c in out if c.strip()]


def split_cues(text: Any, max_chars: int = MAX_CUE_CHARS) -> list[str]:
    """Split one dialogue line into cues of ≤max_chars, preferring punctuation boundaries.

    Joining the returned cues (whitespace-insensitively) reproduces ``text`` verbatim.
    """
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    if not s:
        return []
    if len(s) <= max_chars:
        return [s]
    atoms = [a.strip() for a in _SENT_ATOM_RE.findall(s) if a.strip()]
    if not atoms:
        atoms = [s]
    cues: list[str] = []
    buf = ""
    for atom in atoms:
        if len(atom) > max_chars:
            if buf:
                cues.append(buf)
                buf = ""
            cues.extend(_hard_split(atom, max_chars))
            continue
        if len(buf) + len(atom) <= max_chars:
            buf += atom
        else:
            if buf:
                cues.append(buf)
            buf = atom
    if buf:
        cues.append(buf)
    # Final safety: hard-cap any atom that slipped through; strip empties.
    out: list[str] = []
    for c in cues:
        c = c.strip()
        if not c:
            continue
        if len(c) > max_chars:
            out.extend(_hard_split(c, max_chars))
        else:
            out.append(c)
    return out


def build_cues(segments: list[dict], max_chars: int = MAX_CUE_CHARS) -> dict:
    """Allocate cues inside each segment's time span, proportional to char counts.

    ``segments`` items: ``{idx, code, start, end, dialogue: [str]}`` (seconds).
    Returns ``{cues, lines, last_dialogue_end_sec, count}``; timestamps in ms.
    """
    cues: list[dict] = []
    lines: list[str] = []
    last_dialogue_end = 0.0
    for seg in segments:
        dlg = [str(x) for x in (seg.get("dialogue") or []) if str(x).strip()]
        if not dlg:
            continue
        lines.extend(dlg)
        seg_start = float(seg.get("start") or 0.0)
        seg_end = float(seg.get("end") or 0.0)
        if seg_end <= seg_start:
            continue
        seg_cues: list[dict] = []
        for li, line in enumerate(dlg):
            for part in split_cues(line, max_chars):
                seg_cues.append({"text": part, "line": li})
        if not seg_cues:
            continue
        last_dialogue_end = max(last_dialogue_end, seg_end)
        margin = CUE_MARGIN_SEC if (seg_end - seg_start) > 0.3 else 0.0
        ms_start = int(round((seg_start + margin) * 1000))
        ms_end = int(round((seg_end - margin) * 1000))
        if ms_end - ms_start < 10:
            ms_start = int(round(seg_start * 1000))
            ms_end = int(round(seg_end * 1000))
        span = max(10, ms_end - ms_start)
        weights = [max(1, len(re.sub(r"\s+", "", c["text"]))) for c in seg_cues]
        total_w = sum(weights) or 1
        acc = 0
        prev_end = ms_start
        for c in seg_cues:
            s = ms_start + (span * acc) // total_w
            acc += max(1, len(re.sub(r"\s+", "", c["text"])))
            e = ms_start + (span * acc) // total_w
            if s < prev_end:
                s = prev_end
            if e <= s:
                e = min(ms_end, s + 50)
            if e <= s:
                s = max(ms_start, e - 50)
            if e <= s:
                s, e = ms_start, ms_end
            s = max(ms_start, min(s, ms_end - 1)) if ms_end > ms_start else ms_start
            e = max(s + 1, min(e, ms_end))
            prev_end = e
            cues.append({
                "index": len(cues) + 1,
                "start_ms": int(s),
                "end_ms": int(e),
                "start": round(s / 1000.0, 3),
                "end": round(e / 1000.0, 3),
                "text": c["text"],
                "seg": int(seg.get("idx") or 0),
                "line": int(c["line"]),
            })
    return {"cues": cues, "lines": lines, "last_dialogue_end_sec": round(last_dialogue_end, 3),
            "count": len(cues)}


def _fmt_ts(ms: int) -> str:
    ms = max(0, int(ms))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def format_srt(cues: list[dict]) -> str:
    """Render SRT: each block ends with ``\\n``, blocks joined by a blank line (``"\\n".join``)."""
    blocks: list[str] = []
    for i, c in enumerate(cues, 1):
        text = str(c.get("text") or "").replace("\r", " ").replace("\n", " ").strip()
        blocks.append(f"{i}\n{_fmt_ts(c.get('start_ms', 0))} --> {_fmt_ts(c.get('end_ms', 0))}\n{text}\n")
    return "\n".join(blocks)


def parse_srt(text: str) -> dict:
    """Strict-ish SRT parser that reports format problems (blank lines, arrows, overlap)."""
    errors: list[str] = []
    cues: list[dict] = []
    if not isinstance(text, str):
        text = ""
    if "\r" in text:
        errors.append("SRT 含 CR/CRLF 换行（应为 UTF-8 LF）")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
    stripped = text.strip()
    if not stripped:
        return {"cues": [], "errors": errors, "count": 0, "arrow_count": 0,
                "blank_line": False, "ends_with_newline": text.endswith("\n")}
    ends_nl = text.endswith("\n")
    if not ends_nl:
        errors.append("SRT 未以 \\n 结尾")
    arrow_count = text.count("-->")
    raw_blocks = re.split(r"\n[ \t]*\n", stripped)
    if len(raw_blocks) > 1 and "\n\n" not in text:
        errors.append("SRT 块间缺少空行")
    for bi, raw in enumerate(raw_blocks, 1):
        lines = raw.split("\n")
        if len(lines) < 3:
            errors.append(f"第 {bi} 块行数不足（{len(lines)} 行，需序号/时间轴/文本）")
            continue
        idx_line = lines[0].strip()
        timing = lines[1].strip()
        text_lines = lines[2:]
        if not idx_line.isdigit():
            errors.append(f"第 {bi} 块序号不是数字：{idx_line[:24]!r}")
        m = _TIMING_RE.match(timing)
        if not m:
            errors.append(f"第 {bi} 块时间轴格式错误：{timing[:44]!r}")
            continue
        g = [int(x) for x in m.groups()]
        start_ms = ((g[0] * 60 + g[1]) * 60 + g[2]) * 1000 + g[3]
        end_ms = ((g[4] * 60 + g[5]) * 60 + g[6]) * 1000 + g[7]
        for tl in text_lines:
            if _TIMING_RE.match(tl.strip()) or (tl.strip().isdigit() and text_lines.index(tl) > 0):
                errors.append(f"第 {bi} 块内出现疑似下一条字幕（缺少块间空行）")
                break
        body = "\n".join(text_lines).strip()
        if not body:
            errors.append(f"第 {bi} 块字幕文本为空")
        if end_ms <= start_ms:
            errors.append(f"第 {bi} 块结束时间 <= 开始时间")
        cues.append({
            "index": int(idx_line) if idx_line.isdigit() else bi,
            "start_ms": start_ms, "end_ms": end_ms,
            "start": round(start_ms / 1000.0, 3), "end": round(end_ms / 1000.0, 3),
            "text": body,
        })
    prev_end = -1
    for c in cues:
        if c["start_ms"] < prev_end:
            errors.append(f"字幕条 {c['index']} 与上一条时间重叠（{c['start']:.3f}s < {prev_end / 1000.0:.3f}s）")
        prev_end = max(prev_end, c["end_ms"])
    return {
        "cues": cues, "errors": errors, "count": len(cues), "arrow_count": arrow_count,
        "blank_line": ("\n\n" in text) if len(raw_blocks) > 1 else True,
        "ends_with_newline": ends_nl,
    }


def check_verbatim(srt_text: str, lines: list[str]) -> tuple[bool, dict]:
    """Verify SRT text reconstructs the dialogue lines verbatim (whitespace-insensitive)."""
    parsed = parse_srt(srt_text)
    srt_concat = re.sub(r"\s+", "", "".join(c["text"] for c in parsed["cues"]))
    src_concat = re.sub(r"\s+", "", "".join(str(x) for x in lines))
    ok = bool(src_concat) and srt_concat == src_concat and not parsed["errors"] and parsed["arrow_count"] == parsed["count"]
    return ok, parsed


# ================================================================ subtitles burn
def _pick_font() -> tuple[str, str | None, bool]:
    """Pick an available Chinese font + fonts dir (Windows fonts).

    Returns ``(font_name, fonts_dir_or_None, font_file_found)``; when no font
    file is found the caller still asks libass for the named font (it may fall
    back to a system font) and records a warning so nothing is faked.
    """
    windir = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or r"C:\Windows"
    fonts_dir = Path(windir) / "Fonts"
    for name, files in DEFAULT_FONT_CANDIDATES:
        for fn in files:
            try:
                if (fonts_dir / fn).is_file():
                    return name, str(fonts_dir), True
            except OSError:
                continue
    return "Microsoft YaHei", (str(fonts_dir) if fonts_dir.is_dir() else None), False


def _escape_filter_path(path: str) -> str:
    return str(path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")


def subtitle_force_style(font: str, width: int, height: int) -> str:
    """ASS force_style for SRT burning: 微软雅黑/SimHei; portrait 720x1280 → FontSize 10."""
    font_size = 10 if height >= width else 14
    return (
        f"FontName={font},FontSize={font_size},PrimaryColour=&H00FFFFFF,"
        f"OutlineColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0,Alignment=2,"
        f"MarginV=20,MarginL=10,MarginR=10"
    )


def subtitle_filter(srt_name: str, *, font: str, fonts_dir: str | None,
                    width: int, height: int) -> str:
    """Build the ``subtitles=`` filter (srt relative to ffmpeg cwd; fontsdir escaped)."""
    style = subtitle_force_style(font, width, height)
    parts = [f"filename={srt_name}", f"force_style='{style}'"]
    if fonts_dir:
        parts.append(f"fontsdir='{_escape_filter_path(fonts_dir)}'")
    return "subtitles=" + ":".join(parts)


# ================================================================ ffmpeg graphs
def build_filter_complex(sources: list[dict], canvas: tuple[int, int], *,
                         sub_filter: str | None = None) -> tuple[str, str]:
    """Per-segment normalisation (scale+pad/24fps/yuv420p, 32k stereo audio) + concat."""
    w, h = int(canvas[0]), int(canvas[1])
    chains: list[str] = []
    labels: list[str] = []
    for i, src in enumerate(sources):
        dur = f"{float(src['duration_sec']):.3f}"
        chains.append(
            f"[{i}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps={FPS},format=yuv420p,"
            f"trim=duration={dur},setpts=PTS-STARTPTS[v{i}]"
        )
        if src.get("has_audio"):
            chains.append(
                f"[{i}:a]aresample={AUDIO_SR},"
                f"aformat=sample_fmts=fltp:sample_rates={AUDIO_SR}:channel_layouts=stereo,"
                f"apad,atrim=duration={dur},asetpts=PTS-STARTPTS[a{i}]"
            )
        else:
            chains.append(
                f"anullsrc=r={AUDIO_SR}:cl=stereo,atrim=duration={dur},asetpts=PTS-STARTPTS[a{i}]"
            )
        labels.append(f"[v{i}][a{i}]")
    n = len(sources)
    chains.append(f"{''.join(labels)}concat=n={n}:v=1:a=1[vcat][acat]")
    if sub_filter:
        chains.append(f"[vcat]{sub_filter}[vout]")
        vlabel = "[vout]"
    else:
        vlabel = "[vcat]"
    return ";".join(chains), vlabel


def _render_1x(st: Settings, sources: list[dict], canvas: tuple[int, int], run_dir: Path,
               out_path: Path, sub_filter: str | None, *, filter_name: str = "filter_1x.txt",
               timeout: float = FINISH_RENDER_TIMEOUT) -> tuple[int, str, str]:
    fc, vlabel = build_filter_complex(sources, canvas, sub_filter=sub_filter)
    # Write the graph to a file: 120+ inputs would otherwise overflow the
    # Windows 32k command-line limit (and make debugging impossible).
    script = run_dir / filter_name
    script.write_text(fc, encoding="utf-8", newline="\n")
    cmd = [st.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    for src in sources:
        cmd += ["-i", str(src["path"])]
    cmd += [
        "-filter_complex_script", filter_name,
        "-map", vlabel, "-map", "[acat]",
        "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
        "-movflags", "+faststart",
        str(out_path),
    ]
    return _exec(cmd, cwd=run_dir, timeout=timeout)


def _render_1x_chunked(st: Settings, sources: list[dict], canvas: tuple[int, int], run_dir: Path,
                       out_path: Path, cues: list[dict], *, burn: bool, font: str,
                       fonts_dir: str | None, chunk_size: int = FINISH_CHUNK_SEGMENTS,
                       timeout: float = FINISH_RENDER_TIMEOUT) -> tuple[int, str, str]:
    """Long-form 1x: render ``chunk_size`` segments per ffmpeg call, then concat.

    Subtitles are burned per chunk with time-shifted cues so the final concat
    can be a lossless stream copy (no third full re-encode).
    """
    size = max(1, int(chunk_size or FINISH_CHUNK_SEGMENTS))
    canvas_w, canvas_h = int(canvas[0]), int(canvas[1])
    chunks: list[Path] = []
    for ci, start in enumerate(range(0, len(sources), size), 1):
        part = sources[start:start + size]
        chunk_start = float(part[0].get("start_sec") or 0.0)
        last_end = part[-1].get("end_sec")
        if last_end is not None:
            chunk_end = float(last_end)
        else:
            chunk_end = chunk_start + sum(float(s.get("duration_sec") or 0.0) for s in part)
        sub_filter = None
        if burn and cues:
            lo, hi = int(round(chunk_start * 1000)), int(round(chunk_end * 1000))
            part_cues: list[dict] = []
            for c in cues:
                c_start = int(c.get("start_ms") or 0)
                c_end = int(c.get("end_ms") or 0)
                if c_end <= lo or c_start >= hi:
                    continue
                cc = dict(c)
                cc["start_ms"] = max(0, c_start - lo)
                cc["end_ms"] = max(cc["start_ms"] + 1, c_end - lo)
                part_cues.append(cc)
            if part_cues:
                srt_name = f"subtitles_chunk_{ci:03d}.srt"
                (run_dir / srt_name).write_text(format_srt(part_cues), encoding="utf-8", newline="\n")
                sub_filter = subtitle_filter(srt_name, font=font, fonts_dir=fonts_dir,
                                             width=canvas_w, height=canvas_h)
        chunk_path = run_dir / f"_chunk_{ci:03d}.mp4"
        rc, out, err = _render_1x(st, part, canvas, run_dir, chunk_path, sub_filter,
                                   filter_name=f"_filter_chunk_{ci:03d}.txt", timeout=timeout)
        if rc != 0:
            return rc, out, err
        chunks.append(chunk_path)

    if len(chunks) == 1:
        shutil.copy2(chunks[0], out_path)
        return 0, "", ""
    concat_list = run_dir / "_concat_1x.txt"
    lines = []
    for p in chunks:
        name = p.name.replace("'", "'\\''")
        lines.append(f"file '{name}'")
    concat_list.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    base = [st.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", concat_list.name]
    rc, out, err = _exec(base + ["-c", "copy", "-movflags", "+faststart", str(out_path)],
                         cwd=run_dir, timeout=timeout)
    if rc != 0:
        # Some mp4 chunks cannot be stream-copied across boundaries; re-encode
        # the concat (subtitles are already burned, no double burn).
        rc, out, err = _exec(
            base + ["-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
                    "-pix_fmt", "yuv420p", "-r", str(FPS),
                    "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
                    "-movflags", "+faststart", str(out_path)],
            cwd=run_dir, timeout=timeout,
        )
    return rc, out, err


def _speed_cmd(ffmpeg: str, src: Path, dst: Path) -> list[str]:
    """1.25x: setpts=PTS/1.25 + atempo=1.25, re-encode to 32k."""
    fc = f"[0:v]setpts=PTS/{SPEED},fps={FPS}[v];[0:a]atempo={SPEED}[a]"
    return [
        ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", str(src),
        "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", VIDEO_CRF,
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
        "-movflags", "+faststart", str(dst),
    ]


def dialogue_blocks(cues: list[dict] | None, *, gap_sec: float = 2.5,
                    duration: float | None = None) -> list[dict]:
    """Merge dialogue cues into blocks (gap < ``gap_sec``) for music ducking.

    Mirrors the old ``music_mix.py`` rule: dialogue intervals come from the
    known subtitle timeline instead of an adaptive sidechain compressor.
    Returns ``[{start, end}]`` in seconds, clamped to ``duration``.
    """
    intervals: list[list[float]] = []
    for c in sorted(cues or [], key=lambda x: float((x or {}).get("start") or 0.0)):
        try:
            s = float(c.get("start") or 0.0)
            e = float(c.get("end") or 0.0)
        except (TypeError, ValueError):
            continue
        if e <= s:
            continue
        if duration is not None:
            e = min(e, float(duration))
        if e <= s:
            continue
        if intervals and s - intervals[-1][1] < float(gap_sec):
            intervals[-1][1] = max(intervals[-1][1], e)
        else:
            intervals.append([s, e])
    return [{"start": round(a, 3), "end": round(b, 3)} for a, b in intervals if b > a]


def _music_mix_cmd(ffmpeg: str, src_1x: Path, music: Path, dst: Path, duration: float,
                   *, dialogue_blocks: list[dict] | None = None,
                   duck_db: float = -6.0) -> list[str]:
    """Mix music under dialogue.

    * dialogue blocks (from the SRT timeline) → music bed is ``-6dB`` inside a
      block and ``0dB`` outside, so gaps/片头片尾 can actually be heard;
    * no dialogue blocks → the previous static ``-6dB`` bed is kept;
    * both tracks are resampled to 32kHz stereo before ``amix`` (the old
      pipeline's 32k vs 48k silent-drop pitfall);
    * ``alimiter`` with ``level=false`` only guards peaks, never raises the bed.
    Video is stream-copied so the 1x_music video stream MD5 stays equal to 1x.
    """
    blocks: list[tuple[float, float]] = []
    for b in dialogue_blocks or []:
        try:
            a, z = float(b.get("start") or 0.0), float(b.get("end") or 0.0)
        except (TypeError, ValueError):
            continue
        if z > a:
            blocks.append((a, z))

    resample = (f"aresample={AUDIO_SR},aformat=sample_fmts=fltp:"
                f"sample_rates={AUDIO_SR}:channel_layouts=stereo")
    if blocks:
        cond = "+".join(f"between(t,{a:.3f},{z:.3f})" for a, z in blocks)
        gain = 10 ** (float(duck_db) / 20.0)
        bed = (f"[1:a]{resample},"
               f"volume=volume='if(gt({cond},0),{gain:.6f},1.0)':eval=frame[bed]")
    else:
        bed = f"[1:a]{resample},volume={float(duck_db):g}dB[bed]"
    fc = (
        f"[0:a]{resample}[dlg];"
        f"{bed};"
        "[dlg][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
        "alimiter=limit=0.841:level=false[aout]"
    )
    return [
        ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-i", str(src_1x), "-stream_loop", "-1", "-i", str(music),
        "-filter_complex", fc, "-map", "0:v:0", "-map", "[aout]",
        "-c:v", "copy", "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_SR), "-ac", str(AUDIO_CH),
        "-movflags", "+faststart", "-t", f"{max(0.05, float(duration)):.3f}", str(dst),
    ]


def _video_stream_md5(ffmpeg: str, path: Path) -> str | None:
    rc, out, err = _exec(
        [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-i", str(path),
         "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"],
        timeout=120.0,
    )
    if rc != 0:
        return None
    m = re.search(r"MD5=([0-9a-fA-F]{32})", out or "")
    return m.group(1).lower() if m else None


def _decode_check(ffmpeg: str, path: Path) -> tuple[bool, str]:
    rc, out, err = _exec(
        [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-i", str(path), "-f", "null", "-"],
        timeout=180.0,
    )
    lines = [ln for ln in (err or "").splitlines() if ln.strip()]
    return (rc == 0 and not lines), (err or "").strip()[:300]


# ================================================================ DB / delivery read
def _delivery_from_report(report: dict, *, delivered: bool | None = None,
                          delivered_at: str | None = None,
                          manifest_path: str | None = None) -> dict:
    r = report if isinstance(report, dict) else {}
    did = r.get("delivery_id")
    dl = bool(r.get("delivered")) if delivered is None else bool(delivered)
    dat = delivered_at if delivered_at is not None else r.get("delivered_at")
    mp = manifest_path if manifest_path is not None else r.get("manifest_path")
    status = r.get("status") or ("delivered" if dl else "succeeded")
    return {
        "id": did,
        "delivery_id": did,
        "project_id": r.get("project_id"),
        "episode_id": r.get("episode_id"),
        "ep": r.get("ep"),
        "title": r.get("title"),
        "status": status,
        "template": r.get("template"),
        "created_at": r.get("created_at"),
        "delivered": dl,
        "delivered_at": dat,
        "duration_sec": r.get("duration_sec"),
        "files": r.get("files") or [],
        "subtitles": r.get("subtitles") or {},
        "cards": r.get("cards") or {},
        "report": r,
        "manifest_path": mp,
    }


def _load_deliveries(st: Settings, pid: str) -> list[dict]:
    """All deliveries for a project (DB first, then filesystem ``delivery.json`` fallback)."""
    out: dict[str, dict] = {}
    conn = connect(st.db_path)
    try:
        rows = conn.execute(
            "SELECT * FROM deliveries WHERE project_id=? ORDER BY created_at DESC, id DESC", (pid,)
        ).fetchall()
    except Exception:  # noqa: BLE001
        rows = []
    finally:
        conn.close()
    for r in rows:
        rep = _json_load(r["checklist_json"], {}) or {}
        if not rep:
            rep = {
                "delivery_id": r["id"], "project_id": r["project_id"],
                "episode_id": r["episode_id"], "created_at": r["created_at"],
                "files": _json_load(r["files_json"], []) or [],
            }
        rep.setdefault("delivery_id", r["id"])
        rep.setdefault("project_id", pid)
        rep.setdefault("created_at", r["created_at"])
        d = _delivery_from_report(rep)
        if d["delivery_id"]:
            out[str(d["delivery_id"])] = d
    fdir = _project_root(st, pid) / "05_finish"
    if fdir.is_dir():
        for dj in fdir.glob("ep*/**/delivery.json"):
            try:
                rep = json.loads(dj.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(rep, dict):
                continue
            did = str(rep.get("delivery_id") or "").strip()
            if not did or did in out:
                continue
            rep.setdefault("project_id", pid)
            d = _delivery_from_report(rep)
            out[did] = d
    return sorted(out.values(),
                  key=lambda d: (str(d.get("created_at") or ""), str(d.get("delivery_id") or "")),
                  reverse=True)


def _existing_for_ep(st: Settings, conn, pid: str, ep: int, episode_id: str | None) -> dict:
    """Existing deliveries / files for one episode (DB + ``05_finish/epXX`` scan)."""
    ids: list[str] = []
    files: list[str] = []
    dirs: list[str] = []
    rows = conn.execute(
        "SELECT id, episode_id, checklist_json, files_json, created_at FROM deliveries WHERE project_id=?",
        (pid,),
    ).fetchall()
    for r in rows:
        rep = _json_load(r["checklist_json"], {}) or {}
        is_ep = False
        try:
            if rep.get("ep") is not None and int(rep.get("ep")) == int(ep):
                is_ep = True
        except (TypeError, ValueError):
            pass
        if episode_id and r["episode_id"] == episode_id:
            is_ep = True
        if not is_ep:
            continue
        if r["id"] not in ids:
            ids.append(r["id"])
        rep_files = rep.get("files") or _json_load(r["files_json"], []) or []
        for f in rep_files:
            rp = f.get("rel_path") or f.get("path")
            if rp and str(rp) not in files:
                files.append(str(rp))
    ep_dir = _project_root(st, pid) / "05_finish" / f"ep{int(ep):02d}"
    if ep_dir.is_dir():
        for dj in ep_dir.glob("**/delivery.json"):
            try:
                rep = json.loads(dj.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                rep = {}
            did = rep.get("delivery_id") if isinstance(rep, dict) else None
            if did and str(did) not in ids:
                ids.append(str(did))
            drel = _rel_to_project(st, pid, dj.parent)
            if drel not in dirs:
                dirs.append(drel)
            for f in (rep.get("files") if isinstance(rep, dict) else None) or []:
                rp = f.get("rel_path") or f.get("path")
                if rp and str(rp) not in files:
                    files.append(str(rp))
        for mp4 in ep_dir.glob("*.mp4"):
            rp = _rel_to_project(st, pid, mp4)
            if rp not in files:
                files.append(rp)
    return {"ep": int(ep), "delivery_ids": ids, "files": files, "dirs": sorted(set(dirs))}


def _insert_artifact(conn, pid: str, *, kind: str, role: str, path: str | Path,
                     sha: str | None = None, size: int | None = None,
                     mime: str | None = None, meta: dict | None = None) -> str:
    aid = new_id("art")
    conn.execute(
        "INSERT INTO artifacts(id, project_id, job_id, run_id, kind, role, path, sha256, size_bytes, mime, meta_json, created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (aid, pid, None, None, kind, role, str(path), sha, size, mime,
         store._dump(meta or {}), now_iso()),
    )
    return aid


def _upsert_artifact(conn, pid: str, *, kind: str, role: str, path: str | Path,
                     sha: str | None = None, size: int | None = None,
                     mime: str | None = None, meta: dict | None = None) -> str:
    row = conn.execute(
        "SELECT id FROM artifacts WHERE project_id=? AND kind=? AND role=? AND path=?",
        (pid, kind, role, str(path)),
    ).fetchone()
    if row:
        conn.execute(
            "UPDATE artifacts SET sha256=?, size_bytes=?, mime=?, meta_json=?, created_at=? WHERE id=?",
            (sha, size, mime, store._dump(meta or {}), now_iso(), row["id"]),
        )
        return row["id"]
    return _insert_artifact(conn, pid, kind=kind, role=role, path=path, sha=sha, size=size,
                            mime=mime, meta=meta)


# ================================================================ planning helpers
def _resolve_source_clip(st: Settings, conn, pid: str, seg: dict) -> dict:
    base = {
        "seg_obj": seg,
        "seg": int(seg["idx"]),
        "code": seg["code"],
        "segment_id": seg["id"],
        "title": seg.get("title") or "",
        "dialogue": [],
    }
    cid = seg.get("selected_clip_id")
    if not cid:
        return {**base, "error": "未选 clip"}
    row = conn.execute("SELECT * FROM clips WHERE id=?", (cid,)).fetchone()
    if not row or row["project_id"] != pid:
        return {**base, "clip_id": cid, "error": "clip 不存在"}
    raw_path = row["video_path"]
    path = resolve_media_path(st, _project_root(st, pid), raw_path)
    if path is None:
        return {**base, "clip_id": cid, "raw_video_path": raw_path, "error": "视频文件不存在"}
    return {**base, "clip_id": cid, "clip": dict(row), "raw_video_path": raw_path, "path": path}


def _tier_label(tier: str, *, burned: bool) -> str:
    base = {
        "1x": "1x", "1.25x": "1.25x",
        "1x_music": "1x 配乐", "1.25x_music": "1.25x 配乐",
    }.get(tier, tier)
    if tier in BASE_TIERS:
        return f"{base} 硬字幕" if burned else f"{base} 成片"
    return f"{base}·硬字幕" if burned else base


def _file_entry(st: Settings, pid: str, tier: str, path: Path, probe: dict, *, label: str) -> dict:
    rel = _rel_to_project(st, pid, path)
    size = path.stat().st_size
    return {
        "tier": tier,
        "label": label,
        "path": str(path),
        "rel_path": rel,
        "url": _media_url(pid, rel),
        "size_bytes": size,
        "size_mb": round(size / (1024 * 1024), 3),
        "sha256": _sha256_file(path),
        "duration_sec": round(float(probe.get("duration_sec") or 0.0), 3),
        "width": int(probe.get("width") or 0),
        "height": int(probe.get("height") or 0),
        "fps": round(float(probe.get("fps") or 0.0), 3),
        "video_codec": probe.get("video_codec"),
        "pix_fmt": probe.get("pix_fmt"),
        "audio_codec": probe.get("audio_codec"),
        "audio_sample_rate": probe.get("audio_sample_rate"),
        "audio_channels": probe.get("audio_channels"),
        "has_audio": bool(probe.get("has_audio")),
    }


def _make_run_dir(st: Settings, pid: str, ep: int) -> tuple[Path, str]:
    base = _project_root(st, pid) / "05_finish" / f"ep{int(ep):02d}"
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
    raise ManjuError("E_FINISH_FAILED", "无法创建成片输出目录（同秒冲突过多）", http_status=500)


def _existing_details(st: Settings, conn, pid: str, ep: int, episode_id: str | None) -> dict:
    ex = _existing_for_ep(st, conn, pid, ep, episode_id)
    return {
        "ep": int(ep),
        "existing_deliveries": ex["delivery_ids"],
        "existing_files": ex["files"],
        "existing_dirs": ex["dirs"],
        # aliases (same content) for callers that look for shorter keys
        "delivery_ids": ex["delivery_ids"],
        "files": ex["files"],
        "dirs": ex["dirs"],
    }


# ================================================================ run finish
def run_finish(st: Settings, pid: str, body: dict | None = None) -> dict:
    """Synchronously render the episode finish (1x/1.25x + optional music 4 tiers).

    Raises ``ManjuError`` subclasses for 404/422/409/500; never returns a fake success.
    """
    body = body if isinstance(body, dict) else {}
    ep = _parse_ep(body)
    template = str(body.get("template") or DEFAULT_TEMPLATE).strip() or DEFAULT_TEMPLATE
    confirm = _as_bool(body.get("confirm"), False)
    want_subtitles = _as_bool(body.get("subtitles", True), True)
    music_raw = body.get("music")
    music_raw = str(music_raw).strip() if isinstance(music_raw, str) and str(music_raw).strip() else None
    # Template semantics (the Finish page exposes these preset ids):
    # * FT-RAW is a bare reference: no subtitle burn and no music.
    # * FT-CARDS-HARDSUB overlays this episode's floating cards on the 1x
    #   output before 1.25x/music are derived from it.
    raw_template = template == RAW_TEMPLATE
    music_ignored: str | None = None
    if raw_template:
        want_subtitles = False
        if music_raw:
            music_ignored = music_raw
            music_raw = None
    started_at = now_iso()
    t0 = time.monotonic()

    with _FINISH_LOCK:
        conn = connect(st.db_path)
        try:
            project = store.get_project(conn, pid)  # 404 if unknown
            ep_row = conn.execute(
                "SELECT * FROM episodes WHERE project_id=? AND idx=?", (pid, ep)
            ).fetchone()
            if not ep_row:
                raise NotFoundError("集", f"{pid} ep{ep}")
            episode_id = ep_row["id"]

            # overwrite protection: existing delivery record or files on disk
            existing = _existing_for_ep(st, conn, pid, ep, episode_id)
            if existing["delivery_ids"] or existing["files"]:
                if not confirm:
                    raise ManjuError(
                        "E_CONFIRM_REQUIRED",
                        f"第 {ep} 集已存在成片/交付，覆盖需确认",
                        fix="确认覆盖旧成片后带 confirm:true 重新提交（旧版本文件会保留，新版本写入新的时间戳子目录）",
                        details=_existing_details(st, conn, pid, ep, episode_id),
                        http_status=409,
                    )

            segs = store.list_segments(conn, pid, ep)
            if not segs:
                raise ValidationError(
                    f"第 {ep} 集没有段，无法成片",
                    errors=[{"code": "E_VALIDATION", "message": "该集没有段", "ep": ep}],
                    fix="先导入剧本或添加段",
                )

            # resolve clips (all must be selected + present)
            sources: list[dict] = []
            missing: list[dict] = []
            for seg in segs:
                src = _resolve_source_clip(st, conn, pid, seg)
                if src.get("error"):
                    missing.append({
                        "seg": seg["code"], "seg_idx": int(seg["idx"]),
                        "segment_id": seg["id"], "reason": src["error"],
                    })
                else:
                    sources.append(src)
            if missing:
                label = ", ".join(f"{m['seg']}({m['reason']})" for m in missing)
                raise ValidationError(
                    f"第 {ep} 集缺失视频段: {label}",
                    errors=[{"code": "E_VALIDATION",
                             "message": f"缺失视频段 {m['seg']}: {m['reason']}",
                             "seg": m["seg"], "seg_idx": int(m["seg_idx"]),
                             "segment_id": m["segment_id"], "reason": m["reason"]} for m in missing],
                    fix="先生成视频",
                )

            # probe source clips
            for src in sources:
                pr = probe_media(st.ffprobe, src["path"])
                if not pr.get("has_video") or int(pr.get("width") or 0) <= 0 or int(pr.get("height") or 0) <= 0:
                    raise ValidationError(
                        f"第 {ep} 集视频段无效（无视频流）: {src['code']}",
                        errors=[{"code": "E_VALIDATION", "message": f"视频段 {src['code']} 无有效视频流"}],
                        fix="重新生成视频或检查视频文件",
                    )
                if float(pr.get("video_duration_sec") or pr.get("duration_sec") or 0.0) <= 0.01:
                    raise ValidationError(
                        f"第 {ep} 集视频段时长无效: {src['code']}",
                        errors=[{"code": "E_VALIDATION", "message": f"视频段 {src['code']} 时长 <= 0"}],
                        fix="重新生成视频或检查视频文件",
                    )
                src["probe"] = pr
                # Segment duration follows the video stream (audio is trimmed/padded to it in the filter).
                vid_dur = float(pr.get("video_duration_sec") or 0.0)
                src["duration_sec"] = round(vid_dur if vid_dur > 0.01 else float(pr["duration_sec"]), 3)
                src["width"] = int(pr["width"])
                src["height"] = int(pr["height"])
                src["has_audio"] = bool(pr.get("has_audio"))
                src["fps"] = float(pr.get("fps") or 0.0)

            # canvas from first segment; timeline / starts
            canvas = fit_canvas(sources[0]["width"], sources[0]["height"])
            cw, ch = canvas
            starts: list[dict] = []
            t_acc = 0.0
            for src in sources:
                dur = round(float(src["duration_sec"]), 3)
                starts.append({
                    "seg": int(src["seg"]), "code": src["code"],
                    "start_sec": round(t_acc, 3), "duration_sec": dur,
                    "end_sec": round(t_acc + dur, 3),
                })
                t_acc += dur
            planned_total = round(t_acc, 3)

            # dialogue + SRT timeline (from selected/latest prompt <d>, or meta.dialogue)
            for src, st_info in zip(sources, starts):
                src["dialogue"] = segment_dialogue(conn, src["seg_obj"])
                src["start_sec"] = st_info["start_sec"]
                src["end_sec"] = st_info["end_sec"]
            timeline_segs = [{
                "idx": s["seg"], "code": s["code"],
                "start": s["start_sec"], "end": s["end_sec"],
                "dialogue": s["dialogue"],
            } for s in sources]
            built = build_cues(timeline_segs)
            cues = built["cues"]
            all_lines = built["lines"]
            last_dlg_end = built["last_dialogue_end_sec"]
            srt_text = format_srt(cues)
            verbatim, srt_parsed = check_verbatim(srt_text, all_lines) if cues else (True, parse_srt(""))

            # music resolution
            project_root = _project_root(st, pid)
            music_path = resolve_media_path(st, project_root, music_raw) if music_raw else None

            # output dir / delivery id
            delivery_id = new_id("dlv")
            run_dir, run_name = _make_run_dir(st, pid, ep)
            rel_dir = _rel_to_project(st, pid, run_dir)
            warnings: list[str] = []
            if music_ignored:
                warnings.append(f"FT-RAW 为裸档，已忽略配乐：{music_ignored}")
            cards_info: dict[str, Any] = {
                "requested": template == CARD_TEMPLATE,
                "applied": False,
                "count": 0,
                "version": None,
                "warnings": [],
                "cards": [],
            }
            cleanup = True
            try:
                # ---- SRT
                srt_path = run_dir / "subtitles.srt"
                _write_text(srt_path, srt_text)
                srt_rel = _rel_to_project(st, pid, srt_path)

                # ---- subtitle burn decision
                burn_requested = bool(want_subtitles and cues)
                libass = ffmpeg_has_filter(st.ffmpeg, "subtitles") if burn_requested else False
                chosen_font, fonts_dir, font_found = _pick_font()
                sub_warning: str | None = None
                sub_problem = False
                if not want_subtitles:
                    sub_warning = "按请求不烧录字幕（subtitles=false）"
                elif not cues:
                    sub_warning = "无台词，未烧录字幕（cues=0）"
                elif not libass:
                    sub_warning = "ffmpeg 缺少 libass subtitles 滤镜，未能烧录硬字幕；本档为无字幕成片"
                    sub_problem = True
                elif not font_found:
                    warnings.append(
                        f"未找到中文字体文件（微软雅黑/SimHei，{fonts_dir or 'fonts dir'}），"
                        f"硬字幕使用 libass 回退字体（FontName={chosen_font}）"
                    )
                sub_filter: str | None = None
                if burn_requested and libass:
                    sub_filter = subtitle_filter("subtitles.srt", font=chosen_font,
                                                 fonts_dir=fonts_dir, width=cw, height=ch)

                # ---- 1x (concat + 32k re-encode + optional hard sub)
                out_1x = run_dir / TIER_FILES["1x"]
                burned = False
                font: str | None = None
                if len(sources) > int(FINISH_CHUNK_SEGMENTS):
                    # Long-form: chunked render + lossless chunk concat.
                    def _chunk_render(keep_sub: bool) -> tuple[int, str, str]:
                        return _render_1x_chunked(
                            st, sources, canvas, run_dir, out_1x, cues,
                            burn=bool(keep_sub and sub_filter is not None),
                            font=chosen_font, fonts_dir=fonts_dir,
                            chunk_size=FINISH_CHUNK_SEGMENTS,
                        )

                    rc, _, err = _chunk_render(True)
                    if rc != 0 and sub_filter is not None:
                        # hard-sub failed: fall back to unsubtitled 1x; never claim burned
                        sub_warning = f"硬字幕烧录失败，已回退为无字幕成片：{_tail(err, 200) or 'ffmpeg rc=%s' % rc}"
                        sub_problem = True
                        sub_filter = None
                        rc, _, err = _chunk_render(False)
                else:
                    rc, _, err = _render_1x(st, sources, canvas, run_dir, out_1x, sub_filter)
                    if rc != 0 and sub_filter is not None:
                        # hard-sub failed: fall back to unsubtitled 1x; never claim burned
                        sub_warning = f"硬字幕烧录失败，已回退为无字幕成片：{_tail(err, 200) or 'ffmpeg rc=%s' % rc}"
                        sub_problem = True
                        sub_filter = None
                        rc, _, err = _render_1x(st, sources, canvas, run_dir, out_1x, None)
                if rc != 0:
                    raise ManjuError(
                        "E_FINISH_FAILED", f"ffmpeg 合成 1x 成片失败：{_tail(err) or 'rc=%s' % rc}",
                        fix="检查源视频/ffmpeg 日志；确认素材可完整解码",
                        details={"stderr_tail": _tail(err, 800), "output_dir": rel_dir},
                        http_status=500,
                    )
                if sub_filter is not None:
                    burned = True
                    font = chosen_font
                if sub_problem and sub_warning:
                    warnings.append(sub_warning)

                # probe 1x (fail fast before 1.25x)
                pr_1x = probe_media(st.ffprobe, out_1x)
                d1 = float(pr_1x.get("duration_sec") or 0.0)
                if d1 <= 0:
                    raise ManjuError("E_FINISH_FAILED", "1x 成片时长为 0，合成失败", http_status=500)
                tol = round(0.25 + 0.02 * len(sources), 3)
                if abs(d1 - planned_total) > tol:
                    warnings.append(f"1x 实测时长 {d1:.3f}s 与段长之和 {planned_total:.3f}s 偏差超容差 ±{tol}s")

                # ---- floating cards (FT-CARDS-HARDSUB)
                # Cards are rendered onto the finished 1x before 1.25x/music are
                # derived, so every output tier carries the same overlays.  A
                # failed overlay is reported and leaves the subtitled 1x intact.
                if template == CARD_TEMPLATE:
                    try:
                        from app.core import cards_doc, creative_docs, edit_render
                        from app.core.creative_docs import scope_for_ep

                        card_res = creative_docs.read_doc(
                            st, pid, "cards", scope_for_ep(ep), cards_doc.default_doc(ep)
                        )
                        cards_info["version"] = int(card_res.get("version") or 0)
                        card_doc = card_res.get("doc") if isinstance(card_res.get("doc"), dict) else {}
                        card_tmp = run_dir / "_1x_with_cards.mp4"
                        card_result = edit_render.overlay_cards_on_video(
                            st, pid, out_1x, card_tmp, card_doc, canvas, d1, run_dir
                        )
                        cards_info["warnings"] = list(card_result.get("warnings") or [])
                        warnings.extend(cards_info["warnings"])
                        cards_info["cards"] = [
                            {
                                key: card.get(key)
                                for key in (
                                    "id", "kind", "title", "start", "end",
                                    "x", "y", "width", "height", "png_rel",
                                    "fade_in", "fade_out",
                                )
                            }
                            for card in (card_result.get("cards") or [])
                        ]
                        if card_result.get("applied") and card_tmp.is_file():
                            os.replace(card_tmp, out_1x)
                            cards_info["applied"] = True
                            cards_info["count"] = int(card_result.get("count") or 0)
                            pr_after_cards = probe_media(st.ffprobe, out_1x)
                            d_after_cards = float(pr_after_cards.get("duration_sec") or 0.0)
                            if d_after_cards > 0:
                                pr_1x = pr_after_cards
                                d1 = d_after_cards
                        else:
                            cards_info["count"] = 0
                            if card_tmp.exists():
                                try:
                                    card_tmp.unlink()
                                except OSError:
                                    pass
                    except Exception as exc:  # noqa: BLE001
                        warn = f"悬浮卡片模板处理失败，已保留无卡片成片：{_tail(str(exc), 300)}"
                        cards_info["warnings"].append(warn)
                        warnings.append(warn)

                # ---- 1.25x (explicit output, cannot touch 1x)
                out_125 = run_dir / TIER_FILES["1.25x"]
                rc, _, err = _exec(_speed_cmd(st.ffmpeg, out_1x, out_125), timeout=FINISH_RENDER_TIMEOUT)
                if rc != 0:
                    raise ManjuError(
                        "E_FINISH_FAILED", f"ffmpeg 生成 1.25x 成片失败：{_tail(err) or 'rc=%s' % rc}",
                        fix="检查 ffmpeg 日志后重试",
                        details={"stderr_tail": _tail(err, 800)}, http_status=500,
                    )

                # ---- music (optional 4 tiers)
                music_applied = False
                music_warn: str | None = None
                dlg_blocks = dialogue_blocks(cues, gap_sec=2.5, duration=d1) if cues else []
                if music_raw:
                    if music_path is None:
                        music_warn = f"配乐文件不存在，已降级为两档：{music_raw}"
                        warnings.append(music_warn)
                    else:
                        try:
                            out_1x_music = run_dir / TIER_FILES["1x_music"]
                            rc_m, _, err_m = _exec(
                                _music_mix_cmd(st.ffmpeg, out_1x, music_path, out_1x_music, d1,
                                               dialogue_blocks=dlg_blocks),
                                timeout=FINISH_RENDER_TIMEOUT,
                            )
                            if rc_m != 0:
                                raise RuntimeError(_tail(err_m, 240) or f"rc={rc_m}")
                            out_125_music = run_dir / TIER_FILES["1.25x_music"]
                            rc_m2, _, err_m2 = _exec(
                                _speed_cmd(st.ffmpeg, out_1x_music, out_125_music),
                                timeout=FINISH_RENDER_TIMEOUT,
                            )
                            if rc_m2 != 0:
                                raise RuntimeError(_tail(err_m2, 240) or f"rc={rc_m2}")
                            music_applied = True
                        except Exception as exc:  # noqa: BLE001
                            music_warn = f"配乐混音失败，已降级为两档：{_tail(str(exc), 200)}"
                            warnings.append(music_warn)
                            for fn in (TIER_FILES["1x_music"], TIER_FILES["1.25x_music"]):
                                p = run_dir / fn
                                if p.exists():
                                    try:
                                        p.unlink()
                                    except OSError:
                                        pass

                # ---- probe outputs, build file entries
                tier_files: list[tuple[str, str]] = [("1x", TIER_FILES["1x"]), ("1.25x", TIER_FILES["1.25x"])]
                if music_applied:
                    tier_files += [("1x_music", TIER_FILES["1x_music"]),
                                   ("1.25x_music", TIER_FILES["1.25x_music"])]
                files: list[dict] = []
                out_probes: dict[str, dict] = {}
                for tier, fname in tier_files:
                    p = run_dir / fname
                    if not p.is_file():
                        continue
                    pr = probe_media(st.ffprobe, p)
                    out_probes[tier] = _probe_public(pr)
                    files.append(_file_entry(st, pid, tier, p, pr, label=_tier_label(tier, burned=burned)))
                if "1x" not in out_probes or "1.25x" not in out_probes:
                    raise ManjuError("E_FINISH_FAILED", "成片产物不完整（缺少 1x 或 1.25x）",
                                     fix="重试；若持续失败查看 ffmpeg 日志", http_status=500)
                d1 = round(float(out_probes["1x"]["duration_sec"]), 3)

                # ---- report / subtitles / music
                subtitles = {
                    "requested": bool(want_subtitles),
                    "cues": len(cues),
                    "srt_path": str(srt_path),
                    "srt_rel_path": srt_rel,
                    "srt_url": _media_url(pid, srt_rel),
                    "burned": bool(burned),
                    "font": font,
                    "attempted_font": chosen_font if burn_requested else None,
                    "warning": sub_warning,
                    "verbatim": bool(verbatim),
                    "lines": all_lines,
                    "cue_map": [
                        {"seg": c["seg"], "start": c["start"], "end": c["end"], "text": c["text"]}
                        for c in cues
                    ],
                    "max_cue_chars": MAX_CUE_CHARS,
                    "last_dialogue_end_sec": last_dlg_end,
                    "srt_encoding": "utf-8",
                    "srt_blank_line": True,
                    "arrow_count": len(cues),
                    "parse_cues": int(srt_parsed.get("count") or 0),
                    "libass": bool(libass),
                    "font_found": bool(font_found) if burn_requested else None,
                    "font_size": (10 if ch >= cw else 14) if burned else None,
                    "style": {
                        "force_style": subtitle_force_style(chosen_font, cw, ch),
                        "fonts_dir": fonts_dir,
                    } if burned else None,
                }
                music_info = {
                    "requested": music_raw,
                    "path": str(music_path) if music_path else None,
                    "found": music_path is not None,
                    "applied": bool(music_applied),
                    "tiers": [t for t, _ in tier_files if t in MUSIC_TIERS] if music_applied else [],
                    "bed_gain_db": 0.0,
                    "duck_db": -6.0,
                    "duck_gap_merge_sec": 2.5,
                    "dialogue_blocks": dlg_blocks,
                    "alimiter": "limit=-1.5dB:level=false",
                    "alimiter_filter": "alimiter=limit=0.841:level=false",
                    "duck_mode": (
                        "none (music not applied)" if not music_applied else
                        "dialogue-block -6dB (merged gaps <2.5s); 0dB outside dialogue"
                        if dlg_blocks else
                        "static -6dB music bed under dialogue (no dialogue blocks; simplified)"
                    ),
                    "note": (
                        ("配乐在对白块内压 -6dB、块外 0dB（对白块由字幕时间轴合并，间隔 <2.5s；"
                         "未用 sidechain 自适应压缩）；alimiter limit=0.841（≈-1.5dB）level=false；"
                         "1x_配乐 -c:v copy 保持视频流 MD5 与 1x 一致")
                        if (music_applied and dlg_blocks) else
                        ("配乐以 -6dB 静态床混入对白（本集无对白块/或未启用对白块让路；未做 sidechain）；"
                         "alimiter limit=0.841（≈-1.5dB）level=false；"
                         "1x_配乐 -c:v copy 保持视频流 MD5 与 1x 一致")
                        if music_applied else (music_warn or "未启用配乐（music 为空）")
                    ),
                }
                source_info = {
                    "segments": [{
                        "ep": ep,
                        "seg": int(s["seg"]),
                        "code": s["code"],
                        "segment_id": s["segment_id"],
                        "title": s.get("title") or "",
                        "clip_id": s.get("clip_id"),
                        "video_path": str(s["path"]),
                        "clip_rel_path": _rel_to_project(st, pid, s["path"]),
                        "start_sec": s["start_sec"],
                        "end_sec": s["end_sec"],
                        "duration_sec": round(float(s["duration_sec"]), 3),
                        "width": int(s["width"]),
                        "height": int(s["height"]),
                        "has_audio": bool(s["has_audio"]),
                        "fps": round(float(s.get("fps") or 0.0), 3),
                        "dialogue": s["dialogue"],
                        "cues": sum(1 for c in cues if c["seg"] == int(s["seg"])),
                    } for s in sources],
                    "segment_count": len(sources),
                    "clip_count": len(sources),
                    "total_duration_sec": planned_total,
                    "starts": starts,
                }
                finished_at = now_iso()
                report = {
                    "schema": "manju.delivery/v1",
                    "delivery_id": delivery_id,
                    "project_id": pid,
                    "project_title": project.get("title"),
                    "episode_id": episode_id,
                    "ep": ep,
                    "title": f"{project.get('title') or pid} · 第{ep}集",
                    "template": template,
                    "status": "succeeded",
                    "rules_version": st.rules_version or RULES_VERSION,
                    "created_at": started_at,
                    "finished_at": finished_at,
                    "elapsed_sec": round(time.monotonic() - t0, 2),
                    "duration_sec": d1,
                    "planned_duration_sec": planned_total,
                    "canvas": {
                        "width": cw, "height": ch, "fps": FPS,
                        "video_codec": "h264", "pix_fmt": "yuv420p",
                        "audio_codec": "aac", "audio_sample_rate": AUDIO_SR,
                        "audio_channels": AUDIO_CH,
                    },
                    "tiers": [f["tier"] for f in files],
                    "files": files,
                    "source": source_info,
                    "subtitles": subtitles,
                    "cards": cards_info,
                    "music": music_info,
                    "music_missing": not music_applied,
                    "warnings": warnings,
                    "probes": out_probes,
                    "output_dir": rel_dir,
                    "delivery_json": "delivery.json",
                    "pipeline": [
                        "segment_probe", "srt_build",
                        "concat_reencode_32k",
                        "hardsub" if burned else "no_hardsub",
                        "cards" if cards_info["applied"] else "no_cards",
                        "playback_1_25x",
                        "music_4_tiers" if music_applied else "two_tiers",
                        "delivery_json", "db",
                    ],
                    "ai_disclosure": "AI 生成内容（AI-generated）",
                    "disclosure": {"ai_generated": True, "text": "本成片含 AI 生成内容"},
                }

                # ---- delivery.json + DB rows
                delivery_json_path = run_dir / "delivery.json"
                _write_json(delivery_json_path, report)
                checklist = {**report, "delivered": False, "delivered_at": None, "manifest_path": None}
                with transaction(conn):
                    conn.execute(
                        "INSERT INTO deliveries(id, project_id, episode_id, run_id, files_json, checklist_json, created_at) "
                        "VALUES (?,?,?,?,?,?,?)",
                        (delivery_id, pid, episode_id, None, store._dump(files),
                         store._dump(checklist), started_at),
                    )
                    for f in files:
                        _insert_artifact(
                            conn, pid, kind="finish", role=f["tier"], path=f["path"],
                            sha=f["sha256"], size=f["size_bytes"], mime="video/mp4",
                            meta={"delivery_id": delivery_id, "ep": ep, "tier": f["tier"],
                                  "label": f["label"], "rel_path": f["rel_path"], "url": f["url"],
                                  "duration_sec": f["duration_sec"], "width": f["width"],
                                  "height": f["height"]},
                        )
                    _insert_artifact(
                        conn, pid, kind="finish", role="subtitles", path=str(srt_path),
                        sha=_sha256_file(srt_path), size=srt_path.stat().st_size,
                        mime="application/x-subrip",
                        meta={"delivery_id": delivery_id, "ep": ep, "cues": len(cues),
                              "burned": burned, "rel_path": srt_rel,
                              "url": _media_url(pid, srt_rel)},
                    )
                    _insert_artifact(
                        conn, pid, kind="delivery", role="report", path=str(delivery_json_path),
                        sha=_sha256_file(delivery_json_path), size=delivery_json_path.stat().st_size,
                        mime="application/json",
                        meta={"delivery_id": delivery_id, "ep": ep,
                              "rel_path": _rel_to_project(st, pid, delivery_json_path)},
                    )
                    store._event(
                        conn, pid, "finish.completed", actor="system",
                        payload={
                            "delivery_id": delivery_id, "ep": ep, "template": template,
                            "tiers": [f["tier"] for f in files], "duration_sec": d1,
                            "subtitles": {"cues": len(cues), "burned": burned, "font": font},
                            "cards": {"applied": bool(cards_info["applied"]),
                                       "count": int(cards_info.get("count") or 0)},
                            "music_missing": not music_applied, "warnings": warnings,
                            "output_dir": rel_dir,
                        },
                        target_type="delivery", target_id=delivery_id,
                    )
                cleanup = False
                return {
                    "delivery_id": delivery_id,
                    "ep": ep,
                    "status": "succeeded",
                    "files": files,
                    "subtitles": subtitles,
                    "cards": cards_info,
                    "report": report,
                    "duration_sec": d1,
                    "title": report["title"],
                    "template": template,
                    "output_dir": rel_dir,
                    "delivery_json_path": str(delivery_json_path),
                    "delivery_json_rel_path": _rel_to_project(st, pid, delivery_json_path),
                    "warnings": warnings,
                    "music_missing": not music_applied,
                    "created_at": started_at,
                }
            finally:
                if cleanup:
                    shutil.rmtree(run_dir, ignore_errors=True)
        finally:
            conn.close()


# ================================================================ read APIs
def get_finish(st: Settings, pid: str, ep: int | None = None) -> dict:
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)  # 404
    finally:
        conn.close()
    deliveries = _load_deliveries(st, pid)
    if ep is not None:
        deliveries = [d for d in deliveries if int(d.get("ep") or 0) == int(ep)]
    latest = deliveries[0] if deliveries else None
    return {
        "available": latest is not None,
        "latest": latest,
        "deliveries": deliveries,
        "ep": ep,
        "total": len(deliveries),
    }


def list_deliveries(st: Settings, pid: str, ep: int | None = None) -> dict:
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)  # 404
    finally:
        conn.close()
    deliveries = _load_deliveries(st, pid)
    if ep is not None:
        deliveries = [d for d in deliveries if int(d.get("ep") or 0) == int(ep)]
    return {"items": deliveries, "total": len(deliveries)}


def _resolve_target_delivery(st: Settings, pid: str, *, ep: int | None,
                             delivery_id: str | None,
                             default_latest: bool = False) -> tuple[dict | None, int]:
    """Find a delivery by id, or latest for ``ep``, or (when both omitted) latest overall."""
    deliveries = _load_deliveries(st, pid)
    if delivery_id:
        target = next(
            (d for d in deliveries
             if d.get("delivery_id") == delivery_id or d.get("id") == delivery_id),
            None,
        )
        if target is None:
            raise NotFoundError("成片交付", delivery_id)
        dep = int(target.get("ep") or 0)
        if ep is not None and int(ep) != dep:
            raise ValidationError(
                f"delivery_id 与 ep 不匹配：delivery ep={dep}，请求 ep={ep}",
                errors=[{"code": "E_VALIDATION", "message": "delivery_id 与 ep 不一致"}],
                fix="只传 delivery_id，或传与该交付一致的 ep",
            )
        return target, dep
    if ep is not None:
        epv = int(ep)
        target = next((d for d in deliveries if int(d.get("ep") or 0) == epv), None)
        return target, epv
    if default_latest and deliveries:
        t = deliveries[0]
        return t, int(t.get("ep") or 0) or 1
    return None, 1


# ================================================================ deliver
def deliver(st: Settings, pid: str, body: dict | None = None) -> dict:
    """Mark a finish delivery as delivered + write ``05_finish/deliver-manifest.json``."""
    body = body if isinstance(body, dict) else {}
    ep_in = _parse_ep_optional(body)
    delivery_id = str(body.get("delivery_id") or "").strip() or None
    conn = connect(st.db_path)
    try:
        project = store.get_project(conn, pid)  # 404
        target, ep = _resolve_target_delivery(st, pid, ep=ep_in, delivery_id=delivery_id,
                                              default_latest=True)
        if target is None:
            raise NotFoundError("成片", f"{pid} ep{ep}")
        files = target.get("files") or []
        report = dict(target.get("report") or {})
        subs = target.get("subtitles") or report.get("subtitles") or {}
        missing: list[str] = []
        if not files:
            missing.append("成片文件列表为空")
        for f in files:
            p = Path(str(f.get("path") or ""))
            if not p.is_file() or p.stat().st_size <= 0:
                missing.append(str(f.get("tier") or p))
        srt_p = Path(str(subs.get("srt_path") or "")) if subs.get("srt_path") else None
        if int(subs.get("cues") or 0) > 0 and (srt_p is None or not srt_p.is_file()):
            missing.append("subtitles.srt")
        if missing:
            raise ValidationError(
                f"交付文件缺失，无法交付：{', '.join(missing)}",
                errors=[{"code": "E_VALIDATION", "message": f"缺失交付文件: {m}"} for m in missing],
                fix="重新成片后再交付",
            )

        delivered_at = now_iso()
        report.update({"delivered": True, "delivered_at": delivered_at, "status": "delivered"})
        run_dir = Path(str(files[0]["path"])).parent
        delivery_json_path = run_dir / "delivery.json"
        manifest_path = _project_root(st, pid) / "05_finish" / "deliver-manifest.json"
        manifest = {
            "schema": "manju.deliver-manifest/v1",
            "project_id": pid,
            "project_title": project.get("title"),
            "delivery_id": target["delivery_id"],
            "ep": ep,
            "episode_id": target.get("episode_id"),
            "delivered_at": delivered_at,
            "created_at": target.get("created_at"),
            "status": "delivered",
            "template": target.get("template"),
            "rules_version": st.rules_version or RULES_VERSION,
            "ai_disclosure": report.get("ai_disclosure") or "AI 生成内容（AI-generated）",
            "duration_sec": target.get("duration_sec"),
            "files": files,
            "srt_path": subs.get("srt_path"),
            "subtitles": subs,
            "warnings": report.get("warnings") or [],
            "delivery_json_path": str(delivery_json_path),
            "manifest_path": str(manifest_path),
            "report": report,
        }
        _write_json(manifest_path, manifest)
        if run_dir.is_dir():
            _write_json(delivery_json_path, report)

        manifest_rel = _rel_to_project(st, pid, manifest_path)
        with transaction(conn):
            row = conn.execute("SELECT id FROM deliveries WHERE id=?", (target["delivery_id"],)).fetchone()
            checklist = {**report}
            if row:
                conn.execute(
                    "UPDATE deliveries SET checklist_json=?, files_json=? WHERE id=?",
                    (store._dump(checklist), store._dump(files), target["delivery_id"]),
                )
            else:
                conn.execute(
                    "INSERT INTO deliveries(id, project_id, episode_id, run_id, files_json, checklist_json, created_at) "
                    "VALUES (?,?,?,?,?,?,?)",
                    (target["delivery_id"], pid, target.get("episode_id"), None,
                     store._dump(files), store._dump(checklist),
                     target.get("created_at") or delivered_at),
                )
            _upsert_artifact(
                conn, pid, kind="delivery", role="manifest", path=str(manifest_path),
                sha=_sha256_file(manifest_path), size=manifest_path.stat().st_size,
                mime="application/json",
                meta={"delivery_id": target["delivery_id"], "ep": ep,
                      "delivered_at": delivered_at, "rel_path": manifest_rel,
                      "url": _media_url(pid, manifest_rel)},
            )
            store._event(
                conn, pid, "delivery.completed", actor="owner",
                payload={
                    "delivery_id": target["delivery_id"], "ep": ep,
                    "manifest_path": str(manifest_path),
                    "files": [{"tier": f.get("tier"), "rel_path": f.get("rel_path")} for f in files],
                },
                target_type="delivery", target_id=target["delivery_id"],
            )
        return {
            "delivery_id": target["delivery_id"],
            "ep": ep,
            "files": files,
            "manifest_path": str(manifest_path),
            "manifest_rel_path": manifest_rel,
            "manifest_url": _media_url(pid, manifest_rel),
            "delivered_at": delivered_at,
            "status": "delivered",
            "srt_path": subs.get("srt_path"),
            "srt_url": subs.get("srt_url"),
            "delivery_json_path": str(delivery_json_path),
            "warnings": report.get("warnings") or [],
        }
    finally:
        conn.close()


# ================================================================ validate (read-only)
def validate_delivery(st: Settings, pid: str, body: dict | None = None) -> dict:
    """Read-only acceptance checks for a finish delivery (never writes files/DB)."""
    body = body if isinstance(body, dict) else {}
    ep_in = _parse_ep_optional(body)
    delivery_id = str(body.get("delivery_id") or "").strip() or None
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)  # 404
    finally:
        conn.close()

    target, ep = _resolve_target_delivery(st, pid, ep=ep_in, delivery_id=delivery_id,
                                          default_latest=True)
    checks: list[dict] = []
    warnings: list[str] = []

    def add(name: str, ok: bool, detail: Any) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": str(detail)})

    if target is None:
        add("delivery_exists", False, f"第 {ep} 集尚无成片交付")
        warnings.append(f"第 {ep} 集尚无成片；先调用 POST /api/projects/{pid}/finish")
        return {
            "ok": False, "delivery_id": None, "ep": ep,
            "checks": checks, "warnings": warnings,
            "passed": 0, "failed": 1, "checked_at": now_iso(),
        }

    report = target.get("report") or {}
    files: list[dict] = list(target.get("files") or [])
    subs: dict = target.get("subtitles") or report.get("subtitles") or {}
    add("delivery_exists", True,
        f"delivery_id={target.get('delivery_id')} ep={target.get('ep')} status={target.get('status')} created_at={target.get('created_at')}")

    # ---- files exist
    missing: list[str] = []
    file_map: dict[str, Path] = {}
    for f in files:
        tier = str(f.get("tier") or "")
        p = Path(str(f.get("path") or ""))
        file_map[tier] = p
        if not p.is_file() or p.stat().st_size <= 0:
            missing.append(tier or str(p))
    srt_path = Path(str(subs.get("srt_path") or "")) if subs.get("srt_path") else None
    cues_expected = int(subs.get("cues") or 0)
    srt_present = bool(srt_path and srt_path.is_file())
    if cues_expected > 0 and not srt_present:
        missing.append("subtitles.srt")
    add("files_exist", bool(files) and not missing,
        f"缺失/空文件: {missing}" if missing else f"{len(files)} 个成片文件均存在" + ("，SRT 存在" if srt_present else ""))

    # ---- tiers complete (4 with music / 2 without)
    tiers_present = [str(f.get("tier") or "") for f in files]
    music_applied = bool((report.get("music") or {}).get("applied")) or any(t in MUSIC_TIERS for t in tiers_present)
    expected_tiers = list(BASE_TIERS) + (list(MUSIC_TIERS) if music_applied else [])
    missing_tiers = [t for t in expected_tiers if t not in tiers_present]
    extra_tiers = [t for t in tiers_present if t not in expected_tiers]
    dup_tiers = len(tiers_present) != len(set(tiers_present))
    tiers_ok = not missing_tiers and not extra_tiers and not dup_tiers and bool(files)
    add("tiers_complete", tiers_ok,
        f"期望 {expected_tiers}；实际 {tiers_present}"
        + (f"；缺 {missing_tiers}" if missing_tiers else "")
        + (f"；多余 {extra_tiers}" if extra_tiers else "")
        + ("；重复 tier" if dup_tiers else "")
        + f"（{'四档' if music_applied else '两档'}规则）")

    # ---- probe all existing tier files
    probes: dict[str, dict] = {}
    probe_errors: list[str] = []
    for tier, p in file_map.items():
        if not p.is_file():
            continue
        try:
            probes[tier] = probe_media(st.ffprobe, p, timeout=60.0)
        except Exception as exc:  # noqa: BLE001
            probe_errors.append(f"{tier}: {type(exc).__name__}: {exc}")
    add("probe", bool(probes) and not probe_errors and len(probes) == len(file_map),
        "全部成片可 ffprobe" if not probe_errors and probes else ("；".join(probe_errors) or "无可探测成片"))

    # ---- video format: H.264 / yuv420p / 24fps / even dims / canvas match
    canvas = report.get("canvas") or {}
    exp_w, exp_h = int(canvas.get("width") or 0), int(canvas.get("height") or 0)
    bad_fmt: list[str] = []
    for tier, pr in probes.items():
        if pr.get("video_codec") != "h264":
            bad_fmt.append(f"{tier}: codec={pr.get('video_codec')}")
        if pr.get("pix_fmt") != "yuv420p":
            bad_fmt.append(f"{tier}: pix_fmt={pr.get('pix_fmt')}")
        if abs(float(pr.get("fps") or 0.0) - float(FPS)) > 0.1:
            bad_fmt.append(f"{tier}: fps={pr.get('fps')}")
        if exp_w and exp_h and (int(pr.get("width") or 0), int(pr.get("height") or 0)) != (exp_w, exp_h):
            bad_fmt.append(f"{tier}: {pr.get('width')}x{pr.get('height')} != {exp_w}x{exp_h}")
        if int(pr.get("width") or 0) % 2 or int(pr.get("height") or 0) % 2:
            bad_fmt.append(f"{tier}: 尺寸非偶数 {pr.get('width')}x{pr.get('height')}")
    add("video_format", bool(probes) and not bad_fmt,
        ("H.264/yuv420p/24fps/尺寸一致: "
         + ", ".join(f"{t}:{pr.get('width')}x{pr.get('height')}" for t, pr in probes.items()))
        if probes and not bad_fmt else ("；".join(bad_fmt) or "无可探测成片"))

    # ---- audio: AAC 32k stereo on every tier
    bad_audio: list[str] = []
    for tier, pr in probes.items():
        if not pr.get("has_audio"):
            bad_audio.append(f"{tier}: 无音轨")
            continue
        if pr.get("audio_codec") != "aac":
            bad_audio.append(f"{tier}: codec={pr.get('audio_codec')}")
        if pr.get("audio_sample_rate") != AUDIO_SR:
            bad_audio.append(f"{tier}: sample_rate={pr.get('audio_sample_rate')}")
        if pr.get("audio_channels") != AUDIO_CH:
            bad_audio.append(f"{tier}: channels={pr.get('audio_channels')}")
    add("audio_32k_stereo", bool(probes) and not bad_audio,
        "全部 AAC 32000Hz 立体声" if probes and not bad_audio else ("；".join(bad_audio) or "无可探测成片"))

    # ---- durations: 1x ≈ sum(segment durations), 1.25x ≈ 1x/1.25
    durations = {t: float(pr.get("duration_sec") or 0.0) for t, pr in probes.items()}
    src_segs = ((report.get("source") or {}).get("segments") or [])
    planned = float(report.get("planned_duration_sec")
                    or (report.get("source") or {}).get("total_duration_sec") or 0.0)
    if not planned and src_segs:
        planned = sum(float(s.get("duration_sec") or 0.0) for s in src_segs)
    n_seg = len(src_segs) or 1
    tol = round(0.25 + 0.02 * max(1, n_seg), 3)
    d1 = durations.get("1x")
    d125 = durations.get("1.25x")
    if d1 is None:
        add("duration_1x", False, "无 1x 成片")
    else:
        ok = planned > 0 and abs(d1 - planned) <= tol
        detail = f"1x={d1:.3f}s，段长之和={planned:.3f}s，容差=±{tol}s"
        if src_segs:
            detail += f"（{len(src_segs)} 段）"
        add("duration_1x", ok, detail + ("" if ok else "；偏差超限"))
    if d1 is None or d125 is None:
        add("ratio_125", False, "缺 1x 或 1.25x 成片")
    else:
        expected_125 = d1 / SPEED
        diff = abs(d125 - expected_125)
        add("ratio_125", diff <= DURATION_RATIO_TOL,
            f"1.25x={d125:.3f}s，1x/1.25={expected_125:.3f}s，偏差={diff:.3f}s（容差 {DURATION_RATIO_TOL:.2f}s）")

    # ---- music tiers (four-tier rule + video stream MD5 for 1x_music)
    if music_applied:
        bad_music: list[str] = []
        base1x = file_map.get("1x")
        md5_1x = _video_stream_md5(st.ffmpeg, base1x) if base1x and base1x.is_file() else None
        if not md5_1x:
            bad_music.append("1x 视频流 MD5 计算失败")
        f1m = file_map.get("1x_music")
        if f1m and f1m.is_file() and md5_1x:
            md5_1m = _video_stream_md5(st.ffmpeg, f1m)
            if md5_1m != md5_1x:
                bad_music.append("1x_配乐 视频流 MD5 与 1x 不一致")
        f125m = file_map.get("1.25x_music")
        if f1m and f125m and f1m.is_file() and f125m.is_file() and "1x_music" in durations and "1.25x_music" in durations:
            exp = durations["1x_music"] / SPEED
            if abs(durations["1.25x_music"] - exp) > DURATION_RATIO_TOL:
                bad_music.append(f"1.25x_配乐 时长 {durations['1.25x_music']:.3f}s 偏离 1x_配乐/1.25={exp:.3f}s")
        add("music_tiers", not bad_music,
            "四档齐全；1x_配乐 视频流 MD5 == 1x（-c:v copy）；1.25x_配乐 ≈ 1x_配乐/1.25"
            if not bad_music else "；".join(bad_music))
    else:
        add("music_tiers", True,
            f"未启用配乐：按两档交付（music_missing={bool(report.get('music_missing'))}）")

    # ---- SRT checks
    raw_bytes: bytes | None = None
    srt_text: str | None = None
    srt_utf8_err: str | None = None
    if srt_present and srt_path is not None:
        try:
            raw_bytes = srt_path.read_bytes()
            try:
                srt_text = raw_bytes.decode("utf-8")
            except UnicodeDecodeError as exc:
                srt_utf8_err = f"SRT 非 UTF-8：{exc}"
                srt_text = raw_bytes.decode("utf-8", errors="replace")
        except OSError as exc:
            srt_utf8_err = f"SRT 读取失败：{exc}"
    parsed: dict | None = None
    if cues_expected == 0:
        add("srt_format", True, "无台词（cues=0），SRT 为空，无需烧录")
        add("srt_timeline", True, "无字幕条目")
        add("srt_verbatim", True, "无台词，逐字校验通过")
        add("srt_matches_report", True, "无字幕条目")
    elif not srt_present or srt_text is None:
        add("srt_format", False, f"SRT 文件缺失或不可读{('：' + srt_utf8_err) if srt_utf8_err else ''}")
        add("srt_timeline", False, "SRT 不可读")
        add("srt_verbatim", False, "SRT 不可读")
        add("srt_matches_report", False, "SRT 不可读")
    else:
        parsed = parse_srt(srt_text)
        fmt_errors = list(parsed["errors"])
        if srt_utf8_err:
            fmt_errors.append(srt_utf8_err)
        if raw_bytes is not None and raw_bytes.startswith(b"\xef\xbb\xbf"):
            fmt_errors.append("SRT 含 UTF-8 BOM")
        if parsed["arrow_count"] != parsed["count"]:
            fmt_errors.append(f"'-->' 条数 {parsed['arrow_count']} != 解析条数 {parsed['count']}")
        if parsed["count"] != cues_expected:
            fmt_errors.append(f"解析条数 {parsed['count']} != report.cues {cues_expected}")
        add("srt_format", not fmt_errors,
            f"条数={parsed['count']}（'-->'={parsed['arrow_count']}），块间空行={'是' if parsed['blank_line'] else '否'}，"
            f"LF 结尾={'是' if parsed['ends_with_newline'] else '否'}，UTF-8={'是' if not srt_utf8_err else '否'}"
            + ("" if not fmt_errors else "；问题: " + "; ".join(fmt_errors)))

        total = d1 if d1 is not None else planned
        tl_errors: list[str] = []
        last_end = 0.0
        for c in parsed["cues"]:
            if c["start"] < 0:
                tl_errors.append(f"条{c['index']} 起点 < 0")
            if total and c["end"] > total + 0.05:
                tl_errors.append(f"条{c['index']} 超出总时长（{c['end']:.3f}s > {total:.3f}s）")
            last_end = max(last_end, c["end"])
        for err in parsed["errors"]:
            if "重叠" in err or "end<=start" in err or "结束时间" in err:
                tl_errors.append(err)
        dl_end = subs.get("last_dialogue_end_sec")
        if dl_end not in (None, "") and parsed["cues"]:
            if last_end < float(dl_end) - 0.2:
                tl_errors.append(f"末条结束 {last_end:.3f}s 未覆盖末段台词结束 {float(dl_end):.3f}s（容差 0.2s）")
        add("srt_timeline", not tl_errors and parsed["count"] > 0,
            f"条数={parsed['count']}，首条={parsed['cues'][0]['start'] if parsed['cues'] else 0:.3f}s，"
            f"末条结束={last_end:.3f}s，总时长={total:.3f}s"
            + ("" if not tl_errors else "；" + "; ".join(tl_errors[:8])))

        cue_map = subs.get("cue_map")
        if isinstance(cue_map, list) and cue_map:
            me: list[str] = []
            if len(cue_map) != parsed["count"]:
                me.append(f"条数 {parsed['count']} != cue_map {len(cue_map)}")
            else:
                for i, (cm, pc) in enumerate(zip(cue_map, parsed["cues"]), 1):
                    if str(cm.get("text") or "") != pc["text"]:
                        me.append(f"条{i} 文本不一致")
                    if abs(float(cm.get("start") or 0.0) - pc["start"]) > 0.02:
                        me.append(f"条{i} 起点偏差")
                    if abs(float(cm.get("end") or 0.0) - pc["end"]) > 0.02:
                        me.append(f"条{i} 终点偏差")
            add("srt_matches_report", not me,
                "SRT 与 report.cue_map 一致（条数/文本/时间轴）" if not me else "; ".join(me[:8]))
        else:
            add("srt_matches_report", True, "report 无 cue_map（旧数据），跳过逐条比对")

        src_lines = subs.get("lines") or []
        if not src_lines:
            dlg_all: list[str] = []
            for s in src_segs:
                dlg_all.extend(s.get("dialogue") or [])
            src_lines = dlg_all
        srt_concat = re.sub(r"\s+", "", "".join(c["text"] for c in parsed["cues"]))
        src_concat = re.sub(r"\s+", "", "".join(str(x) for x in src_lines))
        verbatim_ok = bool(src_concat) and srt_concat == src_concat
        add("srt_verbatim", verbatim_ok,
            f"SRT 文本与台词逐字一致（{len(src_concat)} 字）" if verbatim_ok
            else "SRT 文本与台词不一致（疑似改字/增删）")

    # ---- subtitles burned
    requested = subs.get("requested", True)
    burned = bool(subs.get("burned"))
    if cues_expected == 0:
        add("subtitles_burned", True, "无台词，无需烧录（burned=false 属正常）")
    elif not requested:
        add("subtitles_burned", True, "subtitles=false：仅生成 SRT，按请求不烧录")
    elif burned:
        add("subtitles_burned", True, f"硬字幕已烧录（font={subs.get('font')}）")
    else:
        w = subs.get("warning") or "未知原因"
        add("subtitles_burned", False, f"要求烧录但 burned=false：{w}")
        warnings.append(f"硬字幕未烧录：{w}")

    # ---- full decode (0 stderr lines)
    decode_bad: list[str] = []
    for tier, p in file_map.items():
        if not p.is_file():
            continue
        ok, err = _decode_check(st.ffmpeg, p)
        if not ok:
            decode_bad.append(f"{tier}: {_tail(err, 120) or 'rc!=0'}")
    add("decode_clean", bool(file_map) and not decode_bad,
        "全部成片完整解码 0 错误" if file_map and not decode_bad else ("；".join(decode_bad) or "无可解码成片"))

    # ---- delivery.json consistency
    dj_issues: list[str] = []
    dj_path: Path | None = None
    if files:
        dj_path = Path(str(files[0].get("path") or "")).parent / "delivery.json"
        if not dj_path.is_file():
            dj_issues.append("delivery.json 不存在")
        else:
            try:
                dj = json.loads(dj_path.read_text(encoding="utf-8"))
                if str(dj.get("delivery_id") or "") != str(target.get("delivery_id") or ""):
                    dj_issues.append("delivery_id 不一致")
                if int(dj.get("ep") or 0) != int(target.get("ep") or 0):
                    dj_issues.append("ep 不一致")
                for key in ("tiers", "files", "subtitles", "created_at", "rules_version"):
                    if not dj.get(key):
                        dj_issues.append(f"缺 {key}")
            except Exception as exc:  # noqa: BLE001
                dj_issues.append(f"无法解析：{exc}")
    else:
        dj_issues.append("无成片文件，无法定位 delivery.json")
    add("delivery_json", not dj_issues,
        f"delivery.json 完整一致（{_rel_to_project(st, pid, dj_path) if dj_path else '-'}）"
        if not dj_issues else "; ".join(dj_issues))

    ok_all = all(c["ok"] for c in checks)
    report_warnings = [str(w) for w in (report.get("warnings") or [])]
    merged_warnings = list(dict.fromkeys(report_warnings + warnings))
    return {
        "ok": ok_all,
        "delivery_id": target.get("delivery_id"),
        "ep": target.get("ep"),
        "status": target.get("status"),
        "checks": checks,
        "warnings": merged_warnings,
        "passed": sum(1 for c in checks if c["ok"]),
        "failed": sum(1 for c in checks if not c["ok"]),
        "checked_at": now_iso(),
    }


__all__ = [
    "DEFAULT_TEMPLATE",
    "MAX_CUE_CHARS",
    "TIER_FILES",
    "build_cues",
    "build_filter_complex",
    "check_verbatim",
    "clean_dialogue_text",
    "deliver",
    "extract_dialogues_from_prompt",
    "ffmpeg_has_filter",
    "fit_canvas",
    "format_srt",
    "get_finish",
    "list_deliveries",
    "parse_srt",
    "probe_media",
    "run_finish",
    "segment_dialogue",
    "split_cues",
    "validate_delivery",
]
