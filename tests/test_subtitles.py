"""字幕台 / 悬浮卡片 API 测试（隔离 MANJU_HOME，不触网/不碰 8188）。

覆盖：
* 字幕 GET 默认文档 / PUT / 版本冲突 / 校验；
* 字幕 ops：add/update/delete/split/merge/set_style/replace，逐条校验 + 原子性；
* from-segments：段表 meta.dialogue / 提示词 ``<d>`` 逐字不改写，段内按字数分配，
  段时长优先 clips.duration_sec；
* SRT 导入/导出往返（UTF-8 LF、块间空行、末尾换行、CRLF 归一）；
* 卡片 GET/PUT/ops 与字段校验。

字幕/卡片 router 若尚未由 lead 接入 ``app.main``，测试在 ``/api/{rest:path}``
兜底路由之前插入（与真实 ``include_router`` 挂载等价，参考
``tests/test_workflow_import.py``）。
"""
from __future__ import annotations

import hashlib
import json

import pytest
from fastapi.testclient import TestClient

from app.core.ids import new_id, now_iso
from app.db.conn import connect


# ===========================================================================
# fixtures / helpers
# ===========================================================================
def _build_client(st):
    from app.api.routes_cards import router as cards_router
    from app.api.routes_subtitles import router as subtitles_router
    from app.main import create_app

    app = create_app(st)
    paths = {getattr(r, "path", "") for r in app.router.routes}
    extra = []
    if "/api/projects/{pid}/subtitles" not in paths:
        extra.extend(subtitles_router.routes)
    if "/api/projects/{pid}/cards" not in paths:
        extra.extend(cards_router.routes)
    if extra:
        inserted = False
        for i, route in enumerate(app.router.routes):
            if getattr(route, "path", "") == "/api/{rest:path}":
                app.router.routes[i:i] = extra
                inserted = True
                break
        if not inserted:
            app.router.routes.extend(extra)
    return app


@pytest.fixture()
def api(manju_env):
    st, token = manju_env
    app = _build_client(st)
    with TestClient(app) as client:
        client.headers.update({"X-Manju-Token": token})
        yield client, st


def _new_project(client, *, segs: int = 2, title: str = "字幕测试") -> str:
    r = client.post("/api/projects", json={
        "title": title, "episodes": 1, "segments_per_episode": segs,
    })
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _segments(st, pid: str) -> list[dict]:
    conn = connect(st.db_path)
    try:
        rows = conn.execute(
            "SELECT s.* FROM segments s JOIN episodes e ON e.id=s.episode_id "
            "WHERE s.project_id=? AND e.idx=1 ORDER BY s.idx", (pid,),
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def _set_meta_dialogue(st, seg_id: str, dialogue: list) -> None:
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "UPDATE segments SET meta_json=? WHERE id=?",
                (json.dumps({"dialogue": dialogue}, ensure_ascii=False), seg_id),
            )
    finally:
        conn.close()


def _insert_clip(st, pid: str, seg_id: str, *, duration: float) -> str:
    cid = new_id("c")
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "INSERT INTO clips(id, project_id, segment_id, kind, version, duration_sec, "
                "status, qc_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (cid, pid, seg_id, "single", 1, duration, "selected", "{}", now_iso()),
            )
            conn.execute("UPDATE segments SET selected_clip_id=? WHERE id=?", (cid, seg_id))
    finally:
        conn.close()
    return cid


def _set_prompt(st, seg_id: str, text: str, *, version: int = 1, select: bool = True) -> None:
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "INSERT INTO prompt_versions(id, segment_id, version, format, dialect, prompt_text, "
                "prompt_hash, compiler, deps_json, rules_version, lint_json, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (new_id("pv"), seg_id, version, "ref2va", "zh", text,
                 hashlib.sha256(text.encode("utf-8")).hexdigest(), "test", "{}", "2.22", "{}",
                 now_iso()),
            )
            if select:
                conn.execute("UPDATE segments SET selected_prompt_version=? WHERE id=?",
                             (version, seg_id))
    finally:
        conn.close()


def _sub_url(pid: str, suffix: str = "") -> str:
    return f"/api/projects/{pid}/subtitles{suffix}"


def _cards_url(pid: str, suffix: str = "") -> str:
    return f"/api/projects/{pid}/cards{suffix}"


# ===========================================================================
# subtitles: GET / PUT / version conflict
# ===========================================================================
def test_subtitles_default_put_and_version_conflict(api):
    client, _st = api
    pid = _new_project(client)

    r = client.get(_sub_url(pid))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 0
    doc = data["doc"]
    assert doc["schema_version"] == 1 and doc["ep"] == 1
    assert doc["cues"] == []
    assert doc["style"] == {
        "font": "Microsoft YaHei", "font_size": 48, "color": "#FFFFFF",
        "outline": 2, "outline_color": "#000000", "position": "bottom",
        "margin_v": 80, "alignment": 2,
    }

    payload = {"doc": {
        "cues": [{"id": "cue_1", "start": 0.5, "end": 2.8, "text": "你好", "speaker": "林晚"}],
        "style": {"font_size": 60, "position": "top"},
    }}
    r = client.put(_sub_url(pid), json=payload)
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 1
    assert data["doc"]["ep"] == 1
    assert data["doc"]["style"]["font_size"] == 60
    assert data["doc"]["style"]["position"] == "top"
    assert data["doc"]["style"]["font"] == "Microsoft YaHei"
    assert data["doc"]["cues"][0]["id"] == "cue_1"

    # stale base_version → 409 E_CONFLICT
    r = client.put(_sub_url(pid), json={"doc": payload["doc"], "base_version": 0})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFLICT"

    # GET reflects the stored version
    data = client.get(_sub_url(pid)).json()["data"]
    assert data["version"] == 1 and data["doc"]["cues"][0]["text"] == "你好"

    # PUT validation: duplicate id / end<=start / empty text / negative start / unknown style
    bad_docs = [
        {"cues": [{"id": "x", "start": 0, "end": 1, "text": "a"},
                  {"id": "x", "start": 1, "end": 2, "text": "b"}]},
        {"cues": [{"id": "x", "start": 2, "end": 2, "text": "a"}]},
        {"cues": [{"id": "x", "start": 0, "end": 1, "text": "   "}]},
        {"cues": [{"id": "x", "start": -1, "end": 1, "text": "a"}]},
        {"style": {"bogus": 1}},
    ]
    for bad in bad_docs:
        r = client.put(_sub_url(pid), json={"doc": bad})
        assert r.status_code == 422, (bad, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"
    # failed PUTs did not bump the version
    assert client.get(_sub_url(pid)).json()["data"]["version"] == 1


# ===========================================================================
# subtitles: ops
# ===========================================================================
def test_subtitles_ops_flow_and_atomic_validation(api):
    client, _st = api
    pid = _new_project(client)
    url = _sub_url(pid, "/ops")

    r = client.post(url, json={"ops": [
        {"op": "add_cue", "start": 0, "end": 4, "text": "你好世界"},
        {"op": "add_cue", "start": 4, "end": 8, "text": "再见", "speaker": "陈默"},
    ]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    doc = data["doc"]
    assert data["version"] == 1
    assert [c["text"] for c in doc["cues"]] == ["你好世界", "再见"]
    ids = [c["id"] for c in doc["cues"]]
    assert len(set(ids)) == 2 and set(ids) <= set(data["created_ids"])

    # update speaker (text unchanged)
    r = client.post(url, json={"ops": [
        {"op": "update_cue", "id": ids[0], "patch": {"speaker": "林晚"}},
    ]})
    assert r.status_code == 200, r.text
    doc = r.json()["data"]["doc"]
    assert doc["cues"][0]["speaker"] == "林晚"

    # split first cue at 2s (text "你好世界" → "你好" / "世界")
    r = client.post(url, json={"ops": [{"op": "split_cue", "id": ids[0], "at": 2}]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    doc = data["doc"]
    assert len(doc["cues"]) == 3
    assert [c["text"] for c in doc["cues"]] == ["你好", "世界", "再见"]
    assert doc["cues"][0]["start"] == 0 and doc["cues"][0]["end"] == 2
    assert doc["cues"][1]["start"] == 2 and doc["cues"][1]["end"] == 4
    split_id = doc["cues"][1]["id"]
    assert split_id in data["created_ids"]

    # merge the two split halves → text joined verbatim, start=first / end=last
    r = client.post(url, json={"ops": [
        {"op": "merge_cues", "ids": [ids[0], split_id]},
    ]})
    assert r.status_code == 200, r.text
    doc = r.json()["data"]["doc"]
    assert [c["text"] for c in doc["cues"]] == ["你好世界", "再见"]
    assert doc["cues"][0]["start"] == 0 and doc["cues"][0]["end"] == 4
    assert doc["cues"][0]["id"] == ids[0]

    # update text
    r = client.post(url, json={"ops": [
        {"op": "update_cue", "id": ids[0], "patch": {"text": "你好，世界"}},
    ]})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["doc"]["cues"][0]["text"] == "你好，世界"

    # set_style merges whitelisted fields, keeps the rest
    r = client.post(url, json={"ops": [
        {"op": "set_style", "style": {"font_size": 60, "position": "top",
                                      "outline_color": "#FF0000"}},
    ]})
    assert r.status_code == 200, r.text
    style = r.json()["data"]["doc"]["style"]
    assert style["font_size"] == 60 and style["position"] == "top"
    assert style["outline_color"] == "#FF0000"
    assert style["font"] == "Microsoft YaHei" and style["alignment"] == 2

    # replace_cues: ids generated, sorted by start even if input is reversed
    r = client.post(url, json={"ops": [{"op": "replace_cues", "cues": [
        {"start": 4, "end": 8, "text": "B"},
        {"start": 0, "end": 3, "text": "A"},
    ]}]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    doc = data["doc"]
    assert [c["text"] for c in doc["cues"]] == ["A", "B"]
    assert [c["start"] for c in doc["cues"]] == [0, 4]
    assert len(data["created_ids"]) == 2

    # delete
    first_id = doc["cues"][0]["id"]
    r = client.post(url, json={"ops": [{"op": "delete_cue", "id": first_id}]})
    assert r.status_code == 200, r.text
    assert [c["text"] for c in r.json()["data"]["doc"]["cues"]] == ["B"]

    # ---- atomicity: a valid op followed by an invalid op writes nothing
    before = client.get(_sub_url(pid)).json()["data"]
    r = client.post(url, json={"ops": [
        {"op": "add_cue", "start": 9, "end": 10, "text": "不会写入"},
        {"op": "add_cue", "start": 12, "end": 11, "text": "bad"},
    ]})
    assert r.status_code == 422, r.text
    after = client.get(_sub_url(pid)).json()["data"]
    assert after["version"] == before["version"]
    assert after["doc"] == before["doc"]

    # ---- per-op validation errors
    client.post(url, json={"ops": [{"op": "replace_cues", "cues": [
        {"id": "a", "start": 0, "end": 1, "text": "A"},
        {"id": "b", "start": 1, "end": 2, "text": "B"},
        {"id": "c", "start": 2, "end": 3, "text": "C"},
    ]}]})
    stable_version = client.get(_sub_url(pid)).json()["data"]["version"]
    bad_ops = [
        [{"op": "add_cue", "start": 0, "end": 1, "text": ""}],
        [{"op": "add_cue", "start": -1, "end": 1, "text": "x"}],
        [{"op": "update_cue", "id": "missing", "patch": {"text": "x"}}],
        [{"op": "update_cue", "id": "a", "patch": {"bogus": 1}}],
        [{"op": "split_cue", "id": "a", "at": 0}],
        [{"op": "split_cue", "id": "a", "at": 1}],
        [{"op": "merge_cues", "ids": ["a", "c"]}],
        [{"op": "merge_cues", "ids": ["a"]}],
        [{"op": "set_style", "style": {"bogus": 1}}],
        [{"op": "replace_cues", "cues": [
            {"id": "dup", "start": 0, "end": 1, "text": "A"},
            {"id": "dup", "start": 1, "end": 2, "text": "B"},
        ]}],
        [{"op": "nope"}],
        [],
    ]
    for ops in bad_ops:
        r = client.post(url, json={"ops": ops})
        assert r.status_code == 422, (ops, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"
    # unchanged after all failed ops
    assert client.get(_sub_url(pid)).json()["data"]["version"] == stable_version

    # ops version conflict
    current = client.get(_sub_url(pid)).json()["data"]["version"]
    r = client.post(url, json={"ops": [{"op": "delete_cue", "id": "a"}],
                               "base_version": current - 1})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFLICT"


# ===========================================================================
# subtitles: from-segments
# ===========================================================================
def test_from_segments_verbatim_and_timing(api):
    client, st = api
    pid = _new_project(client, segs=2)
    segs = _segments(st, pid)
    assert len(segs) == 2

    # seg1: meta.dialogue, selected clip measured duration 5.0 (segment default is 8.0)
    _set_meta_dialogue(st, segs[0]["id"], ["第一句台词。", "第二句"])
    _insert_clip(st, pid, segs[0]["id"], duration=5.0)
    # seg2: no clip → segment.duration_sec (8.0); dialogue from prompt <d>
    _set_prompt(st, segs[1]["id"], "镜头描述 <d>[中文]第三句</d> 结束")

    # existing style must survive from-segments
    r = client.post(_sub_url(pid, "/ops"), json={"ops": [
        {"op": "set_style", "style": {"font_size": 60}},
    ]})
    assert r.status_code == 200, r.text

    r = client.post(_sub_url(pid, "/from-segments"), json={"ep": 1})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    doc = data["doc"]
    cues = doc["cues"]
    assert data["count"] == 3
    assert [c["text"] for c in cues] == ["第一句台词。", "第二句", "第三句"]
    assert doc["style"]["font_size"] == 60

    # verbatim: concatenation reproduces the source dialogue exactly
    assert "".join(c["text"] for c in cues) == "第一句台词。第二句第三句"
    assert [c["start"] for c in cues] == sorted(c["start"] for c in cues)
    assert all(c["start"] >= 0 and c["end"] > c["start"] for c in cues)

    # seg1 uses the clip's measured 5.0s, not the segment's 8.0s
    assert cues[0]["end"] <= 5.0 and cues[1]["end"] <= 5.0
    assert cues[0]["start"] < cues[1]["start"]
    # seg2 runs 5.0–13.0
    assert 5.0 <= cues[2]["start"] < cues[2]["end"] <= 13.0

    # from-segments bumps the version and persists
    stored = client.get(_sub_url(pid)).json()["data"]
    assert stored["version"] == data["version"]
    assert [c["text"] for c in stored["doc"]["cues"]] == ["第一句台词。", "第二句", "第三句"]


# ===========================================================================
# subtitles: SRT import/export roundtrip
# ===========================================================================
def test_srt_export_import_roundtrip(api):
    client, _st = api
    pid = _new_project(client)

    r = client.post(_sub_url(pid, "/ops"), json={"ops": [
        {"op": "add_cue", "start": 0.5, "end": 2.8, "text": "你好，世界"},
        {"op": "add_cue", "start": 3.0, "end": 4.5, "text": "第二行"},
    ]})
    assert r.status_code == 200, r.text

    r = client.get(_sub_url(pid, "/export"), params={"ep": 1})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["count"] == 2
    srt = data["srt"]
    expected = (
        "1\n00:00:00,500 --> 00:00:02,800\n你好，世界\n\n"
        "2\n00:00:03,000 --> 00:00:04,500\n第二行\n"
    )
    assert srt == expected
    assert "\r" not in srt and srt.endswith("\n") and "\n\n" in srt
    assert data["cues"][0]["start"] == 0.5 and data["cues"][0]["end"] == 2.8

    # import into ep2: replaces cues, preserves style
    r = client.post(_sub_url(pid, "/ops"), json={"ep": 2, "ops": [
        {"op": "set_style", "style": {"font_size": 66}},
    ]})
    assert r.status_code == 200, r.text
    r = client.post(_sub_url(pid, "/import-srt"), json={"ep": 2, "text": srt})
    assert r.status_code == 200, r.text
    data2 = r.json()["data"]
    assert data2["count"] == 2
    assert [c["text"] for c in data2["doc"]["cues"]] == ["你好，世界", "第二行"]
    assert data2["doc"]["cues"][0]["start"] == 0.5
    assert data2["doc"]["style"]["font_size"] == 66

    # export ep2 is byte-identical to the original SRT
    r = client.get(_sub_url(pid, "/export"), params={"ep": 2})
    assert r.json()["data"]["srt"] == srt

    # strict SRT format (same rules as finish.parse_srt): CRLF / missing trailing
    # newline / missing blank lines / bad timing are all 422, and the target
    # document is untouched.
    before = client.get(_sub_url(pid)).json()["data"]
    bad_texts = [
        "not an srt",
        "",
        srt.replace("\n", "\r\n"),
        srt.rstrip("\n"),
        "1\n00:00:00,500 --> 00:00:01,000\nA\n2\n00:00:01,000 --> 00:00:02,000\nB\n",
        "1\n00:00:01,000 --> 00:00:00,500\nA\n",
    ]
    for text in bad_texts:
        r = client.post(_sub_url(pid, "/import-srt"), json={"ep": 1, "text": text})
        assert r.status_code == 422, (text, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"
    after = client.get(_sub_url(pid)).json()["data"]
    assert after["version"] == before["version"]
    assert after["doc"] == before["doc"]


# ===========================================================================
# cards: GET / PUT / ops / validation
# ===========================================================================
def test_cards_get_ops_and_validation(api):
    client, _st = api
    pid = _new_project(client)

    r = client.get(_cards_url(pid))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 0
    assert data["doc"]["ep"] == 1
    assert data["doc"]["canvas"] == [1088, 1920]
    assert data["doc"]["pad"] == 96
    assert data["doc"]["cards"] == []

    # add_card with defaults
    r = client.post(_cards_url(pid, "/ops"), json={"ops": [
        {"op": "add_card", "text": "林晚\n24岁 · 插画师", "start": 0.5, "end": 3.2},
    ]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 1 and len(data["created_ids"]) == 1
    card = data["doc"]["cards"][0]
    first_id = card["id"]
    assert first_id == data["created_ids"][0]
    assert card["kind"] == "text" and card["title"] == ""
    assert card["text"] == "林晚\n24岁 · 插画师"
    assert card["visible"] is True
    assert card["anchor"] == {"x": 60, "y": 120}
    assert card["size"] == [360, 140]
    assert card["style"] == {
        "font": "Microsoft YaHei", "font_size": 36, "color": "#FFFFFF",
        "background": "rgba(0,0,0,0.55)", "border_radius": 18, "padding": 18,
        "align": "left",
    }
    assert card["fade"] == {"in": 0.25, "out": 0.3}

    # add_card with explicit fields (partial style/fade merge with defaults)
    r = client.post(_cards_url(pid, "/ops"), json={"ops": [
        {"op": "add_card", "kind": "character", "title": "角色名片", "text": "第二张",
         "start": 4, "end": 6, "anchor": {"x": 100, "y": 200}, "size": [300, 120],
         "style": {"font_size": 40, "background": "rgba(0,0,0,0.7)"},
         "fade": {"in": 0.1}, "visible": False},
    ]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    second_id = data["created_ids"][0]
    card2 = data["doc"]["cards"][1]
    assert card2["kind"] == "character" and card2["title"] == "角色名片"
    assert card2["anchor"] == {"x": 100, "y": 200} and card2["size"] == [300, 120]
    assert card2["style"]["font_size"] == 40
    assert card2["style"]["background"] == "rgba(0,0,0,0.7)"
    assert card2["style"]["font"] == "Microsoft YaHei"
    assert card2["fade"] == {"in": 0.1, "out": 0.3}
    assert card2["visible"] is False

    # update_card: text / end / partial style / visible
    r = client.post(_cards_url(pid, "/ops"), json={"ops": [
        {"op": "update_card", "id": first_id, "patch": {
            "text": "新文本", "end": 4.0, "style": {"font_size": 50}, "visible": False,
        }},
    ]})
    assert r.status_code == 200, r.text
    card = r.json()["data"]["doc"]["cards"][0]
    assert card["text"] == "新文本" and card["end"] == 4.0
    assert card["style"]["font_size"] == 50
    assert card["style"]["font"] == "Microsoft YaHei"
    assert card["visible"] is False

    # set_canvas
    r = client.post(_cards_url(pid, "/ops"), json={"ops": [
        {"op": "set_canvas", "canvas": [720, 1280], "pad": 48},
    ]})
    assert r.status_code == 200, r.text
    doc = r.json()["data"]["doc"]
    assert doc["canvas"] == [720, 1280] and doc["pad"] == 48

    # delete_card
    r = client.post(_cards_url(pid, "/ops"), json={"ops": [
        {"op": "delete_card", "id": second_id},
    ]})
    assert r.status_code == 200, r.text
    assert [c["id"] for c in r.json()["data"]["doc"]["cards"]] == [first_id]

    # ---- validation (each op fails atomically, version/doc unchanged)
    before = client.get(_cards_url(pid)).json()["data"]
    bad_ops = [
        [{"op": "add_card", "text": "", "start": 0, "end": 1}],
        [{"op": "add_card", "text": "x", "start": 2, "end": 2}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "anchor": {"x": "a", "y": 1}}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "size": [100, "x"]}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "style": {"bogus": 1}}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "visible": "yes"}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "kind": "bogus"}],
        [{"op": "add_card", "text": "x", "start": 0, "end": 1, "fade": {"in": -1}}],
        [{"op": "update_card", "id": "missing", "patch": {"text": "x"}}],
        [{"op": "update_card", "id": first_id, "patch": {"bogus": 1}}],
        [{"op": "delete_card", "id": "missing"}],
        [{"op": "set_canvas", "canvas": [0, 100]}],
        [{"op": "set_canvas", "pad": -1}],
        [{"op": "set_canvas"}],
        [{"op": "nope"}],
        [],
        # valid + invalid in one batch → nothing written
        [{"op": "add_card", "text": "不会写入", "start": 0, "end": 1},
         {"op": "add_card", "text": "", "start": 0, "end": 1}],
    ]
    for ops in bad_ops:
        r = client.post(_cards_url(pid, "/ops"), json={"ops": ops})
        assert r.status_code == 422, (ops, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"
    after = client.get(_cards_url(pid)).json()["data"]
    assert after["version"] == before["version"]
    assert after["doc"] == before["doc"]


def test_cards_put_and_version_conflict(api):
    client, _st = api
    pid = _new_project(client)

    doc = {
        "canvas": [720, 1280],
        "pad": 48,
        "cards": [{"id": "card_1", "kind": "scene", "title": "场景", "text": "夜色",
                   "start": 0, "end": 1}],
    }
    r = client.put(_cards_url(pid), json={"doc": doc})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["version"] == 1
    assert data["doc"]["canvas"] == [720, 1280]
    assert data["doc"]["cards"][0]["style"]["font"] == "Microsoft YaHei"
    assert data["doc"]["cards"][0]["visible"] is True

    r = client.put(_cards_url(pid), json={"doc": doc, "base_version": 0})
    assert r.status_code == 409, r.text
    assert r.json()["error"]["code"] == "E_CONFLICT"

    for bad in (
        {"cards": [{"id": "c", "text": "x", "start": 2, "end": 1}]},
        {"cards": [{"id": "c", "text": "", "start": 0, "end": 1}]},
        {"canvas": [0, 100]},
        {"pad": -5},
    ):
        r = client.put(_cards_url(pid), json={"doc": bad})
        assert r.status_code == 422, (bad, r.text)
    assert client.get(_cards_url(pid)).json()["data"]["version"] == 1


# ===========================================================================
# misc: unknown project / bad ep
# ===========================================================================
def test_unknown_project_and_bad_ep(api):
    client, _st = api
    assert client.get("/api/projects/p_missing/subtitles").status_code == 404
    assert client.get("/api/projects/p_missing/cards").status_code == 404

    pid = _new_project(client)
    assert client.get(_sub_url(pid), params={"ep": 0}).status_code == 422
    assert client.post(_sub_url(pid, "/ops"), json={
        "ep": 0, "ops": [{"op": "add_cue", "start": 0, "end": 1, "text": "x"}],
    }).status_code == 422
    assert client.get(_cards_url(pid), params={"ep": 0}).status_code == 422
