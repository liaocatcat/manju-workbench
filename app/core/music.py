"""ACE-Step 1.5 配乐（BGM）接入：剧情/对话 → 英文 tags → 工坊 jobs 队列 → 项目内音频。

设计目标（最小可用、可复现、不假成功）：

* **只用本机 8188 的 ACE-Step 1.5**（模型档位来自 ``ace-step-music`` 技能）；
* **走现有 jobs/worker 队列**：单 worker 串行、复用 GPU 锁与 ComfyUI 外部占用等待，
  不另起直连 8188 的旁路；
* **默认纯器乐**：``instrumental`` + tags 同时写 ``instrumental, no vocals``；
* **从剧情片段/对话提取情绪**：只把关键词/情绪/对白密度/动作段转成英文 tags、BPM、
  调式与时长，**不把整段剧本当音乐提示词**；
* **可复现**：``derive_context`` + ``build_plan`` 是纯函数（不读网络/GPU），同上下文
  同 seed；用户可覆盖 tags / bpm / 时长 / 档位 / seed；
* **保留历史**：每次生成写入 ``06_music/epNN/bgm_epNN_vN_<timestamp>.<ext>``，不覆盖旧文件；
  DB ``artifacts(kind='music')`` 记录版本、提示词、seed 与侧车 plan。

本模块只负责“生成一条整集连续 BGM”。旧经验的“按情绪块多 cue 分别生成再拼接”
尚未实现；plan 里的 ``cue_sheet`` 是情绪块建议（供导演/后续扩展使用），
``mode='single_continuous_bgm'`` 明确标注这一点。
"""
from __future__ import annotations

import json
import math
import re
import shutil
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

from app.config import Settings
from app.core import finish as finish_mod
from app.core import hashing, store
from app.core.ids import TZ, new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import ManjuError, NotFoundError, ValidationError

MUSIC_TIMEOUT = 1800.0  # 120s turbo 约 70s；XL 175s 约 141s；留足余量
DEFAULT_PRESET = "turbo"
DEFAULT_TIMESIG = "4"
DEFAULT_LANGUAGE = "zh"
VAE = "ace_1.5_vae.safetensors"
AUDIO_EXTS = (".flac", ".wav", ".mp3", ".ogg", ".m4a", ".aac", ".opus")

# 与 ~/.dsh/skills/ace-step-music/scripts/generate_music.py 的 PRESETS 保持一致。
PRESETS: dict[str, dict[str, Any]] = {
    "turbo": {
        "label": "turbo（默认 · 全精度 · 约 10GB 显存 · 快）",
        "unet": "acestep_v1.5_turbo.safetensors",
        "clip1": "qwen_0.6b_ace15.safetensors",
        "clip2": "qwen_1.7b_ace15.safetensors",
        "steps": 8,
        "shift": 3.0,
        "loader": "unet",
        "clip_loader": "dual",
        "approx_vram": 10,
    },
    "xl": {
        "label": "xl（音质/遵循更好 · 约 18GB 显存 · 慢）",
        "unet": "acestep_v1.5_xl_turbo_bf16.safetensors",
        "clip1": "qwen_0.6b_ace15.safetensors",
        "clip2": "qwen_4b_ace15.safetensors",
        "steps": 8,
        "shift": 3.0,
        "loader": "unet",
        "clip_loader": "dual",
        "approx_vram": 18.4,
    },
    "gguf": {
        "label": "gguf（Q8 量化 · 需 GGUF 权重 · 约 6GB 显存）",
        "unet": "acestep-v15-turbo-Q8_0.gguf",
        "clip1": "Qwen3-Embedding-0.6B-Q8_0.gguf",
        "clip2": "acestep-5Hz-lm-1.7B-Q8_0.gguf",
        "steps": 8,
        "shift": 3.0,
        "loader": "gguf",
        "clip_loader": "gguf",
        "approx_vram": 5.7,
    },
    "gguf-xl": {
        "label": "gguf-xl（XL Q4 量化 · 需 GGUF 权重 · 约 6.4GB 显存）",
        "unet": "acestep-v15-xl-turbo-Q4_K_M.gguf",
        "clip1": "Qwen3-Embedding-0.6B-Q8_0.gguf",
        "clip2": "acestep-5Hz-lm-1.7B-Q8_0.gguf",
        "steps": 8,
        "shift": 3.0,
        "loader": "gguf",
        "clip_loader": "gguf",
        "approx_vram": 6.4,
    },
}

MOOD_ORDER = ("suspense", "sad", "warm", "action", "urgent", "hopeful", "playful", "epic", "neutral")

# 关键词只用于“识别情绪”，不会原样写进 tags/歌词；中文/英文都可命中。
MOODS: dict[str, dict[str, Any]] = {
    "suspense": {
        "label": "悬疑/紧张",
        "function": "悬疑/压迫铺底",
        "bpm": 72,
        "keyscale": "A minor",
        "tags": (
            "dark suspense underscore, low pulsing analog synth bass, restrained pizzicato cello, "
            "sparse piano, subtle tension percussion, slow build, sparse arrangement with strong dynamic contrast"
        ),
        "keywords": (
            "悬疑", "秘密", "阴谋", "失踪", "调查", "跟踪", "监视", "危险", "紧张", "压迫",
            "黑暗", "深夜", "断电", "诡异", "不安", "陷阱", "真相", "线索", "追杀", "逃跑",
            "惊悚", "恐怖", "恐惧", "对峙", "屏息", "暗处", "倒计时", "血迹", "凶手", "警察",
            "案件", "枪", "谜", "suspense", "mystery", "secret", "conspiracy", "missing",
            "investigate", "danger", "tense", "tension", "thriller", "dark", "night",
            "eerie", "uneasy", "trap", "truth", "clue", "chase", "escape", "horror",
            "fear", "standoff", "murder", "crime", "detective",
        ),
    },
    "sad": {
        "label": "悲伤/遗憾",
        "function": "悲伤/遗憾托底",
        "bpm": 68,
        "keyscale": "A minor",
        "tags": (
            "melancholic cinematic underscore, felt piano, warm string pad, solo cello, slow, "
            "intimate, sparse arrangement with strong dynamic contrast"
        ),
        "keywords": (
            "悲伤", "泪", "哭", "死", "别离", "遗憾", "错过", "孤独", "寂寞", "思念",
            "想念", "失去", "离开", "告别", "心碎", "绝望", "痛苦", "哀", "伤", "沉默",
            "回忆", "旧时光", "雨", "黄昏", "落叶", "空荡", "一个人", "sad", "sorrow",
            "grief", "tears", "cry", "death", "farewell", "regret", "lonely", "solitude",
            "miss", "lost", "leave", "goodbye", "heartbreak", "despair", "pain",
            "melancholy", "silence", "memory", "rain", "dusk", "empty",
        ),
    },
    "warm": {
        "label": "温暖/治愈",
        "function": "温暖/治愈陪伴",
        "bpm": 82,
        "keyscale": "C major",
        "tags": (
            "warm acoustic underscore, fingerpicked guitar, soft piano, gentle strings, "
            "light brushed drums, mid tempo, intimate"
        ),
        "keywords": (
            "温暖", "治愈", "温柔", "陪伴", "拥抱", "微笑", "阳光", "家", "牵手", "喜欢",
            "爱意", "甜", "幸福", "安心", "熟悉", "日常", "朋友", "信任", "守护", "重逢",
            "希望", "warm", "healing", "gentle", "tender", "hug", "smile", "sunlight",
            "home", "family", "dinner", "hand", "love", "sweet", "happy", "comfort",
            "familiar", "daily", "friend", "trust", "protect", "reunion", "hope",
        ),
    },
    "action": {
        "label": "动作/追逐",
        "function": "动作/追逐推进",
        "bpm": 128,
        "keyscale": "D minor",
        "tags": (
            "action chase score, driving percussion, low brass, tense ostinato strings, "
            "fast, energetic, strong dynamic contrast"
        ),
        "keywords": (
            "打斗", "战斗", "追", "跑", "冲", "爆", "拳", "踢", "刀", "剑", "枪战",
            "热血", "燃", "怒", "吼", "砸", "撞", "逃", "战", "敌", "攻", "防", "速度",
            "爆炸", "厮杀", "格斗", "武", "侠", "fight", "battle", "action", "chase",
            "run", "rush", "explode", "punch", "kick", "blade", "sword", "gun", "rage",
            "roar", "smash", "crash", "escape", "war", "enemy", "attack", "defend",
            "speed", "explosion", "combat", "martial", "martial_arts",
        ),
    },
    "urgent": {
        "label": "危机/紧迫",
        "function": "危机/紧迫推进",
        "bpm": 140,
        "keyscale": "E minor",
        "tags": (
            "tense thriller underscore, ticking percussion, low pulse, staccato strings, "
            "fast, urgent, building"
        ),
        "keywords": (
            "急", "赶", "倒计时", "危机", "抢救", "救援", "报警", "逃命", "追捕", "最后",
            "马上", "立刻", "来不及", "险", "urgent", "hurry", "countdown", "crisis",
            "rescue", "alarm", "flee", "pursuit", "last", "immediately", "too late",
            "risk", "emergency",
        ),
    },
    "hopeful": {
        "label": "希望/成长",
        "function": "希望/成长递进",
        "bpm": 96,
        "keyscale": "C major",
        "tags": (
            "hopeful cinematic underscore, piano, warm strings, gentle build, mid tempo, uplifting"
        ),
        "keywords": (
            "希望", "梦想", "未来", "光", "新生", "开始", "出发", "远方", "自由", "相信",
            "勇气", "坚持", "成功", "胜利", "春天", "晨", "hope", "dream", "future",
            "light", "begin", "depart", "far", "freedom", "believe", "courage", "persist",
            "success", "victory", "spring", "morning",
        ),
    },
    "playful": {
        "label": "轻松/喜剧",
        "function": "轻松/喜剧点缀",
        "bpm": 110,
        "keyscale": "F major",
        "tags": (
            "light comedic underscore, pizzicato, marimba, playful, mid tempo, quirky"
        ),
        "keywords": (
            "搞笑", "喜剧", "尴尬", "吐槽", "沙雕", "玩笑", "逗", "俏皮", "轻松", "欢快",
            "趣", "闹", "捣蛋", "吃货", "呆", "萌", "funny", "comedy", "awkward", "joke",
            "playful", "light", "cheerful", "quirky", "tease", "prank", "cute", "silly",
        ),
    },
    "epic": {
        "label": "史诗/高潮",
        "function": "史诗/高潮推进",
        "bpm": 120,
        "keyscale": "D minor",
        "tags": (
            "epic trailer score, powerful, taiko drums, brass stabs, choir pads, "
            "building, dramatic"
        ),
        "keywords": (
            "史诗", "宏大", "命运", "传说", "英雄", "决战", "王者", "崛起", "牺牲",
            "壮烈", "苍茫", "天地", "风暴", "雷霆", "万军", "神话", "epic", "grand",
            "destiny", "legend", "hero", "final", "king", "rise", "sacrifice",
            "majestic", "storm", "thunder", "army", "myth",
        ),
    },
    "neutral": {
        "label": "通用/中性",
        "function": "通用情绪铺底",
        "bpm": 80,
        "keyscale": "C major",
        "tags": (
            "cinematic underscore, soft piano, warm string pad, subtle pulse, mid tempo"
        ),
        "keywords": (),
    },
}

# 工坊画风 → 配器/制作倾向（只影响 tags 的“制作质感”段，不改变情绪判断）。
STYLE_HINTS: dict[str, str] = {
    "real_a": "organic acoustic textures, cinematic film score",
    "real_b": "warm organic acoustic textures",
    "d25_a": "cinematic, polished, emotional",
    "d25_b": "cinematic, polished, emotional",
    "d25_c": "cinematic, polished, emotional",
    "d25_d": "cinematic, polished, emotional",
    "d25_e": "cinematic, polished, emotional",
    "anime": "anime soundtrack, orchestral",
}

# 动作类型对情绪的加成（motion 是工坊段表里的 dialogue/action/dynamic 等）。
MOTION_MOOD_BOOSTS: dict[str, dict[str, float]] = {
    "action": {"action": 3.0, "epic": 1.0},
    "fight": {"action": 3.0, "epic": 1.0},
    "battle": {"action": 3.0, "epic": 1.0},
    "martial_arts": {"action": 3.0, "epic": 1.0},
    "martial": {"action": 3.0, "epic": 1.0},
    "combat": {"action": 3.0, "epic": 1.0},
    "dynamic": {"action": 1.0, "suspense": 1.0},
    "chase": {"urgent": 3.0, "action": 1.0},
    "dialogue": {"sad": 0.5, "warm": 0.5},
    "static": {"suspense": 0.5},
}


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


def _err(message: str, fix: str = "") -> None:
    raise ValidationError(message, fix=fix or None,
                           errors=[{"code": "E_VALIDATION", "message": message}])


def _parse_ep(body: dict) -> int:
    raw = (body or {}).get("ep", 1)
    if raw is None or raw == "":
        raw = 1
    if isinstance(raw, bool):
        _err(f"ep 必须是正整数：{raw!r}", "传 ep=1,2,...")
    try:
        ep = int(raw)
    except (TypeError, ValueError):
        _err(f"ep 必须是正整数：{raw!r}", "传 ep=1,2,...")
        ep = 1
    if ep < 1:
        _err(f"ep 必须是正整数：{raw!r}", "传 ep=1,2,...")
    return ep


def _safe_int(value: Any, label: str, *, lo: int, hi: int) -> int:
    if isinstance(value, bool):
        _err(f"{label} 必须是整数：{value!r}")
    try:
        n = int(value)
    except (TypeError, ValueError):
        _err(f"{label} 必须是整数：{value!r}")
        n = lo
    if n < lo or n > hi:
        _err(f"{label}={n} 超出范围 [{lo}, {hi}]")
    return n


def _safe_float(value: Any, label: str, *, lo: float, hi: float) -> float:
    if isinstance(value, bool):
        _err(f"{label} 必须是数字：{value!r}")
    try:
        n = float(value)
    except (TypeError, ValueError):
        _err(f"{label} 必须是数字：{value!r}")
        n = lo
    if not math.isfinite(n) or n < lo or n > hi:
        _err(f"{label}={n} 超出范围 [{lo}, {hi}]")
    return round(n, 3)


def _dedupe_tags(tags: Any) -> str:
    """Split a comma-separated tag string, strip and case-insensitively dedupe."""
    out: list[str] = []
    seen: set[str] = set()
    for raw in str(tags or "").split(","):
        t = re.sub(r"\s+", " ", raw).strip()
        if not t:
            continue
        key = t.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(t)
    return ", ".join(out)


def _ensure_instrumental_tags(tags: Any) -> str:
    s = _dedupe_tags(tags)
    low = s.lower()
    if "instrumental" not in low:
        s = f"{s}, instrumental" if s else "instrumental"
    low = s.lower()
    if "no vocals" not in low and "no vocal" not in low:
        s = f"{s}, no vocals"
    return _dedupe_tags(s)


def _strip_instrumental_tags(tags: Any) -> str:
    """Remove ``instrumental`` / ``no vocals`` markers when a vocal track is requested."""
    out: list[str] = []
    for raw in str(tags or "").split(","):
        t = re.sub(r"\s+", " ", raw).strip()
        if not t:
            continue
        low = t.lower()
        if low in ("instrumental", "instrumental only", "no vocals", "no vocal"):
            continue
        out.append(t)
    return _dedupe_tags(", ".join(out))


def _preset_model(preset: str) -> dict[str, Any]:
    p = PRESETS.get(preset)
    if not p:
        _err(f"不支持的 ACE-Step 档位：{preset!r}",
             "可用档位：" + " / ".join(PRESETS.keys()))
        p = PRESETS[DEFAULT_PRESET]
    return p


def _model_public(preset: str) -> dict[str, Any]:
    p = _preset_model(preset)
    return {
        "unet": p["unet"], "clip1": p["clip1"], "clip2": p["clip2"],
        "vae": VAE, "steps": p["steps"], "shift": p["shift"],
        "loader": p["loader"], "clip_loader": p["clip_loader"],
        "approx_vram_gb": p["approx_vram"],
    }


def _available_presets() -> list[dict[str, Any]]:
    return [
        {
            "id": pid,
            "label": p["label"],
            "unet": p["unet"], "clip1": p["clip1"], "clip2": p["clip2"],
            "steps": p["steps"], "approx_vram_gb": p["approx_vram"],
        }
        for pid, p in PRESETS.items()
    ]


def _rel(settings: Settings, pid: str, path: Path) -> str:
    root = (Path(settings.projects_dir) / pid).resolve()
    target = Path(path).resolve()
    try:
        return target.relative_to(root).as_posix()
    except ValueError:
        return target.as_posix()


def _media_url(pid: str, rel_path: str) -> str:
    return f"/api/media/{pid}/{rel_path}"


def _mime_for(path: Path) -> str:
    ext = path.suffix.lower()
    return {
        ".flac": "audio/flac", ".wav": "audio/wav", ".mp3": "audio/mpeg",
        ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac",
        ".opus": "audio/opus",
    }.get(ext, "application/octet-stream")


# ================================================================ context / scoring
def _segment_extra_text(seg: dict) -> str:
    """Text fields on a segment that carry emotion/mood hints (never the full script)."""
    meta = seg.get("meta") if isinstance(seg.get("meta"), dict) else {}
    parts: list[str] = [str(seg.get("title") or ""), str(seg.get("notes") or "")]
    for key in ("emotion", "mood", "summary", "description", "visual", "action", "scene", "location"):
        value = meta.get(key)
        if isinstance(value, str) and value.strip():
            parts.append(value)
    return " ".join(p for p in parts if p)


def _score_text(text: str) -> tuple[dict[str, float], dict[str, list[str]]]:
    """Keyword scoring per mood. Each keyword contributes at most 3 hits."""
    low = str(text or "").lower()
    scores: dict[str, float] = {m: 0.0 for m in MOODS}
    matched: dict[str, list[str]] = {m: [] for m in MOODS}
    for mood, spec in MOODS.items():
        for kw in spec.get("keywords") or ():
            k = str(kw).lower()
            if not k:
                continue
            n = low.count(k)
            if n:
                scores[mood] += min(n, 3)
                matched[mood].append(kw)
    return scores, matched


def _merge_matched(dst: dict[str, list[str]], src: dict[str, list[str]]) -> None:
    for mood, words in src.items():
        bucket = dst.setdefault(mood, [])
        for w in words:
            if w not in bucket:
                bucket.append(w)


def _motion_boosts(motion: Any) -> dict[str, float]:
    low = str(motion or "").lower()
    out: dict[str, float] = {}
    for key, boosts in MOTION_MOOD_BOOSTS.items():
        if key in low:
            for mood, value in boosts.items():
                out[mood] = out.get(mood, 0.0) + value
    return out


def _pick_mood(scores: dict[str, float]) -> str | None:
    best = None
    best_key: tuple[float, int] | None = None
    for mood in MOOD_ORDER:
        score = float(scores.get(mood) or 0.0)
        key = (score, -MOOD_ORDER.index(mood))
        if score <= 0:
            continue
        if best_key is None or key > best_key:
            best_key = key
            best = mood
    return best


def derive_context(st: Settings, conn, pid: str, ep: int) -> dict:
    """Collect project/episode/segment context for music prompting (read-only).

    The returned ``segments`` contain titles/notes/mood hints/dialogue line counts
    and keyword hits, but **not** raw dialogue text.
    """
    project = store.get_project(conn, pid)
    ep_row = conn.execute("SELECT * FROM episodes WHERE project_id=? AND idx=?", (pid, ep)).fetchone()
    if not ep_row:
        raise NotFoundError("集", f"{pid} ep{ep}")
    episode = dict(ep_row)
    segs = store.list_segments(conn, pid, ep)

    project_title = str(project.get("title") or "")
    project_notes = str((project.get("meta") or {}).get("notes") or project.get("notes") or "")
    episode_title = str(episode.get("title") or "")
    episode_summary = str(episode.get("summary") or "")
    style = str((project.get("defaults") or {}).get("style") or project.get("style") or "")
    content_rating = str(project.get("content_rating") or "sfw")
    profile = str(project.get("profile") or "red")

    global_scores: dict[str, float] = {m: 0.0 for m in MOODS}
    global_matched: dict[str, list[str]] = {m: [] for m in MOODS}
    head_text = " ".join(p for p in (project_title, project_notes, episode_title, episode_summary) if p)
    head_scores, head_matched = _score_text(head_text)
    for mood, value in head_scores.items():
        global_scores[mood] += value
    _merge_matched(global_matched, head_matched)

    seg_items: list[dict] = []
    t_acc = 0.0
    total_dialogue_lines = 0
    total_dialogue_chars = 0
    motion_counts: Counter[str] = Counter()

    for seg in segs:
        dialogue = finish_mod.segment_dialogue(conn, seg)
        dialogue_lines = [str(x) for x in dialogue if str(x).strip()]
        total_dialogue_lines += len(dialogue_lines)
        total_dialogue_chars += sum(len(x) for x in dialogue_lines)

        duration = float(seg.get("duration_sec") or 0.0)
        clip_id = seg.get("selected_clip_id")
        if clip_id:
            row = conn.execute(
                "SELECT duration_sec FROM clips WHERE id=? AND project_id=?", (clip_id, pid)
            ).fetchone()
            if row is not None and row["duration_sec"]:
                try:
                    duration = float(row["duration_sec"])
                except (TypeError, ValueError):
                    pass
        duration = max(0.1, duration)

        seg_text = _segment_extra_text(seg)
        if dialogue_lines:
            seg_text = seg_text + " " + " ".join(dialogue_lines)
        scores, matched = _score_text(seg_text)
        boosts = _motion_boosts(seg.get("motion"))
        for mood, value in boosts.items():
            scores[mood] = scores.get(mood, 0.0) + value
        mood = _pick_mood(scores)

        for m, value in scores.items():
            global_scores[m] += value
        _merge_matched(global_matched, matched)

        motion = str(seg.get("motion") or "dialogue")
        motion_counts[motion] += 1
        start_sec = round(t_acc, 3)
        t_acc += duration
        seg_items.append({
            "seg": int(seg.get("idx") or 0),
            "code": str(seg.get("code") or ""),
            "title": str(seg.get("title") or ""),
            "motion": motion,
            "duration_sec": round(duration, 3),
            "start_sec": start_sec,
            "end_sec": round(t_acc, 3),
            "dialogue_lines": len(dialogue_lines),
            "dialogue_sha": hashing.short_hash("|".join(dialogue_lines), 12),
            "notes_sha": hashing.short_hash(str(seg.get("notes") or ""), 12),
            "mood": mood,
            "scores": {m: round(v, 2) for m, v in scores.items() if v},
            "matched": list(matched.get(mood) or []) if mood else [],
        })

    dominant = _pick_mood(global_scores) or "neutral"
    for item in seg_items:
        if not item.get("mood"):
            item["mood"] = dominant

    total_duration = round(t_acc, 3)
    density = round((total_dialogue_lines / max(total_duration, 1.0)) * 60.0, 2)
    context_hash = hashing.short_hash(hashing.canonical({
        "project": project_title,
        "episode": episode_title,
        "summary": episode_summary,
        "style": style,
        "content_rating": content_rating,
        "segments": [
            {
                "seg": s["seg"], "code": s["code"], "title": s["title"],
                "notes_sha": s["notes_sha"], "motion": s["motion"],
                "duration_sec": s["duration_sec"], "dialogue_lines": s["dialogue_lines"],
                "dialogue_sha": s["dialogue_sha"], "mood": s["mood"],
            }
            for s in seg_items
        ],
        "dialogue_lines": total_dialogue_lines,
    }), 16)

    return {
        "project_id": pid,
        "ep": int(ep),
        "episode_id": str(episode.get("id") or ""),
        "project_title": project_title,
        "project_notes": project_notes,
        "episode_title": episode_title,
        "episode_summary": episode_summary,
        "style": style,
        "content_rating": content_rating,
        "profile": profile,
        "segments": seg_items,
        "total_duration_sec": total_duration,
        "dialogue_line_count": total_dialogue_lines,
        "dialogue_char_count": total_dialogue_chars,
        "dialogue_density_per_min": density,
        "motion_counts": dict(motion_counts),
        "global_scores": {m: round(v, 2) for m, v in global_scores.items()},
        "matched_keywords": {m: words for m, words in global_matched.items() if words},
        "dominant_mood": dominant,
        "context_hash": context_hash,
    }


def _build_cue_sheet(context: dict, dominant: str) -> list[dict]:
    """Group adjacent segments with the same detected mood into emotion blocks."""
    blocks: list[dict] = []
    for seg in context.get("segments") or []:
        mood = str(seg.get("mood") or dominant)
        if blocks and blocks[-1]["mood"] == mood:
            b = blocks[-1]
            b["end_sec"] = float(seg["end_sec"])
            b["duration_sec"] = round(b["end_sec"] - b["start_sec"], 3)
            b["segments"].append(int(seg["seg"]))
            b["codes"].append(str(seg.get("code") or ""))
            for kw in seg.get("matched") or []:
                if kw not in b["keywords"]:
                    b["keywords"].append(kw)
        else:
            blocks.append({
                "index": len(blocks) + 1,
                "start_sec": float(seg["start_sec"]),
                "end_sec": float(seg["end_sec"]),
                "duration_sec": round(float(seg["end_sec"]) - float(seg["start_sec"]), 3),
                "mood": mood,
                "segments": [int(seg["seg"])],
                "codes": [str(seg.get("code") or "")],
                "keywords": list(seg.get("matched") or []),
            })
    if not blocks:
        total = float(context.get("total_duration_sec") or 0.0)
        blocks = [{
            "index": 1, "start_sec": 0.0, "end_sec": round(total, 3),
            "duration_sec": round(total, 3), "mood": dominant,
            "segments": [], "codes": [], "keywords": [],
        }]
    for b in blocks:
        spec = MOODS.get(b["mood"]) or MOODS["neutral"]
        b["music_function"] = spec["function"]
        b["bpm"] = spec["bpm"]
        b["tags"] = spec["tags"]
        words = b.get("keywords") or []
        if words:
            b["why"] = f"{spec['label']}；关键词：{'、'.join(words[:6])}"
        else:
            b["why"] = f"{spec['label']}；无明确关键词，沿用主导情绪"
    return blocks


def _standard_entry(plan: dict, context: dict) -> str:
    """Render the old ``MUSIC-...`` standard markdown entry for copy/paste.

    The platform does not yet parse ``MUSIC-...`` entries out of video prompt
    docs, so this is an advisory, copyable artifact (also stored in the sidecar
    plan JSON).  It keeps the old convention: ID / 区间 / 剧情作用 / 情绪与乐器 /
    禁用 / 可复制提示词.
    """
    ep = int(plan.get("ep") or 1)
    label = str(plan.get("dominant_mood_label") or plan.get("dominant_mood") or "配乐")
    total = float(context.get("total_duration_sec") or 0.0)
    duration = float(plan.get("duration_sec") or 0.0)
    codes = [str(s.get("code")) for s in (context.get("segments") or []) if s.get("code")]
    span = f"{codes[0]}–{codes[-1]}" if codes else "整集"
    if total > 0:
        range_text = f"{span}（0.0–{total:.1f}s；整集连续 BGM；成片循环/裁切）"
    else:
        range_text = f"{span}（0.0–{duration:.1f}s）"
    cues = plan.get("cue_sheet") or []
    if cues:
        parts = [
            f"{float(c.get('start_sec') or 0):.1f}–{float(c.get('end_sec') or 0):.1f}s "
            f"{c.get('mood') or '—'}（{c.get('music_function') or '—'}）"
            for c in cues[:6]
        ]
        function = "整集连续配乐；情绪块：" + "；".join(parts)
    else:
        function = "整集连续配乐（情绪铺底）"
    instrument = (
        f"{label}；BPM {plan.get('bpm')}；{plan.get('keyscale')}；"
        f"{plan.get('timesignature')} 拍；{plan.get('tags')}"
    )
    if plan.get("instrumental"):
        banned = "人声/歌词（纯器乐）；不要模仿具体歌手/歌曲/影视原声；不要盖过对白"
    else:
        banned = "不要模仿具体歌手/歌曲/影视原声；不要盖过对白；歌词须由用户提供"
    lines = [
        f"## MUSIC-EP{ep:03d}-01 · {label}铺底",
        "",
        f"- 区间：{range_text}",
        f"- 剧情作用：{function}",
        f"- 情绪与乐器：{instrument}",
        f"- 禁用：{banned}",
        f"- 生成参数：ACE-Step 1.5 · {plan.get('preset')} · BPM {plan.get('bpm')} · "
        f"{plan.get('duration_sec')}s · seed {plan.get('seed')} · "
        f"纯器乐={'是' if plan.get('instrumental') else '否'}",
        "",
        "### 可复制提示词",
        f"> {plan.get('tags')}",
    ]
    if plan.get("lyrics"):
        lines += ["", "### 歌词（用户提供）", "```text", str(plan.get("lyrics")), "```"]
    return "\n".join(lines)


def _derive_seed(pid: str, ep: int, tags: str, bpm: int, duration: float,
                 preset: str, keyscale: str, timesig: str, language: str,
                 instrumental: bool) -> int:
    payload = "|".join([
        str(pid), str(ep), tags, str(bpm), f"{duration:.3f}", preset,
        keyscale, timesig, language, "1" if instrumental else "0",
    ])
    value = int(hashing.short_hash(payload, 8), 16) % 2_147_483_647
    return value or 1


def build_plan(context: dict, overrides: dict | None = None) -> dict:
    """Build a reproducible ACE-Step plan from a context dict + manual overrides.

    Pure function: no network, no GPU, no disk.  The same context + overrides
    always produce the same tags/BPM/duration/seed/plan_hash.
    """
    overrides = overrides if isinstance(overrides, dict) else {}
    dominant = str(context.get("dominant_mood") or "neutral")
    if dominant not in MOODS:
        dominant = "neutral"
    spec = MOODS[dominant]
    warnings: list[str] = []

    # ---- tags: mood base + density/motion modifiers, then manual override.
    base_tags = str(spec["tags"])
    modifiers: list[str] = []
    density = float(context.get("dialogue_density_per_min") or 0.0)
    dialogue_lines = int(context.get("dialogue_line_count") or 0)
    motion_counts = context.get("motion_counts") or {}
    action_segments = sum(int(v or 0) for k, v in motion_counts.items()
                          if any(tok in str(k).lower() for tok in ("action", "fight", "battle", "martial", "combat")))
    if dialogue_lines == 0:
        modifiers.append("ambient, spacious")
    elif density >= 18:
        modifiers.extend(["low presence underscore", "sparse arrangement"])
    if action_segments:
        modifiers.append("driving")
    style = str(context.get("style") or "").strip()
    style_low = style.lower()
    style_hint = STYLE_HINTS.get(style_low)
    if not style_hint:
        if style_low.startswith("real"):
            style_hint = "organic acoustic textures, cinematic film score"
        elif style_low.startswith("d25"):
            style_hint = "cinematic, polished, emotional"
        elif style_low.startswith("anime"):
            style_hint = "anime soundtrack, orchestral"
    if style_hint:
        modifiers.append(style_hint)
    if str(context.get("content_rating") or "sfw").lower() in ("adult", "mixed"):
        modifiers.append("dark, intimate")

    raw_tags = overrides.get("tags")
    if raw_tags is not None and str(raw_tags).strip():
        tags = _dedupe_tags(raw_tags)
    else:
        tags = _dedupe_tags(", ".join([base_tags] + modifiers))

    instrumental = _as_bool(overrides.get("instrumental"), True)
    lyrics = "" if instrumental else str(overrides.get("lyrics") or "").strip()
    if instrumental:
        tags = _ensure_instrumental_tags(tags)
    else:
        tags = _strip_instrumental_tags(tags)
        if not tags:
            tags = _strip_instrumental_tags(", ".join([base_tags] + modifiers)) or "cinematic underscore"
        if not lyrics:
            warnings.append(
                "instrumental=false 但未提供歌词：模型可能产生人声/哼唱；"
                "请提供歌词或保持 instrumental=true（默认纯器乐）"
            )

    # ---- bpm / key / timesig / language / preset
    raw_bpm = overrides.get("bpm")
    if raw_bpm is None or raw_bpm == "":
        bpm = int(spec["bpm"])
    else:
        bpm = _safe_int(raw_bpm, "bpm", lo=30, hi=220)
    keyscale = str(overrides.get("keyscale") or spec["keyscale"]).strip() or spec["keyscale"]
    timesig = str(overrides.get("timesignature") or DEFAULT_TIMESIG).strip() or DEFAULT_TIMESIG
    if timesig not in ("2", "3", "4", "6"):
        _err(f"timesignature={timesig!r} 不支持", "可用 2 / 3 / 4 / 6")
    language = str(overrides.get("language") or DEFAULT_LANGUAGE).strip() or DEFAULT_LANGUAGE
    preset = str(overrides.get("preset") or DEFAULT_PRESET).strip() or DEFAULT_PRESET
    model = _model_public(preset)

    # ---- duration: follow episode timeline, ACE-Step 建议 >=30s.
    total = float(context.get("total_duration_sec") or 0.0)
    raw_dur = overrides.get("duration_sec", overrides.get("duration"))
    if raw_dur is None or raw_dur == "":
        if total > 0:
            duration = float(max(30.0, min(300.0, math.ceil(total))))
        else:
            duration = 60.0
            warnings.append("该集没有段/剧情时长，配乐时长按默认 60s 处理")
    else:
        duration = _safe_float(raw_dur, "duration_sec", lo=10.0, hi=600.0)
    if duration < 30.0:
        warnings.append("ACE-Step 时长 <30s 容易截断或结构被压缩（建议 >=30s）")
    if total > 300.0 and raw_dur in (None, ""):
        warnings.append(f"成片时长 {total:.1f}s > 300s，配乐生成 300s 后由成片循环/裁切")
    if total > 0 and raw_dur in (None, "") and abs(duration - total) > 1.0:
        warnings.append(
            f"成片时长 {total:.1f}s，配乐时长 {duration:.0f}s（ACE-Step 建议 >=30s；"
            "成片会循环或裁切到成片长度）"
        )

    # ---- seed: deterministic unless manually supplied.
    raw_seed = overrides.get("seed")
    if raw_seed is None or raw_seed == "":
        seed = _derive_seed(
            str(context.get("project_id") or ""), int(context.get("ep") or 1),
            tags, bpm, duration, preset, keyscale, timesig, language, instrumental,
        )
    else:
        seed = _safe_int(raw_seed, "seed", lo=0, hi=2_147_483_647)

    # ---- cue sheet (advisory; current generation is one continuous track)
    cue_sheet = _build_cue_sheet(context, dominant)

    # ---- rationale for the director
    scores = context.get("global_scores") or {}
    mood_rows = sorted(
        [{"mood": m, "score": float(v)} for m, v in scores.items() if float(v or 0) > 0],
        key=lambda x: (-x["score"], MOOD_ORDER.index(x["mood"]) if x["mood"] in MOOD_ORDER else 99),
    )
    matched = context.get("matched_keywords") or {}
    top_words = []
    for w in matched.get(dominant) or []:
        if w not in top_words:
            top_words.append(w)
    rationale: list[str] = []
    if mood_rows:
        words = "、".join(str(w) for w in top_words[:6]) or "—"
        rationale.append(
            f"从 {len(context.get('segments') or [])} 段剧情 / {dialogue_lines} 句台词识别到主导情绪 "
            f"{dominant}（{spec['label']}，命中关键词：{words}）"
        )
    else:
        rationale.append("剧情/台词未命中情绪关键词，使用通用中性铺底（可手动覆盖 tags/BPM）")
    if dialogue_lines:
        rationale.append(
            f"对白 {dialogue_lines} 句 / {total:.1f}s（约 {density:.0f} 句/分钟）："
            "配乐按低存在感铺底；成片混音会在对白块内自动压低配乐"
        )
    else:
        rationale.append("本集没有台词：配乐可更宽松地铺开")
    if action_segments:
        rationale.append(
            f"动作/动态段 {action_segments} 个：BPM {bpm}，tags 加入 driving/percussion 推进"
        )
    else:
        rationale.append(f"无动作段：BPM {bpm}，以氛围/旋律铺底为主")
    rationale.append(
        ("纯器乐：instrumental + no vocals；" if instrumental else
         "带人声歌曲：instrumental=false（歌词由用户提供）；")
        + f"风格/评级：{context.get('style') or '—'} / "
        f"{context.get('content_rating') or '—'}"
        + (f"（画风配器倾向：{style_hint}）" if style_hint else "")
    )
    rationale.append(
        "seed 由剧情上下文/提示词哈希得出，同上下文可复现；覆盖 seed 或换 tags 可换一版"
    )
    rationale.append(
        "cue_sheet 是情绪块建议；当前一次生成整集连续 BGM（成片循环/裁切），"
        "尚未按块分别生成/拼接"
    )
    if total > 0 and abs(duration - total) > 1.0:
        rationale.append(
            f"配乐时长 {duration:.0f}s 与成片 {total:.1f}s 不一致：成片会循环/裁切，"
            "不影响 1x_music/1.25x_music 生成"
        )

    context_summary = {
        "project_title": context.get("project_title") or "",
        "episode_title": context.get("episode_title") or "",
        "episode_summary": context.get("episode_summary") or "",
        "style": context.get("style") or "",
        "content_rating": context.get("content_rating") or "",
        "profile": context.get("profile") or "",
        "segment_count": len(context.get("segments") or []),
        "total_duration_sec": total,
        "dialogue_line_count": dialogue_lines,
        "dialogue_density_per_min": density,
        "motion_counts": motion_counts,
        "segments": [
            {
                "seg": s.get("seg"), "code": s.get("code"), "title": s.get("title"),
                "motion": s.get("motion"), "duration_sec": s.get("duration_sec"),
                "start_sec": s.get("start_sec"), "end_sec": s.get("end_sec"),
                "mood": s.get("mood"), "dialogue_lines": s.get("dialogue_lines"),
            }
            for s in (context.get("segments") or [])
        ],
    }

    plan: dict[str, Any] = {
        "project_id": context.get("project_id"),
        "ep": context.get("ep"),
        "mode": "single_continuous_bgm",
        "cue_sheet_applied": False,
        "instrumental": bool(instrumental),
        "tags": tags,
        "lyrics": lyrics,
        "bpm": int(bpm),
        "duration_sec": float(duration),
        "keyscale": keyscale,
        "timesignature": timesig,
        "language": language,
        "preset": preset,
        "seed": int(seed),
        "model": model,
        "dominant_mood": dominant,
        "dominant_mood_label": spec["label"],
        "moods": mood_rows,
        "signals": {
            "dialogue_lines": dialogue_lines,
            "dialogue_chars": int(context.get("dialogue_char_count") or 0),
            "dialogue_density_per_min": density,
            "motion_counts": motion_counts,
            "matched_keywords": {m: words for m, words in matched.items() if words},
            "segment_moods": [
                {"seg": s.get("seg"), "mood": s.get("mood")}
                for s in (context.get("segments") or [])
            ],
            "style": context.get("style") or "",
            "content_rating": context.get("content_rating") or "",
        },
        "context": context_summary,
        "cue_sheet": cue_sheet,
        "rationale": rationale,
        "warnings": warnings,
        "available_presets": _available_presets(),
        "context_hash": context.get("context_hash"),
        "note": (
            "当前生成一条整集连续 BGM（成片循环/裁切）；cue_sheet 是情绪块建议，"
            "尚未按块分别生成/拼接；成片混音在对白块内自动压低配乐 -6dB。"
        ),
    }
    plan["plan_hash"] = hashing.short_hash(hashing.canonical({
        "tags": tags, "lyrics": lyrics, "bpm": bpm, "duration_sec": duration,
        "keyscale": keyscale, "timesignature": timesig, "language": language,
        "preset": preset, "seed": seed, "instrumental": instrumental,
        "model": model, "dominant_mood": dominant,
    }), 16)
    plan["standard_entry"] = _standard_entry(plan, context)
    return plan


# ================================================================ API-facing helpers
def preview_plan(st: Settings, pid: str, body: dict | None = None) -> dict:
    """Read-only plan preview (no job, no file)."""
    body = body if isinstance(body, dict) else {}
    ep = _parse_ep(body)
    conn = connect(st.db_path)
    try:
        context = derive_context(st, conn, pid, ep)
        return build_plan(context, body)
    finally:
        conn.close()


def plan_music_job(st: Settings, pid: str, body: dict | None = None) -> tuple[dict, dict]:
    """Build one queued job spec + plan for the ACE-Step generation."""
    body = body if isinstance(body, dict) else {}
    ep = _parse_ep(body)
    conn = connect(st.db_path)
    try:
        context = derive_context(st, conn, pid, ep)
    finally:
        conn.close()
    plan = build_plan(context, body)
    preset = str(plan["preset"])
    model = _model_public(preset)
    tags = str(plan["tags"])
    lyrics = str(plan["lyrics"])
    instrumental = bool(plan["instrumental"])
    seed = int(plan["seed"])
    bpm = int(plan["bpm"])
    duration = float(plan["duration_sec"])
    force = _as_bool(body.get("force"), False)

    combo = hashing.short_hash(hashing.canonical({
        "engine": "ace_step_1.5", "preset": preset, "model": model,
        "bpm": bpm, "duration_sec": duration, "keyscale": plan["keyscale"],
        "timesignature": plan["timesignature"], "language": plan["language"],
        "instrumental": instrumental,
    }), 16)
    prompt_hash = hashing.short_hash(f"{tags}\n{lyrics}", 16)
    idem = None if force else hashing.content_key(
        stage="music", target=f"ep:{ep}", project=pid, ep=ep, seg=None,
        combo=combo, prompt_hash=prompt_hash, seed=seed,
        mode="instrumental" if instrumental else "song",
        deps_hash=str(plan.get("context_hash") or ""),
    )
    spec = {
        "stage": "music",
        "target_type": "episode",
        "target_id": str(context.get("episode_id") or ""),
        "engine": "ace_step_1.5",
        "recipe_id": f"ace-step-1.5/{preset}",
        "combo_hash": combo,
        "idempotency_key": idem,
        "priority": 55,
        "params": {
            "ep": ep,
            "episode_id": str(context.get("episode_id") or ""),
            "tags": tags,
            "lyrics": lyrics,
            "bpm": bpm,
            "duration_sec": duration,
            "keyscale": plan["keyscale"],
            "timesignature": plan["timesignature"],
            "language": plan["language"],
            "preset": preset,
            "seed": seed,
            "instrumental": instrumental,
            "model": model,
            "plan": plan,
            "context_hash": plan.get("context_hash"),
            "force": force,
        },
    }
    return spec, plan


def list_music(st: Settings, pid: str, ep: int | None = None) -> dict:
    """List generated music artifacts (newest first), optionally filtered by episode."""
    conn = connect(st.db_path)
    try:
        store.get_project(conn, pid)
        rows = conn.execute(
            "SELECT * FROM artifacts WHERE project_id=? AND kind='music' "
            "ORDER BY created_at DESC, id DESC", (pid,)
        ).fetchall()
        items: list[dict] = []
        for row in rows:
            meta = store._json(row["meta_json"], {}) or {}
            if ep is not None:
                try:
                    if int(meta.get("ep") or 0) != int(ep):
                        continue
                except (TypeError, ValueError):
                    continue
            items.append(_item_from_row(pid, row, meta))
        return {"items": items, "total": len(items), "ep": ep}
    finally:
        conn.close()


def _item_from_row(pid: str, row: Any, meta: dict) -> dict:
    path = Path(str(row["path"]))
    rel_path = str(meta.get("rel_path") or "")
    url = str(meta.get("url") or (_media_url(pid, rel_path) if rel_path else ""))
    exists = path.is_file()
    return {
        "id": row["id"],
        "music_id": meta.get("music_id") or row["id"],
        "project_id": pid,
        "ep": meta.get("ep"),
        "version": meta.get("version"),
        "title": meta.get("title") or f"第{meta.get('ep') or '?'}集配乐",
        "path": str(row["path"]),
        "rel_path": rel_path,
        "url": url,
        "filename": path.name,
        "size_bytes": row["size_bytes"],
        "sha256": row["sha256"],
        "mime": row["mime"],
        "created_at": row["created_at"],
        "tags": meta.get("tags") or "",
        "lyrics": meta.get("lyrics") or "",
        "bpm": meta.get("bpm"),
        "duration_sec": meta.get("duration_sec"),
        "keyscale": meta.get("keyscale") or "",
        "timesignature": meta.get("timesignature") or "",
        "language": meta.get("language") or "",
        "preset": meta.get("preset") or "",
        "seed": meta.get("seed"),
        "instrumental": bool(meta.get("instrumental", True)),
        "model": meta.get("model") or {},
        "prompt_id": meta.get("prompt_id"),
        "job_id": meta.get("job_id"),
        "run_id": meta.get("run_id"),
        "context_hash": meta.get("context_hash"),
        "dominant_mood": meta.get("dominant_mood"),
        "plan_path": meta.get("plan_path"),
        "plan_rel_path": meta.get("plan_rel_path"),
        "plan_url": meta.get("plan_url"),
        "exists": exists,
        "missing": not exists,
        "status": "ready" if exists else "missing",
    }


# ================================================================ ComfyUI graph
def build_ace_graph(params: dict) -> tuple[dict, dict]:
    """Build the ACE-Step 1.5 ComfyUI API graph (same nodes as the skill script)."""
    preset = str(params.get("preset") or DEFAULT_PRESET)
    p = _preset_model(preset)
    tags = str(params.get("tags") or "").strip()
    if not tags:
        _err("music tags 不能为空", "先生成/填写英文 tags")
    instrumental = _as_bool(params.get("instrumental"), True)
    lyrics = "" if instrumental else str(params.get("lyrics") or "")
    if instrumental:
        tags = _ensure_instrumental_tags(tags)
    else:
        tags = _strip_instrumental_tags(tags) or tags
    bpm = _safe_int(params.get("bpm") or 120, "bpm", lo=30, hi=220)
    duration = _safe_float(params.get("duration_sec") or 120.0, "duration_sec", lo=10.0, hi=600.0)
    seed = _safe_int(params.get("seed") or 0, "seed", lo=0, hi=2_147_483_647)
    timesig = str(params.get("timesignature") or DEFAULT_TIMESIG)
    if timesig not in ("2", "3", "4", "6"):
        _err(f"timesignature={timesig!r} 不支持", "可用 2 / 3 / 4 / 6")
    language = str(params.get("language") or DEFAULT_LANGUAGE)
    keyscale = str(params.get("keyscale") or "C major")
    ep = int(params.get("ep") or 1)

    if p["loader"] == "gguf":
        unet_node = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": p["unet"]}}
    else:
        unet_node = {"class_type": "UNETLoader",
                     "inputs": {"unet_name": p["unet"], "weight_dtype": "default"}}
    if p["clip_loader"] == "gguf":
        clip_node = {"class_type": "DualCLIPLoaderGGUF",
                     "inputs": {"clip_name1": p["clip1"], "clip_name2": p["clip2"], "type": "ace"}}
    else:
        clip_node = {"class_type": "DualCLIPLoader",
                     "inputs": {"clip_name1": p["clip1"], "clip_name2": p["clip2"],
                                "type": "ace", "device": "default"}}

    graph: dict[str, Any] = {
        "1": unet_node,
        "2": clip_node,
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {"class_type": "ModelSamplingAuraFlow",
              "inputs": {"model": ["1", 0], "shift": p["shift"]}},
        "5": {"class_type": "TextEncodeAceStepAudio1.5",
              "inputs": {
                  "clip": ["2", 0],
                  "tags": tags,
                  "lyrics": lyrics,
                  "seed": seed,
                  "bpm": bpm,
                  "duration": float(duration),
                  "timesignature": str(timesig),
                  "language": language,
                  "keyscale": keyscale,
                  "generate_audio_codes": True,
                  "cfg_scale": 2.0,
                  "temperature": 0.85,
                  "top_p": 0.9,
                  "top_k": 0,
                  "min_p": 0.0,
              }},
        "6": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["5", 0]}},
        "7": {"class_type": "EmptyAceStep1.5LatentAudio",
              "inputs": {"seconds": float(duration), "batch_size": 1}},
        "8": {"class_type": "KSampler",
              "inputs": {
                  "model": ["4", 0],
                  "positive": ["5", 0],
                  "negative": ["6", 0],
                  "latent_image": ["7", 0],
                  "seed": seed,
                  "steps": int(p["steps"]),
                  "cfg": 1.0,
                  "sampler_name": "euler",
                  "scheduler": "simple",
                  "denoise": 1.0,
              }},
        "9": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveAudio",
               "inputs": {"audio": ["9", 0],
                          "filename_prefix": f"manju/music/ep{ep:02d}/bgm_ep{ep:02d}"}},
    }
    meta = {
        "builder": "ace_step_1.5",
        "engine": "ace_step_1.5",
        "preset": preset,
        "model": _model_public(preset),
        "tags": tags,
        "lyrics": lyrics,
        "bpm": bpm,
        "duration_sec": duration,
        "keyscale": keyscale,
        "timesignature": timesig,
        "language": language,
        "seed": seed,
        "instrumental": bool(instrumental),
        "ep": ep,
    }
    return graph, meta


def build_job_graph(params: dict) -> tuple[dict, dict]:
    """Worker entry: build the ACE-Step graph for a claimed music job."""
    return build_ace_graph(params)


def pick_output(files: list[str]) -> str:
    """Pick the audio artifact returned by ComfyUI (SaveAudio)."""
    for f in files or []:
        try:
            if Path(str(f)).suffix.lower() in AUDIO_EXTS:
                return str(f)
        except OSError:
            continue
    raise ManjuError(
        "E_OUTPUT_MISSING",
        "ComfyUI 未返回可用的音频产物（需要 SaveAudio 输出 .flac/.wav 等）",
        fix="检查 SaveAudio 节点是否接到 VAEDecodeAudio；确认 ACE-Step 权重在盘",
        http_status=500,
    )


# ================================================================ worker registration
def register_music(conn, settings: Settings, pid: str, job: dict, params: dict,
                   out_file: Path, sha: str | None, meta: dict, res: dict,
                   info: dict) -> dict:
    """Copy the generated audio into the project and record an artifact + sidecar plan."""
    out_file = Path(out_file)
    ep = int(params.get("ep") or 1)
    root = Path(settings.projects_dir) / pid
    base_dir = root / "06_music" / f"ep{ep:02d}"
    base_dir.mkdir(parents=True, exist_ok=True)

    # Version is per episode: never overwrite an older generated file.
    rows = conn.execute(
        "SELECT meta_json FROM artifacts WHERE project_id=? AND kind='music'", (pid,)
    ).fetchall()
    ver = 1
    for row in rows:
        m = store._json(row["meta_json"], {}) or {}
        try:
            if int(m.get("ep") or 0) == ep:
                ver += 1
        except (TypeError, ValueError):
            continue

    stamp = datetime.now(TZ).strftime("%Y%m%d-%H%M%S")
    ext = out_file.suffix.lower() or ".flac"
    stem = ""
    dest = base_dir / "unused"
    for n in range(1, 1000):
        stem = f"bgm_ep{ep:02d}_v{ver}_{stamp}" + ("" if n == 1 else f"-{n}")
        dest = base_dir / f"{stem}{ext}"
        sidecar = base_dir / f"{stem}.json"
        if not dest.exists() and not sidecar.exists():
            break
    shutil.copy2(out_file, dest)
    size = dest.stat().st_size
    rel_path = _rel(settings, pid, dest)
    plan_path = base_dir / f"{stem}.json"
    plan_rel = _rel(settings, pid, plan_path)
    mime = _mime_for(dest)
    music_id = new_id("mus")
    now = now_iso()
    plan = params.get("plan") if isinstance(params.get("plan"), dict) else {}
    sidecar_data = {
        "schema": "manju.music/v1",
        "created_at": now,
        "project_id": pid,
        "ep": ep,
        "music_id": music_id,
        "audio": {
            "path": str(dest), "rel_path": rel_path,
            "url": _media_url(pid, rel_path), "sha256": sha,
            "size_bytes": size, "mime": mime,
        },
        "execution": {
            "engine": "ace_step_1.5",
            "preset": params.get("preset"),
            "model": params.get("model") or meta.get("model"),
            "seed": params.get("seed"),
            "bpm": params.get("bpm"),
            "duration_sec": params.get("duration_sec"),
            "keyscale": params.get("keyscale"),
            "timesignature": params.get("timesignature"),
            "language": params.get("language"),
            "instrumental": bool(params.get("instrumental")),
            "tags": params.get("tags"),
            "lyrics": params.get("lyrics") or "",
            "prompt_id": res.get("prompt_id"),
            "job_id": job.get("id"),
            "run_id": job.get("run_id"),
            "elapsed": res.get("elapsed"),
        },
        "plan": plan,
    }
    plan_path.write_text(
        json.dumps(sidecar_data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )

    meta_payload = {
        "music_id": music_id,
        "ep": ep,
        "version": ver,
        "title": f"第{ep}集配乐 v{ver}",
        "tags": params.get("tags") or "",
        "lyrics": params.get("lyrics") or "",
        "bpm": params.get("bpm"),
        "duration_sec": params.get("duration_sec"),
        "keyscale": params.get("keyscale") or "",
        "timesignature": params.get("timesignature") or "",
        "language": params.get("language") or "",
        "preset": params.get("preset"),
        "seed": params.get("seed"),
        "instrumental": bool(params.get("instrumental")),
        "model": params.get("model") or meta.get("model") or {},
        "prompt_id": res.get("prompt_id"),
        "job_id": job.get("id"),
        "run_id": job.get("run_id"),
        "context_hash": params.get("context_hash"),
        "dominant_mood": plan.get("dominant_mood"),
        "plan_path": str(plan_path),
        "plan_rel_path": plan_rel,
        "plan_url": _media_url(pid, plan_rel),
        "rel_path": rel_path,
        "url": _media_url(pid, rel_path),
    }
    with transaction(conn):
        conn.execute(
            "INSERT INTO artifacts(id, project_id, job_id, run_id, kind, role, path, sha256, "
            "size_bytes, mime, meta_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (music_id, pid, job.get("id"), job.get("run_id"), "music", "bgm",
             str(dest), sha, size, mime, store._dump(meta_payload), now),
        )
        store._event(
            conn, pid, "music.generated", actor="system",
            payload={
                "music_id": music_id, "ep": ep, "version": ver,
                "path": str(dest), "rel_path": rel_path,
                "tags": params.get("tags"), "bpm": params.get("bpm"),
                "duration_sec": params.get("duration_sec"),
                "preset": params.get("preset"), "seed": params.get("seed"),
                "dominant_mood": plan.get("dominant_mood"),
                "plan_rel_path": plan_rel, "job_id": job.get("id"),
            },
            run_id=job.get("run_id"), job_id=job.get("id"),
            target_type="episode", target_id=str(params.get("episode_id") or ""),
        )
    return {
        "kind": "music",
        "music_id": music_id,
        "ep": ep,
        "version": ver,
        "path": str(dest),
        "rel_path": rel_path,
        "url": _media_url(pid, rel_path),
        "sha256": sha,
        "size_bytes": size,
        "mime": mime,
        "tags": params.get("tags"),
        "lyrics": params.get("lyrics") or "",
        "bpm": params.get("bpm"),
        "duration_sec": params.get("duration_sec"),
        "keyscale": params.get("keyscale"),
        "timesignature": params.get("timesignature"),
        "language": params.get("language"),
        "preset": params.get("preset"),
        "seed": params.get("seed"),
        "instrumental": bool(params.get("instrumental")),
        "dominant_mood": plan.get("dominant_mood"),
        "prompt_id": res.get("prompt_id"),
        "plan_path": str(plan_path),
        "plan_rel_path": plan_rel,
        "plan_url": _media_url(pid, plan_rel),
        "meta": meta,
    }


__all__ = [
    "MUSIC_TIMEOUT", "PRESETS", "MOODS", "derive_context", "build_plan",
    "preview_plan", "plan_music_job", "list_music", "build_ace_graph",
    "build_job_graph", "pick_output", "register_music",
]
