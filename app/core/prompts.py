"""Minimal prompt compiler + lint (M3 bridge, v2 §6.4).

The full M3 compiler uses the registry prompt templates field-by-field; this
module provides a deterministic structured prompt from the effective plan +
selected assets + segment metadata so new projects can already run the M2
asset → keyframe → video chain.  Prompts stay editable via ``PUT
/api/segments/{sid}/prompts`` and are linted with the C20 hard rules.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from app.core import continuity, hashing, store
from app.core.ids import new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import NotFoundError, ValidationError
from app.registry.loader import Registry

_FORBIDDEN = ("【面板】", "【音效】", "【约束】")
_D_TAG_RE = re.compile(r"<d>\s*(.*?)</d>", re.S)


def _clean(value: Any, fallback: str = "") -> str:
    text = str(value or "").strip()
    return text or fallback


def _selected_assets(conn, pid: str) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {"env": [], "char": [], "prop": []}
    rows = conn.execute(
        "SELECT a.kind, a.name, a.role, a.meta_json, av.image_path FROM assets a "
        "LEFT JOIN asset_versions av ON av.id=a.selected_version_id WHERE a.project_id=? "
        "ORDER BY CASE a.kind WHEN 'env' THEN 0 WHEN 'char' THEN 1 ELSE 2 END, a.name",
        (pid,),
    ).fetchall()
    for r in rows:
        meta = store._json(r["meta_json"], {})
        out.setdefault(r["kind"], []).append({
            "kind": r["kind"], "name": r["name"], "role": r["role"], "meta": meta,
            "image_path": r["image_path"],
        })
    return out


def _dialogue_of(segment: dict, prompt: str = "") -> list[str]:
    meta = segment.get("meta")
    if not isinstance(meta, dict):
        meta = store._json(segment.get("meta_json", "{}"), {})
    dlg = meta.get("dialogue")
    if isinstance(dlg, list):
        lines = [str(x).strip() for x in dlg if str(x).strip()]
        if lines:
            return lines
    if prompt:
        found = [m.strip() for m in _D_TAG_RE.findall(prompt) if m.strip()]
        if found:
            return found
    return []


def _first_visual(item: dict | None) -> str:
    if not item:
        return ""
    meta = item.get("meta") or {}
    for k in ("visual", "desc", "description", "summary"):
        v = meta.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def compile_prompt(reg: Registry, conn, pid: str, ep: int, seg: int, *,
                   prompt: str | None = None,
                   dialogue: list[str] | None = None,
                   settings=None) -> dict:
    """Compile (or accept explicit) prompt text for one segment.

    Reference numbering follows what ``plan_video_jobs`` will actually pass:
      * ref2va: env assets first, then char assets → Picture 1 = env (if any),
        Picture 2 = first char; without env, Picture 1 = first char.
      * i2va: only the selected keyframe is passed → Picture 1 = first frame.
      * fl2va: first + last frame → Picture 1 / Picture 2.
    This keeps the prompt's <Picture N> references consistent with the uploaded
    refs so the graph builder never sees a dangling reference.
    """
    segment = store._segment_row(conn, pid, ep, seg)
    plan = store.resolve_segment_plan(reg, conn, pid, ep, seg)
    style = reg.style(plan.get("style")) or {}
    style_name = _clean(style.get("name"), _clean(plan.get("style"), "默认画风"))
    mode = str(plan.get("mode") or "ref2va").lower()
    motion = str(plan.get("motion") or "dialogue")
    dialect = "en" if motion in ("action", "high_dynamic") else "zh"
    # 「接上段尾帧」changes which image actually lands in Picture 1 / first_frame;
    # the compiler must describe that input, not the replaced asset.
    cont = continuity.segment_setting(segment)
    cont_target = str(cont.get("target") or "") if cont.get("enabled") else ""
    cont_prev_code = ""
    if cont_target:
        _prev = continuity.previous_segment(conn, segment)
        cont_prev_code = str((_prev or {}).get("code") or "")
    cont_first = cont_target == continuity.TARGET_FIRST_FRAME and mode in ("i2va", "fl2va")
    cont_ref = cont_target == continuity.TARGET_REFERENCE and mode == "ref2va"
    prev_frame_zh = (
        f"上一段 {cont_prev_code} 视频的最后一帧（生成时自动提取）"
        if cont_prev_code else "上一段视频的最后一帧（生成时自动提取）"
    )
    prev_frame_en = (
        "the previous segment's last frame (extracted automatically at generation time)"
    )
    if prompt and prompt.strip():
        text = prompt.strip()
    else:
        assets = _selected_assets(conn, pid)
        env = assets["env"][0] if assets["env"] else None
        # 多角色：环境在最前，其后按名称顺序放角色（与 plan_video_jobs 传参顺序一致）
        chars = assets["char"][:4]
        char = chars[0] if chars else None
        seg_meta = segment.get("meta") if isinstance(segment.get("meta"), dict) else store._json(
            segment.get("meta_json", "{}"), {})
        shot = _clean(seg_meta.get("shot"), "中景")
        camera_val = _clean(seg_meta.get("camera"), "")
        speaker_name = _clean(seg_meta.get("speaker"), "")
        char_subject: dict[str, str] = {}
        char_picture: dict[str, str] = {}
        for _ci, _c in enumerate(chars):
            _num = _ci + (2 if env else 1)
            _cname = _clean(_c.get("name"), f"角色{_ci + 1}")
            char_subject[_cname] = f"<Subject {_num}>"
            char_picture[_cname] = f"<Picture {_num}>"
        scene_name = _clean(env["name"] if env else "", "场景")
        scene_desc = _clean(_first_visual(env), "环境空间与光线方向保持一致")
        char_name = _clean(char["name"] if char else "", "主角")
        char_app = _clean(_first_visual(char), "成年角色，外观与参考图一致")
        pic_lines: list[str] = []
        subj_lines: list[str] = []
        ret_lines: list[str] = []
        char_subj = ""
        env_subj = ""
        lead = ""
        # Effective per-segment video reference order (auto or explicit) for
        # ref2va: build the subject/picture numbering in that exact order so
        # <Picture N> matches what plan_video_jobs uploads.
        explicit_refs: list[dict] = []
        dropped_ref: dict | None = None
        en_explicit_subj: list[str] = []
        en_explicit_ret: list[str] = []
        if mode == "ref2va":
            try:
                from app.core import stages as stages_mod
                resolved_video = stages_mod._video_effective_refs(conn, pid, segment, plan)
            except Exception:  # noqa: BLE001
                resolved_video = {}
            if resolved_video.get("effective"):
                explicit_refs = list(resolved_video["effective"])
            if cont_ref:
                # Previous last frame replaces the first reference; the remaining
                # references keep their numbers (2..N), matching plan/execution.
                prev_label = f"上一段 {cont_prev_code} 尾帧" if cont_prev_code else "上一段尾帧"
                synthetic = {
                    "kind": "prev_frame",
                    "name": prev_label,
                    "visual": "上一段选中视频的最后一帧，承接上一段画面构图、人物位置、光线与场景状态",
                }
                dropped_ref = explicit_refs[0] if explicit_refs else None
                explicit_refs = [synthetic] + (explicit_refs[1:] if explicit_refs else [])
        if explicit_refs:
            env_subj = ""
            char_subj = ""
            char_subject = {}
            lead = ""
            pic_lines = []
            subj_lines = []
            ret_lines = []
            first_ref = explicit_refs[0]
            if str(first_ref.get("kind") or "") == "keyframe":
                lead = ("For the target video, at 0.00 seconds into the target video, "
                        "<Picture 1> (from [Shot 1]) is fully referenced.\n")
            for _i, _ref in enumerate(explicit_refs):
                _num = _i + 1
                _tok = f"<Picture {_num}>"
                _subj = f"<Subject {_num}>"
                _kind = str(_ref.get("kind") or "prop")
                _name = _clean(_ref.get("name"), "参考主体")
                _desc = _clean(_ref.get("visual"), "外观与参考图一致")
                if _kind == "prev_frame":
                    pic_lines.append(
                        f"{_tok} 是{prev_frame_zh}，作为最优先参考图，承接上一段画面构图、人物位置、光线与场景状态。"
                    )
                    subj_lines.append(f"{_subj} 是 {_tok} 中的上一段尾帧画面：{_desc}。")
                    ret_lines.append(
                        f"{_tok}（上一段尾帧）：fully_preserved - 承接上一段结尾构图、人物位置、光线与场景状态"
                    )
                    en_explicit_subj.append(
                        f"{_subj} is {prev_frame_en} shown in {_tok}: {_desc}."
                    )
                    en_explicit_subj.append(
                        f"{_tok} is the highest-priority reference: {prev_frame_en}; preserve its "
                        "composition, character placement, light and scene state."
                    )
                    en_explicit_ret.append(
                        f"{_tok} (previous last frame): fully_preserved - continuing composition, "
                        "character placement, light and scene state"
                    )
                elif _kind == "keyframe":
                    pic_lines.append(f"{_tok} 是起始画面/关键帧参考，控制开场构图、人物位置和场景状态。")
                    subj_lines.append(f"{_subj} 是 {_tok} 中的起始画面：{scene_desc}。")
                    ret_lines.append(f"{_tok}（首帧/关键帧）：fully_preserved - 开场构图、人物位置、场景状态")
                    en_explicit_subj.append(f"{_subj} is the starting frame shown in {_tok}: {scene_desc}.")
                    en_explicit_ret.append(f"{_tok} (first frame): fully_preserved - opening composition, character placement and scene state")
                    if not char_subj:
                        char_subj = _subj
                elif _kind == "env":
                    pic_lines.append(f"{_tok} 是环境参考：定义空间布局、光线方向、色彩与氛围。")
                    subj_lines.append(f"{_subj} 是 {_tok} 中的{_name}：{_desc}。")
                    ret_lines.append(f"{_subj}（{_name}）：fully_preserved - 保留布局、材质、光线、天气与色调 [Retention: environment]")
                    ret_lines.append(f"{_tok}（场景）：fully_preserved - 环境参考")
                    en_explicit_subj.append(f"{_subj} is the location shown in {_tok}: {_desc}.")
                    en_explicit_subj.append(f"{_tok} is the environment reference: layout, light direction, colour and mood.")
                    en_explicit_ret.append(f"{_subj} ({_name}): fully_preserved - layout, material, light, weather, colour [Retention: environment]")
                    en_explicit_ret.append(f"{_tok} (environment): fully_preserved - environment reference")
                    if not env_subj:
                        env_subj = _subj
                elif _kind == "char":
                    pic_lines.append(f"{_tok} 是角色多视图参考：正面/侧面/背面与近景，锁定脸、发型、服装、体型。")
                    subj_lines.append(f"{_subj} 是 {_tok} 中的{_name}：{_desc}。")
                    ret_lines.append(f"{_subj}（{_name}）：fully_preserved - 保留脸、发型、服装、体型与材质 [Retention: identity]")
                    ret_lines.append(f"{_tok}（角色）：fully_preserved - 身份参考")
                    en_explicit_subj.append(f"{_subj} is {_name} shown in {_tok}: {_desc}.")
                    en_explicit_subj.append(f"{_tok} is the character reference: face, hair, wardrobe, build.")
                    en_explicit_ret.append(f"{_subj} ({_name}): fully_preserved - face, hair, wardrobe, build, material [Retention: identity]")
                    en_explicit_ret.append(f"{_tok} (character): fully_preserved - identity reference")
                    char_subject[_name] = _subj
                    if not char_subj:
                        char_subj = _subj
                else:
                    pic_lines.append(f"{_tok} 是道具参考：锁定外形、材质、颜色与比例。")
                    subj_lines.append(f"{_subj} 是 {_tok} 中的{_name}：{_desc}。")
                    ret_lines.append(f"{_subj}（{_name}）：fully_preserved - 保留外形、材质、颜色与比例 [Retention: prop]")
                    en_explicit_subj.append(f"{_subj} is the prop shown in {_tok}: {_desc}.")
                    en_explicit_subj.append(f"{_tok} is the prop reference: shape, material, colour and scale.")
                    en_explicit_ret.append(f"{_subj} ({_name}): fully_preserved - shape, material, colour and scale [Retention: prop]")
            if dropped_ref is not None and str(dropped_ref.get("kind") or "") == "char":
                # The replaced character is still visible inside the previous last
                # frame (Picture 1); keep speaker/subject mapping on Subject 1.
                _dropped_name = _clean(dropped_ref.get("name"), "")
                if _dropped_name:
                    char_subject.setdefault(_dropped_name, "<Subject 1>")
                if not char_subj:
                    char_subj = "<Subject 1>"
            if not char_subj and not env_subj:
                char_subj = "<Subject 1>"
        lines = list(dialogue) if dialogue is not None else _dialogue_of(segment)
        title = _clean(segment.get("title"), f"第{seg}段")
        notes = _clean(segment.get("notes"))
        goal = _clean(notes, title)
        dur = float(segment.get("duration_sec") or plan.get("segment_seconds") or 8.0)
        end = round(max(0.5, dur - 0.5), 1)
        aspect = str(plan.get("aspect") or "9:16")

        # ---- reference / subject mapping
        # When ref2va has no asset refs but a selected keyframe, plan_video_jobs
        # passes that keyframe as Picture 1; align the prompt with it.
        kf_ok = False
        kf_id = segment.get("selected_keyframe_id")
        if kf_id:
            kf_row = conn.execute("SELECT image_path, status FROM keyframes WHERE id=?", (kf_id,)).fetchone()
            kf_ok = bool(kf_row and kf_row["status"] != "legacy_missing" and kf_row["image_path"]
                         and Path(kf_row["image_path"]).is_file())
        frame_fallback = (mode == "ref2va" and not env and not char and kf_ok)
        if explicit_refs:
            # Already built above from the saved video reference order.
            pass
        elif mode == "i2va" or frame_fallback:
            if mode == "i2va":
                lead = ("For the target video, at 0.00 seconds into the target video, "
                        "<Picture 1> (from [Shot 1]) is fully referenced.\n")
            pic_lines = [
                (f"<Picture 1> 是{prev_frame_zh}，作为本段首帧参考，承接上一段画面构图、人物位置、光线与场景状态。"
                 if cont_first else
                 "<Picture 1> 是起始画面/首帧参考，控制开场构图、人物位置和场景状态。")
            ]
            subj_lines = [
                f"<Subject 1> 是 <Picture 1> 中的起始画面：{scene_desc}。",
                f"<Subject 2> 是 <Picture 1> 中的{char_name}：{char_app}。",
            ]
            ret_lines = ["<Picture 1>（首帧）：fully_preserved - 开场构图、人物位置、场景状态",
                         f"<Subject 2>（{char_name}）：fully_preserved - 脸、发型、服装、体型"]
            char_subj = "<Subject 2>"
        elif mode == "fl2va":
            lead = ("For the target video, <Picture 1> is the first frame and <Picture 2> is the last frame; "
                    "align both endpoints.\n")
            pic_lines = [
                (f"<Picture 1> 是{prev_frame_zh}，作为首帧参考；<Picture 2> 是本段关键帧，作为尾帧参考；首尾帧构图与人物位置对齐。"
                 if cont_first else
                 "<Picture 1> 是首帧参考；<Picture 2> 是尾帧参考；首尾帧构图与人物位置对齐。")
            ]
            subj_lines = [
                f"<Subject 1> 是 <Picture 1> 中的起始画面：{scene_desc}。",
                f"<Subject 2> 是 <Picture 2> 中的{char_name}：{char_app}。",
            ]
            ret_lines = ["<Picture 1>（首帧）：fully_preserved - 开场构图",
                         "<Picture 2>（尾帧）：fully_preserved - 收束构图",
                         f"<Subject 2>（{char_name}）：fully_preserved - 身份与服装"]
            char_subj = "<Subject 2>"
        elif env and chars:
            pic_lines = ["<Picture 1> 是环境参考：定义空间布局、光线方向、色彩与氛围。"]
            subj_lines = [f"<Subject 1> 是 <Picture 1> 中的{scene_name}：{scene_desc}。"]
            ret_lines = [
                f"<Subject 1>（{scene_name}）：fully_preserved - 保留布局、材质、光线、天气与色调 [Retention: environment]",
            ]
            for _ci, _c in enumerate(chars):
                _num = _ci + 2
                _cname = _clean(_c.get("name"), f"角色{_ci + 1}")
                _cdesc = _clean(_first_visual(_c), "成年角色，外观与参考图一致")
                pic_lines.append(f"<Picture {_num}> 是角色多视图参考：正面/侧面/背面与近景，锁定脸、发型、服装、体型。")
                subj_lines.append(f"<Subject {_num}> 是 <Picture {_num}> 中的{_cname}：{_cdesc}。")
                ret_lines.append(f"<Subject {_num}>（{_cname}）：fully_preserved - 保留脸、发型、服装、体型与材质 [Retention: identity]")
                ret_lines.append(f"<Picture {_num}>（角色）：fully_preserved - 身份参考")
            env_subj, char_subj = "<Subject 1>", "<Subject 2>"
        elif env:
            pic_lines = ["<Picture 1> 是环境参考：定义空间布局、光线方向、色彩与氛围。"]
            subj_lines = [f"<Subject 1> 是 <Picture 1> 中的{scene_name}：{scene_desc}。"]
            ret_lines = [
                f"<Subject 1>（{scene_name}）：fully_preserved - 保留布局、材质、光线、天气与色调 [Retention: environment]",
                "<Picture 1>（场景）：fully_preserved - 环境参考",
            ]
            env_subj = "<Subject 1>"
        elif chars:
            pic_lines = []
            subj_lines = []
            ret_lines = []
            for _ci, _c in enumerate(chars):
                _num = _ci + 1
                _cname = _clean(_c.get("name"), f"角色{_ci + 1}")
                _cdesc = _clean(_first_visual(_c), "成年角色，外观与参考图一致")
                pic_lines.append(f"<Picture {_num}> 是角色多视图参考：正面/侧面/背面与近景，锁定脸、发型、服装、体型。")
                subj_lines.append(f"<Subject {_num}> 是 <Picture {_num}> 中的{_cname}：{_cdesc}。")
                ret_lines.append(f"<Subject {_num}>（{_cname}）：fully_preserved - 保留脸、发型、服装、体型与材质 [Retention: identity]")
                ret_lines.append(f"<Picture {_num}>（角色）：fully_preserved - 身份参考")
            char_subj = "<Subject 1>"
        else:
            subj_lines = [f"<Subject 1> 是{char_name}：{char_app}。"]
            ret_lines = [f"<Subject 1>（{char_name}）：fully_preserved - 身份与服装"]
            char_subj = "<Subject 1>"

        subject_block = "\n".join(subj_lines + pic_lines)
        retention_block = "\n".join(ret_lines)
        action_subject = char_subj or (env_subj or "画面主体")
        speaker_line = ""
        if lines:
            # One voice event per segment; multiple lines from the same speaker
            # stay verbatim inside a single <d> unit (joined with a space).
            joined = " ".join(str(x).strip() for x in lines if str(x).strip())
            rest = round(max(0.3, dur - 0.5 - max(1.0, len(joined) / 4.0 + 1.6)), 1)
            speaker_subject = char_subject.get(speaker_name) or char_subj or "<Subject 1>"
            speaker_line = (f"【开口】0.5 秒，{speaker_subject}：【说话】<d>[中文] {joined}</d>"
                            f"【停止说话】【闭口】{rest} 秒")

        if dialect == "en":
            if explicit_refs:
                en_subj = list(en_explicit_subj)
                en_ret = list(en_explicit_ret)
            elif mode == "i2va" or frame_fallback:
                en_subj = [
                    f"<Subject 1> is the starting frame shown in <Picture 1>: {scene_desc}.",
                    f"<Subject 2> is {char_name} shown in <Picture 1>: {char_app}.",
                    (f"<Picture 1> is {prev_frame_en} as the first frame: opening composition, "
                     "character placement and scene state." if cont_first else
                     "<Picture 1> is the first-frame reference: opening composition, character placement and scene state."),
                ]
                en_ret = [f"<Subject 2> ({char_name}): fully_preserved - face, hair, wardrobe, build",
                          "<Picture 1> (first frame): fully_preserved - opening composition"]
            elif mode == "fl2va":
                en_subj = [
                    f"<Subject 1> is the starting frame shown in <Picture 1>: {scene_desc}.",
                    f"<Subject 2> is {char_name} shown in <Picture 2>: {char_app}.",
                    (f"<Picture 1> is {prev_frame_en}; <Picture 2> is this segment's keyframe as the last frame; "
                     "align both endpoints." if cont_first else
                     "<Picture 1> is the first frame; <Picture 2> is the last frame; align both endpoints."),
                ]
                en_ret = ["<Picture 1> (first frame): fully_preserved - opening composition",
                          "<Picture 2> (last frame): fully_preserved - closing composition",
                          f"<Subject 2> ({char_name}): fully_preserved - identity and wardrobe"]
            elif env and char:
                en_subj = [
                    f"<Subject 1> is the location shown in <Picture 1>: {scene_desc}.",
                    f"<Subject 2> is {char_name} shown in <Picture 2>: {char_app}.",
                    "<Picture 1> is the environment reference: layout, light direction, colour and mood.",
                    "<Picture 2> is the character reference: face, hair, wardrobe, build.",
                ]
                en_ret = [
                    f"<Subject 1> ({scene_name}): fully_preserved - layout, material, light, weather, colour [Retention: environment]",
                    f"<Subject 2> ({char_name}): fully_preserved - face, hair, wardrobe, build, material [Retention: identity]",
                    "<Picture 1> (environment): fully_preserved - environment reference",
                    "<Picture 2> (character): fully_preserved - identity reference",
                ]
            elif env:
                en_subj = [
                    f"<Subject 1> is the location shown in <Picture 1>: {scene_desc}.",
                    "<Picture 1> is the environment reference: layout, light direction, colour and mood.",
                ]
                en_ret = [
                    f"<Subject 1> ({scene_name}): fully_preserved - layout, material, light, weather, colour [Retention: environment]",
                    "<Picture 1> (environment): fully_preserved - environment reference",
                ]
            elif char:
                en_subj = [
                    f"<Subject 1> is {char_name} shown in <Picture 1>: {char_app}.",
                    "<Picture 1> is the character reference: face, hair, wardrobe, build.",
                ]
                en_ret = [
                    f"<Subject 1> ({char_name}): fully_preserved - face, hair, wardrobe, build, material [Retention: identity]",
                    "<Picture 1> (character): fully_preserved - identity reference",
                ]
            else:
                en_subj = [f"<Subject 1> is {char_name}: {char_app}."]
                en_ret = [f"<Subject 1> ({char_name}): fully_preserved - identity and wardrobe"]
            text = (
                (lead or "") + "subject_definitions:\n" + "\n".join(en_subj) + "\n\n"
                "summary:\n"
                f"{dur:g}s, {aspect}, 1 shot, {style_name}; goal: {goal}.\n\n"
                "retention_analysis:\n" + "\n".join(en_ret) + "\n\n"
                "detailed_description:\n"
                f"[Shot 1] 0.0-{end}s, medium shot, fixed camera. {action_subject} is in the frame; "
                f"{goal}." + (f" <d>[中文] {' '.join(str(x).strip() for x in lines if str(x).strip())}</d>" if lines else "") + "\n"
                "The camera stays locked at medium shot for the whole segment.\n\n"
                "overall_soundscape:\n"
                "Room tone, soft cloth movement, light breathing, distant spatial reverb.\n\n"
                "non_diegetic_music:\n"
                "None.\n"
            )
        else:
            text = (
                (lead or "") + "subject_definitions（主体定义）:\n" + subject_block + "\n\n"
                "summary（概述）:\n"
                f"{dur:g} 秒，{aspect}，1 个镜头，{style_name}；本段目标：{goal}。\n\n"
                "retention_analysis（保留分析）:\n" + retention_block + "\n\n"
                "integrated_multimodal_description:\n"
                f"{style_name}。\n"
                f"【Shot 1｜0–{end}秒｜{shot}】\n"
                f"【主体】{action_subject} 位于画面中" + (f"，{env_subj} 作为环境。" if env_subj and char_subj else "。") + "\n"
                f"【动作】{goal}。 {speaker_line}\n"
                + (f"【镜头】{shot}；{camera_val}。\n" if camera_val
                   else f"【镜头】{shot}；机位固定不动，全程保持{shot}，不推不拉不摇不晃。\n")
                + "【入画】承接：无（段首）；起点：静止起始状态。\n\n"
                "overall_soundscape:\n"
                "环境底噪，衣物摩擦，轻微呼吸声，远处空间回响。\n\n"
                "non_diegetic_music:\n"
                "N/A\n"
            )
    lint = lint_prompt(text, plan=plan, dialogue=_dialogue_of(segment, text))
    return {"text": text, "dialect": dialect, "format": mode, "template_id": plan.get("prompt_template"),
            "plan": plan, "lint": lint}


def save_prompt(conn, pid: str, segment: dict, *, text: str, dialect: str = "zh",
                fmt: str = "ref2va", template_id: str | None = None,
                compiler: str = "m3-bridge", actor: str = "owner",
                select: bool = True, auto: bool = False) -> dict:
    seg_id = segment["id"]
    with transaction(conn):
        ver = conn.execute("SELECT COALESCE(MAX(version),0)+1 AS v FROM prompt_versions WHERE segment_id=?",
                           (seg_id,)).fetchone()["v"]
        pv_id = new_id("pv")
        now = now_iso()
        conn.execute(
            "INSERT INTO prompt_versions(id,segment_id,version,format,dialect,template_id,prompt_text,prompt_hash,"
            "compiler,deps_json,rules_version,lint_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (pv_id, seg_id, ver, fmt, dialect, template_id or "", text,
             hashing.short_hash(text), compiler,
             store._dump({"plan_hash": segment.get("_plan_hash"), "auto": auto, "m3_bridge": True}),
             "2.22", store._dump({"bridge": True}), now),
        )
        if select:
            conn.execute("UPDATE segments SET selected_prompt_version=? WHERE id=?", (ver, seg_id))
        store._event(conn, pid, "prompts.compiled", actor=actor,
                     payload={"segment_id": seg_id, "version": ver, "dialect": dialect,
                              "format": fmt, "auto": auto, "prompt_hash": hashing.short_hash(text)})
    return {"id": pv_id, "segment_id": seg_id, "version": ver, "format": fmt, "dialect": dialect,
            "template_id": template_id, "prompt_text": text, "prompt_hash": hashing.short_hash(text),
            "selected": select}


def lint_prompt(text: str, *, plan: dict | None = None, dialogue: list[str] | None = None) -> dict:
    """C20 minimal lint: hard rules that the bridge compiler must satisfy."""
    errors: list[dict] = []
    warns: list[dict] = []
    t = str(text or "")
    if not t.strip():
        errors.append({"code": "C20", "message": "提示词为空", "fix": "编译或填写提示词"})
    for bad in _FORBIDDEN:
        if bad in t:
            errors.append({"code": "C20", "message": f"提示词包含已删除/禁用段落 {bad}", "fix": f"删除 {bad}"})
    tags = _D_TAG_RE.findall(t)
    if len(tags) > 1:
        errors.append({"code": "C20", "message": f"一段只许一处人声，发现 {len(tags)} 个 <d>", "fix": "合并为单个 <d> 对话单元"})
    if tags and not tags[0].strip():
        errors.append({"code": "C20", "message": "<d> 台词为空", "fix": "补台词或删除空标签"})
    if t.count("<d>") != t.count("</d>"):
        errors.append({"code": "C20", "message": "<d> 标签未闭合", "fix": "补齐 </d>"})
    if dialogue:
        for line in dialogue:
            if line and line not in t:
                warns.append({"code": "C20", "message": f"台词未逐字出现：{line[:20]}", "fix": "按剧本逐字写入 <d>"})
    if len(t) > 1500:
        warns.append({"code": "C20", "message": f"单段提示词 {len(t)} 字 > 1500", "fix": "压缩到 1500 字内"})
    mode = str((plan or {}).get("mode") or "")
    if mode in ("ref2va", "i2va") and "<Picture 1>" not in t:
        warns.append({"code": "C20", "message": "缺少 <Picture 1> 引用说明", "fix": "补 Picture 说明行"})
    if "subject_definitions" not in t.lower() and "主体定义" not in t:
        warns.append({"code": "C20", "message": "缺少主体定义段", "fix": "补 subject_definitions"})
    return {"ok": not errors, "errors": errors, "warns": warns,
            "stats": {"chars": len(t), "dialogue_tags": len(tags), "dialect": "en" if "[Shot" in t else "zh"}}


def compile_for_segment(reg: Registry, conn, pid: str, ep: int, seg: int, *,
                        prompt: str | None = None, dialogue: list[str] | None = None,
                        force: bool = False, actor: str = "owner", auto: bool = False) -> dict:
    segment = store._segment_row(conn, pid, ep, seg)
    if not force and not prompt:
        cur = conn.execute("SELECT * FROM prompt_versions WHERE segment_id=? ORDER BY version DESC LIMIT 1",
                           (segment["id"],)).fetchone()
        if cur and segment.get("selected_prompt_version"):
            return {"segment_id": segment["id"], "version": cur["version"], "reused": True,
                    "prompt_text": cur["prompt_text"], "prompt_hash": cur["prompt_hash"],
                    "dialect": cur["dialect"], "format": cur["format"], "lint": lint_prompt(cur["prompt_text"])}
    compiled = compile_prompt(reg, conn, pid, ep, seg, prompt=prompt, dialogue=dialogue)
    if not compiled["lint"]["ok"]:
        raise ValidationError("提示词 lint 未通过", errors=compiled["lint"]["errors"], warns=compiled["lint"]["warns"])
    saved = save_prompt(conn, pid, segment, text=compiled["text"], dialect=compiled["dialect"],
                        fmt=compiled["format"], template_id=compiled["template_id"],
                        compiler=("manual" if (prompt or dialogue) else "m3-bridge"), actor=actor, auto=auto)
    saved["reused"] = False
    saved["lint"] = compiled["lint"]
    return saved


def compile_project(reg: Registry, conn, pid: str, *, ep: int | None = None,
                    segs: list[Any] | None = None, force: bool = False,
                    prompts: dict[str, str] | None = None,
                    dialogues: dict[str, list[str]] | None = None,
                    actor: str = "owner", auto: bool = False) -> list[dict]:
    keys = store._all_segment_keys(conn, pid)
    if ep is not None:
        keys = [k for k in keys if k["ep"] == int(ep)]
    if segs:
        wanted = set()
        for s in segs:
            if isinstance(s, dict):
                wanted.add((int(s.get("ep") or ep or 1), int(s.get("seg") or 1)))
            else:
                wanted.add((int(ep or 1), int(s)))
        keys = [k for k in keys if (k["ep"], k["seg"]) in wanted]
    out = []
    prompts = prompts or {}
    dialogues = dialogues or {}
    for k in keys:
        ep_i, seg_i = k["ep"], k["seg"]
        key = f"{ep_i}-{seg_i}"
        seg = store._segment_row(conn, pid, ep_i, seg_i)
        out.append(compile_for_segment(
            reg, conn, pid, ep_i, seg_i,
            prompt=prompts.get(key) or prompts.get(seg["code"]),
            dialogue=dialogues.get(key) or dialogues.get(seg["code"]),
            force=force or bool(prompts.get(key)), actor=actor, auto=auto,
        ))
    return out


__all__ = ["compile_prompt", "compile_for_segment", "compile_project", "save_prompt", "lint_prompt"]
