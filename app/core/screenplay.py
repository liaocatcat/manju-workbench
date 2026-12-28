"""Lightweight screenplay/source → segment table parser (M3 bridge).

Handles common Chinese script shapes:
* scene headers: ``第1场`` / ``第一场 会议室（日·内）`` / ``场景：...`` / ``【...】``
* dialogue lines: ``林晚：台词`` / ``陈默: 台词``
* plain paragraphs (novel text) → one segment per paragraph/block
The durations follow the single source of truth (``chars/4.0 + 1.6``, clamped
4–15s, single line ≤34 chars split into multiple segments when needed).
"""
from __future__ import annotations

import re
from typing import Any

from app.core import text as text_mod

_SCENE_RE = re.compile(r"^\s*(?:第\s*[一二三四五六七八九十百0-9]+\s*[场幕]|场景\s*[一二三四五六七八九十0-9]*\s*[：:]?|SCENE\s*\d+|【[^】]{1,24}】)")
_SPEAKER_RE = re.compile(r"^\s*([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_·]{0,11})\s*[：:]\s*(.+?)\s*$")
_NON_SPEAKERS = {"地点", "时间", "场景", "人物", "道具", "音效", "音乐", "镜头", "景别", "备注", "注", "画面", "环境", "标题"}


def _clean_line(line: str) -> str:
    return re.sub(r"^[\s\-*•#>]+", "", (line or "").replace("\u3000", " ")).strip()


def _duration_for(chars: int, dialogue_chars: int, default: float = 8.0) -> float:
    if dialogue_chars > 0:
        est = text_mod.estimate_duration(dialogue_chars)
        return round(max(4.0, min(15.0, est)), 1)
    if chars > 0:
        return round(max(4.0, min(15.0, est_chars(chars))), 1)
    return round(max(4.0, min(15.0, float(default or 8.0))), 1)


def est_chars(chars: int) -> float:
    return text_mod.estimate_duration(chars)


def _split_dialogue(lines: list[str], max_total_sec: float = 15.0) -> list[list[str]]:
    """Split long dialogue groups into chunks that fit the 15s budget."""
    chunks: list[list[str]] = []
    cur: list[str] = []
    for line in lines:
        cand = cur + [line]
        chars = sum(len(x) for x in cand)
        if cur and text_mod.estimate_duration(chars) > max_total_sec:
            chunks.append(cur)
            cur = [line]
        else:
            cur = cand
    if cur:
        chunks.append(cur)
    return chunks or [[]]


def parse_script(text: str, *, ep: int = 1, start_seg: int = 1, default_duration: float = 8.0,
                 max_segments: int = 80) -> dict:
    raw = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = [_clean_line(ln) for ln in raw.split("\n")]
    lines = [ln for ln in lines if ln]
    if not lines:
        return {"segments": [], "total": 0, "dialogue_lines": 0, "duration_sec": 0.0,
                "note": "原文为空，未解析出段表"}

    scenes: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    saw_scene_header = False

    def ensure_scene(title: str = "") -> dict[str, Any]:
        nonlocal cur
        cur = {"title": title or "场景", "notes": [], "dialogue": [], "lines": []}
        scenes.append(cur)
        return cur

    for ln in lines:
        if _SCENE_RE.match(ln):
            saw_scene_header = True
            title = re.sub(r"^[：:\s]+|[：:\s]+$", "", ln)[:40]
            ensure_scene(title)
            continue
        m = _SPEAKER_RE.match(ln)
        if m and m.group(1) not in _NON_SPEAKERS:
            speaker, words = m.group(1), m.group(2).strip()
            # speaker prefix stays inside notes for provenance; dialogue is verbatim
            if cur is None:
                if saw_scene_header:
                    ensure_scene("场景")
                else:
                    ensure_scene("")
            cur["dialogue"].append({"speaker": speaker, "text": words})
            cur["lines"].append(ln)
            continue
        if cur is None:
            ensure_scene("")
        cur["notes"].append(ln)
        cur["lines"].append(ln)

    if not saw_scene_header:
        # Plain prose: split blocks at blank lines; dialogue lines were grouped into
        # one scene above, so split by notes boundaries when there is no dialogue.
        total_dialogue = sum(len(s["dialogue"]) for s in scenes)
        if total_dialogue == 0:
            blocks = re.split(r"\n\s*\n", raw)
            scenes = []
            for b in blocks:
                b_lines = [_clean_line(x) for x in b.split("\n") if _clean_line(x)]
                if not b_lines:
                    continue
                scenes.append({"title": "", "notes": b_lines, "dialogue": [], "lines": b_lines})
            saw_scene_header = True
        else:
            # dialogue-only: one segment per dialogue line (with notes attached to next)
            new_scenes: list[dict[str, Any]] = []
            pending_notes: list[str] = []
            for s in scenes:
                for item in s["dialogue"]:
                    new_scenes.append({"title": s["title"] or "", "notes": pending_notes,
                                       "dialogue": [item], "lines": pending_notes + [f"{item['speaker']}：{item['text']}"]})
                    pending_notes = []
                pending_notes.extend(s["notes"])
            if pending_notes:
                if new_scenes:
                    new_scenes[-1]["notes"].extend(pending_notes)
                else:
                    new_scenes.append({"title": "", "notes": pending_notes, "dialogue": [], "lines": pending_notes})
            scenes = new_scenes

    out: list[dict[str, Any]] = []
    seg_no = start_seg
    total_dialogue = 0
    for si, sc in enumerate(scenes):
        dlg = sc["dialogue"]
        notes = sc["notes"]
        title_base = sc["title"] or (notes[0][:16] if notes else f"第{si + 1}段")
        if not dlg:
            notes_text = " ".join(notes).strip()
            out.append({
                "ep": ep, "seg": seg_no, "title": title_base[:40],
                "duration_sec": _duration_for(len(notes_text), 0, default_duration),
                "mode": "ref2va", "motion": "dialogue",
                "notes": notes_text[:400], "dialogue": [],
            })
            seg_no += 1
            continue
        # Split long dialogue groups; keep per-line verbatim text.
        for ci, chunk in enumerate(_split_dialogue(dlg)):
            d_lines = [x["text"] for x in chunk]
            chars = sum(len(x) for x in d_lines)
            total_dialogue += len(d_lines)
            title = title_base[:36] + (f"（{ci + 1}/{len(_split_dialogue(dlg))}）" if len(_split_dialogue(dlg)) > 1 else "")
            out.append({
                "ep": ep, "seg": seg_no, "title": title,
                "duration_sec": _duration_for(chars, chars, default_duration),
                "mode": "ref2va", "motion": "dialogue",
                "notes": " ".join(notes).strip()[:400],
                "dialogue": d_lines,
            })
            seg_no += 1
        if len(out) >= max_segments:
            break
    out = out[:max_segments]
    dur_sum = round(sum(float(x["duration_sec"]) for x in out), 2)
    return {"segments": out, "total": len(out), "dialogue_lines": total_dialogue,
            "duration_sec": dur_sum,
            "note": ("已按场景/台词/段落解析；时长按 字数/4.0+1.6 估算并夹在 4–15s；可手工调整"
                     if out else "未解析出段表")}


__all__ = ["parse_script"]
