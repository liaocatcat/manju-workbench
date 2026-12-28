"""Skills & experience library: indexing, notes, and full file-backed CRUD."""
from __future__ import annotations

from pathlib import Path


# --------------------------------------------------------------------- helpers
def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _seed(st, monkeypatch, tmp_path):
    # DSH skills root (override so tests never depend on real user skills).
    dsh = tmp_path / "dsh-skills"
    _write(
        dsh / "fight-king" / "SKILL.md",
        "---\nname: fight-king\ndescription: 高速动作打斗提示词\nversion: 0.5.5\ntags: 动作,MMA\n---\n\n# Fight King\n\n正文内容。\n",
    )
    _write(
        dsh / "manju-workbench" / "SKILL.md",
        "---\nname: manju-workbench\ndescription: |\n  漫剧工坊操作说明\n  第二行说明\n---\n\n# Workbench\n\n操作正文。\n",
    )
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))

    # Curated reference pack next to home: home/../references.
    ref = st.home / "references"
    _write(ref / "rules" / "风格驾驭总纲.md", "# 风格驾驭总纲\n\n选画风与引擎。\n")
    _write(
        ref / "minimax-h3-格斗之王" / "SKILL.md",
        "---\nname: 格斗之王\ndescription: 写实 MMA\n---\n\n# 格斗之王\n\n动作导演正文。\n",
    )

    # Platform docs.
    _write(st.home / "docs" / "batch-operations.md", "# 批量操作\n\n平台批量说明。\n")
    return dsh, ref


def _items(client, **params):
    r = client.get("/api/knowledge", params=params)
    assert r.status_code == 200, r.text
    return r.json()["data"]["items"]


def _entry(client, title):
    hits = [e for e in _items(client) if e["title"] == title]
    assert len(hits) == 1, f"expected one entry titled {title!r}, got {len(hits)}"
    return hits[0]


def _create(client, **body):
    r = client.post("/api/knowledge/entries", json=body)
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _backups_glob(st, rootkey, rel):
    return sorted((st.home / "data" / "knowledge_backups").glob(f"*/{rootkey}/{rel}"))


def _trash_root(st):
    return st.home / "data" / "knowledge_trash"


# --------------------------------------------------------------- index + notes
def test_knowledge_index_filters_and_notes_crud(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    _seed(st, monkeypatch, tmp_path)

    r = client.get("/api/knowledge")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    by_kind = {e["kind"] for e in data["items"]}
    assert {"skill", "spec", "doc"} <= by_kind
    assert data["counts"]["skill"] == 3
    assert data["counts"]["spec"] >= 1 and data["counts"]["doc"] == 1
    assert all("content" not in e for e in data["items"])
    assert all(e["editable"] is True for e in data["items"])
    bench = next(e for e in data["items"] if e["title"] == "manju-workbench")
    assert "漫剧工坊操作说明" in bench["description"]
    assert "第二行说明" in bench["description"]
    assert bench["excerpt"] != "|"

    # Search hits content/description, filter by kind & source.
    r = client.get("/api/knowledge", params={"q": "MMA"})
    assert r.status_code == 200
    titles = {e["title"] for e in r.json()["data"]["items"]}
    assert "fight-king" in titles
    r = client.get("/api/knowledge", params={"kind": "skill"})
    assert all(e["kind"] == "skill" for e in r.json()["data"]["items"])
    r = client.get("/api/knowledge", params={"source": "平台文档"})
    assert [e["title"] for e in r.json()["data"]["items"]] == ["批量操作"]

    # Detail returns full markdown + metadata; file-backed entries are now editable too.
    kid = next(e["id"] for e in data["items"] if e["title"] == "fight-king")
    r = client.get(f"/api/knowledge/{kid}")
    assert r.status_code == 200, r.text
    detail = r.json()["data"]
    assert "正文内容" in detail["content"] and detail["editable"] is True
    assert detail["note_id"] is None and detail["path"] and detail["path"].endswith("SKILL.md")
    assert detail["tags"] and any("动作" in t for t in detail["tags"])
    assert client.get("/api/knowledge/nope").status_code == 404

    # Create a user experience note (legacy notes API preserved).
    r = client.post("/api/knowledge/notes", json={
        "title": "Tela 服务常驻经验",
        "category": "踩坑",
        "tags": ["tela", "性能"],
        "content": "先启动 tela serve，再批量出片，避免冷启动。",
        "pinned": True,
    })
    assert r.status_code == 201, r.text
    note = r.json()["data"]
    assert note["kind"] == "note" and note["editable"] is True and note["pinned"] is True
    nid = note["note_id"]
    assert note["id"] == f"note-{nid}"

    r = client.get("/api/knowledge", params={"kind": "note"})
    assert r.json()["data"]["total"] == 1
    assert r.json()["data"]["items"][0]["title"] == "Tela 服务常驻经验"
    assert r.json()["data"]["items"][0]["pinned"] is True

    # Edit + delete through the legacy notes API.
    r = client.patch(f"/api/knowledge/notes/{nid}", json={
        "title": "Tela 服务常驻经验（更新）", "content": "补充：--start-free 与 idle unload。",
        "pinned": False,
    })
    assert r.status_code == 200, r.text
    edited = r.json()["data"]
    assert edited["title"] == "Tela 服务常驻经验（更新）" and "start-free" in edited["content"]
    assert edited["pinned"] is False
    r = client.delete(f"/api/knowledge/notes/{nid}")
    assert r.status_code == 200, r.text
    assert client.get(f"/api/knowledge/note-{nid}").status_code == 404
    assert client.get("/api/knowledge", params={"kind": "note"}).json()["data"]["total"] == 0

    # Validation.
    assert client.post("/api/knowledge/notes", json={"title": "", "content": "x"}).status_code == 422
    assert client.post("/api/knowledge/notes", json={"title": "x", "content": "  "}).status_code == 422


def test_frontmatter_scalar_unquoting_and_block_scalars(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    _write(
        dsh / "quoted" / "SKILL.md",
        "---\n"
        'name: "引号技能"\n'
        "description: '单引号 ''描述'''\n"
        'tags: "动作, MMA"\n'
        "version: 1.2.3\n"
        "---\n\n# Quoted\n\n正文。\n",
    )
    _write(
        dsh / "block" / "SKILL.md",
        "---\n"
        "name: 块技能\n"
        "description: |\n"
        "  第一行\n"
        "  第二行\n"
        "  第三行\n"
        "category: 自定义分类\n"
        "---\n\n# Block\n\n块正文。\n",
    )
    quoted = _entry(client, "引号技能")
    detail = client.get(f"/api/knowledge/{quoted['id']}").json()["data"]
    assert detail["title"] == "引号技能"
    assert detail["description"] == "单引号 '描述'"
    assert {"动作", "MMA", "v1.2.3"} <= set(detail["tags"])
    assert detail["kind"] == "skill" and detail["editable"] is True

    block = _entry(client, "块技能")
    bdetail = client.get(f"/api/knowledge/{block['id']}").json()["data"]
    assert bdetail["description"] == "第一行\n第二行\n第三行"
    assert bdetail["category"] == "自定义分类"


# ------------------------------------------------------------------- file edit
def test_file_edit_preserves_frontmatter_and_backs_up(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    raw = (
        "---\n"
        "name: fight-king\n"
        "description: 原文描述\n"
        "version: 0.5.5\n"
        "tags: 动作,MMA\n"
        "meta:\n"
        "  nested:\n"
        "    deep: keep-me\n"
        "# 注释保留\n"
        "custom_keep: 原样保留\n"
        "---\n"
        "\n# Fight King\n\n原始正文。\n"
    )
    path = _write(dsh / "fight-king" / "SKILL.md", raw)
    entry = _entry(client, "fight-king")
    kid = entry["id"]
    assert kid == "skill-fight-king" and entry["editable"] is True

    # Edit metadata + body in one go.
    r = client.patch(f"/api/knowledge/entries/{kid}", json={
        "title": "格斗之王",
        "description": "新描述",
        "category": "动作",
        "tags": ["动作", "MMA"],
        "content": "# 新标题\n\n新的正文。\n",
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["id"] == kid and data["title"] == "格斗之王"
    assert data["description"] == "新描述" and data["category"] == "动作"
    assert {"动作", "MMA", "v0.5.5"} <= set(data["tags"])
    assert data["content"] == "# 新标题\n\n新的正文。\n"
    assert data["editable"] is True

    edited = _read(path)
    assert edited.startswith("---\n")
    # Updated top-level keys; unknown keys / nested fields / comments preserved verbatim.
    # Skill `name` (DSH id) stays stable; the editable title goes to `display_name`.
    assert "name: fight-king\n" in edited
    assert "display_name: 格斗之王\n" in edited
    assert "description: 新描述\n" in edited
    assert "version: 0.5.5\n" in edited
    assert "tags: 动作, MMA\n" in edited
    assert "category: 动作\n" in edited
    assert "meta:\n  nested:\n    deep: keep-me\n" in edited
    assert "# 注释保留\n" in edited
    assert "custom_keep: 原样保留\n" in edited
    # Body replaced, normalized trailing newline.
    assert edited.endswith("---\n# 新标题\n\n新的正文。\n")

    # Original file backed up before the write.
    backups = _backups_glob(st, "dsh-skills", "fight-king/SKILL.md")
    assert len(backups) == 1 and _read(backups[0]) == raw

    # Metadata-only edit keeps the body bytes exactly.
    r = client.patch(f"/api/knowledge/entries/{kid}", json={"description": "再改描述"})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["description"] == "再改描述"
    edited2 = _read(path)
    assert edited2.endswith("\n# 新标题\n\n新的正文。\n")
    assert "description: 再改描述\n" in edited2
    assert "custom_keep: 原样保留\n" in edited2
    assert len(_backups_glob(st, "dsh-skills", "fight-king/SKILL.md")) == 2

    # Echoing back the current content is a no-op (no rewrite, no new backup).
    r = client.patch(f"/api/knowledge/entries/{kid}", json={"content": "# 新标题\n\n新的正文。\n"})
    assert r.status_code == 200, r.text
    assert _read(path) == edited2
    assert len(_backups_glob(st, "dsh-skills", "fight-king/SKILL.md")) == 2

    # Duplicate body rejection when creating new files; notes may still repeat content.
    r = client.post("/api/knowledge/entries", json={
        "kind": "doc", "title": "重复文档", "content": "# 新标题\n\n新的正文。\n",
    })
    assert r.status_code == 422 and "重复" in r.json()["error"]["message"]


def test_file_edit_syncs_duplicate_bodies(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    ref = st.home / "references"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    body = "# Twin\n\n共同正文。\n"
    p_dsh = _write(
        dsh / "alpha" / "SKILL.md",
        "---\nname: Alpha\ndescription: DSH 版本\n---\n\n" + body,
    )
    p_ref = _write(
        ref / "twin" / "SKILL.md",
        "---\nname: Twin 08\ndescription: 08 版本\n---\n\n" + body,
    )
    # Only the first-scanned copy is visible; both are file-backed.
    visible = [e for e in _items(client) if "共同正文" in (e.get("excerpt") or "") or e["title"] == "Alpha"]
    assert [e["title"] for e in visible] == ["Alpha"]
    kid = visible[0]["id"]

    r = client.patch(f"/api/knowledge/entries/{kid}", json={
        "title": "统一标题",
        "content": "# Twin\n\n同步后的正文。\n",
    })
    assert r.status_code == 200, r.text
    assert r.json()["data"]["title"] == "统一标题"
    assert r.json()["data"]["content"] == "# Twin\n\n同步后的正文。\n"
    for p in (p_dsh, p_ref):
        text = _read(p)
        assert "同步后的正文。" in text and "共同正文。" not in text
        assert "display_name: 统一标题\n" in text
    assert "name: Alpha\n" in _read(p_dsh)
    assert "name: Twin 08\n" in _read(p_ref)
    # Both copies backed up, none left hidden/stale.
    assert _backups_glob(st, "dsh-skills", "alpha/SKILL.md")
    assert _backups_glob(st, "ref", "twin/SKILL.md")
    from app.api.routes_knowledge import _scan_readonly, knowledge_refs

    copies = _scan_readonly(st, dedupe=False)
    assert len(copies) == 2 and all("同步后的正文" in c["content"] for c in copies)
    refs = knowledge_refs(st, [kid])
    assert refs and "同步后的正文" in refs[0]["content"]


def test_patch_file_without_frontmatter_and_validation(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    plain = _write(st.home / "docs" / "plain.md", "# Plain Doc\n\n无前置正文。\n")
    entry = _entry(client, "Plain Doc")
    kid = entry["id"]
    assert entry["kind"] == "doc" and entry["category"] == "平台"

    # No-op patch leaves the file (and no backup) untouched.
    r = client.patch(f"/api/knowledge/entries/{kid}", json={"title": "Plain Doc", "category": "平台"})
    assert r.status_code == 200, r.text
    assert _read(plain) == "# Plain Doc\n\n无前置正文。\n"
    assert not _backups_glob(st, "docs", "plain.md")

    # Metadata edit on a file without frontmatter adds a minimal block only.
    r = client.patch(f"/api/knowledge/entries/{kid}", json={"title": "改名文档"})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["title"] == "改名文档"
    assert _read(plain) == "---\nname: 改名文档\n---\n\n# Plain Doc\n\n无前置正文。\n"

    # Content-only edit keeps the frontmatter block and replaces the body.
    r = client.patch(f"/api/knowledge/entries/{kid}", json={"content": "# Plain Doc\n\n修改后。\n"})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["content"] == "# Plain Doc\n\n修改后。\n"
    assert _read(plain) == "---\nname: 改名文档\n---\n# Plain Doc\n\n修改后。\n"

    # Validation errors are 422, unknown ids 404.
    assert client.patch(f"/api/knowledge/entries/{kid}", json={"title": ""}).status_code == 422
    assert client.patch(f"/api/knowledge/entries/{kid}", json={"content": "   "}).status_code == 422
    assert client.patch(f"/api/knowledge/entries/{kid}", json={"category": ""}).status_code == 422
    assert client.patch(f"/api/knowledge/entries/{kid}", json={"description": "x" * 1001}).status_code == 422
    assert client.patch("/api/knowledge/entries/skill-nope", json={"title": "x"}).status_code == 404
    assert client.patch(f"/api/knowledge/entries/{kid}", json={"title": "改名文档"}).status_code == 200

    # Path guard: only files under the three known roots are editable.
    from app.api.routes_knowledge import _locate_file

    assert _locate_file(st, st.home / "data" / "x.md") is None
    assert _locate_file(st, dsh / ".." / "escape.md") is None
    assert _locate_file(st, dsh / "skill" / "SKILL.md") is not None
    assert _locate_file(st, plain) is not None


# ----------------------------------------------------------------- file delete
def test_file_delete_requires_confirm_and_moves_to_trash(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh, ref = _seed(st, monkeypatch, tmp_path)
    skill_dir = dsh / "fight-king"
    sibling = _write(skill_dir / "extra.md", "# 附加\n\n同目录资料。\n")
    skill = _entry(client, "fight-king")
    spec = _entry(client, "风格驾驭总纲")

    # File-backed delete requires ?confirm=true.
    r = client.delete(f"/api/knowledge/entries/{skill['id']}")
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_VALIDATION"
    assert (skill_dir / "SKILL.md").is_file()

    r = client.delete(f"/api/knowledge/entries/{skill['id']}", params={"confirm": "true"})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["id"] == skill["id"] and out["deleted"] is True
    assert out["kind"] == "skill" and out["status"] == "deleted"
    assert len(out["moved_to"]) == 1
    # Entire skill directory moved (SKILL.md + sibling), trash keeps the structure.
    assert not skill_dir.exists() and not sibling.exists()
    trashed = Path(out["moved_to"][0])
    assert trashed.is_dir() and (trashed / "SKILL.md").is_file() and (trashed / "extra.md").is_file()
    assert trashed.parent.name == "dsh-skills" and trashed.parent.parent.parent == _trash_root(st)
    assert client.get(f"/api/knowledge/{skill['id']}").status_code == 404
    # Missing / already-gone file id is still idempotent success.
    again = client.delete(f"/api/knowledge/entries/{skill['id']}", params={"confirm": "true"})
    assert again.status_code == 200, again.text
    assert again.json()["data"]["moved_to"] == [] and again.json()["data"]["status"] == "skipped"

    # A single .md (08 spec) moves alone; its parent directory stays.
    r = client.delete(f"/api/knowledge/entries/{spec['id']}", params={"confirm": "true"})
    assert r.status_code == 200, r.text
    sout = r.json()["data"]
    assert sout["kind"] == "spec" and len(sout["moved_to"]) == 1
    assert not (ref / "rules" / "风格驾驭总纲.md").exists()
    assert (ref / "rules").is_dir()
    moved_file = Path(sout["moved_to"][0])
    assert moved_file.is_file() and moved_file.parent.name == "rules"

    # Notes delete without confirmation and report a skipped result when repeated.
    note = _create(client, title="可删经验", content="经验正文。", tags=["t"], pinned=True)
    r = client.delete(f"/api/knowledge/entries/{note['id']}")
    assert r.status_code == 200, r.text
    nout = r.json()["data"]
    assert nout["deleted"] is True and nout["kind"] == "note" and nout["moved_to"] == []
    assert nout["status"] == "deleted"
    assert client.get(f"/api/knowledge/{note['id']}").status_code == 404
    r = client.delete(f"/api/knowledge/entries/{note['id']}")
    assert r.status_code == 200 and r.json()["data"]["status"] == "skipped"
    # Missing file id still needs confirm, and succeeds idempotently with confirm.
    assert client.delete("/api/knowledge/entries/skill-missing").status_code == 422
    r = client.delete("/api/knowledge/entries/skill-missing", params={"confirm": "true"})
    assert r.status_code == 200 and r.json()["data"]["status"] == "skipped"
    # Confirm via JSON body is accepted as well.
    body_resp = client.request("DELETE", "/api/knowledge/entries/ref-missing", json={"confirm": True})
    assert body_resp.status_code == 200 and body_resp.json()["data"]["status"] == "skipped"


def test_file_delete_syncs_duplicate_bodies(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    ref = st.home / "references"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    body = "# Dup\n\n重复正文。\n"
    p_dsh = _write(dsh / "dup-dsh" / "SKILL.md", "---\nname: Dup DSH\n---\n\n" + body)
    p_ref = _write(ref / "dup-08" / "SKILL.md", "---\nname: Dup 08\n---\n\n" + body)
    _write(st.home / "docs" / "unrelated.md", "# Unrelated\n\n无关正文。\n")
    kid = _entry(client, "Dup DSH")["id"]

    assert client.delete(f"/api/knowledge/entries/{kid}").status_code == 422
    r = client.delete(f"/api/knowledge/entries/{kid}", params={"confirm": "true"})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["status"] == "deleted" and len(out["moved_to"]) == 2
    assert not p_dsh.exists() and not p_dsh.parent.exists()
    assert not p_ref.exists() and not p_ref.parent.exists()
    trash = _trash_root(st)
    assert any(p.name == "dup-dsh" and p.is_dir() for p in trash.glob("*/*/dup-dsh"))
    assert any(p.name == "dup-08" and p.is_dir() for p in trash.glob("*/*/dup-08"))
    # Unrelated file untouched.
    assert (st.home / "docs" / "unrelated.md").is_file()


# -------------------------------------------------------------------- create
def test_create_entries_all_kinds_and_collisions(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    ref = st.home / "references"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))

    # note (kind default) through the unified endpoint.
    note = _create(client, title="统一新建经验", content="经验正文。", category="经验", tags=["t1"], pinned=True)
    assert note["kind"] == "note" and note["editable"] is True and note["pinned"] is True
    assert note["note_id"] and note["id"] == f"note-{note['note_id']}"

    # skill -> <dsh_root>/<slug>/SKILL.md (Chinese title falls back to skill-<timestamp>).
    # `name` is the ASCII DSH skill id (matches slug); human title is `display_name`.
    skill = _create(
        client, kind="skill", title="我的新技能", content="# 我的新技能\n\n技能正文。",
        description="技能描述", tags=["动作"], category="动作",
    )
    assert skill["kind"] == "skill" and skill["editable"] is True
    spath = Path(skill["path"])
    assert spath == dsh / spath.parent.name / "SKILL.md"
    assert spath.name == "SKILL.md" and spath.is_file()
    assert spath.parent.name.startswith("skill-")
    sraw = _read(spath)
    assert f"name: {spath.parent.name}\n" in sraw
    assert "display_name: 我的新技能\n" in sraw and "description: 技能描述\n" in sraw
    assert "tags: 动作\n" in sraw and "category: 动作\n" in sraw
    assert skill["title"] == "我的新技能" and skill["description"] == "技能描述"
    assert skill["tags"] == ["动作"] and skill["category"] == "动作"

    # spec -> <08 root>/<safe category>/<slug>.md with kind + category frontmatter.
    spec = _create(
        client, kind="spec", title="我的规范", content="# 我的规范\n\n规范正文。",
        category="规则", slug="my-spec", tags=["规则"],
    )
    assert spec["kind"] == "spec" and spec["category"] == "规则"
    assert Path(spec["path"]) == ref / "规则" / "my-spec.md"
    sraw = _read(ref / "规则" / "my-spec.md")
    assert "kind: spec\n" in sraw and "category: 规则\n" in sraw and "name: 我的规范\n" in sraw
    assert "description: 我的规范 规范正文。" in sraw  # derived from plain body
    assert "tags: 规则\n" in sraw
    # Second explicit slug collides -> -2 suffix.
    spec2 = _create(client, kind="spec", title="我的规范2", content="# 我的规范2\n\n第二份。", category="规则", slug="my-spec")
    assert Path(spec2["path"]) == ref / "规则" / "my-spec-2.md"

    # reference -> <08 root>/<category>/<slug>.md, default category "参考".
    reference = _create(client, kind="reference", title="我的参考", content="# 我的参考\n\n参考正文。")
    assert reference["kind"] == "reference" and reference["category"] == "参考"
    rpath = Path(reference["path"])
    assert rpath.parent == ref / "参考" and rpath.name.startswith("reference-")
    assert "kind: reference\n" in _read(rpath)

    # doc -> <docs root>/<slug>.md with frontmatter name/category/tags/description.
    doc = _create(
        client, kind="doc", title="My Ops Doc", content="# My Ops Doc\n\n平台文档正文。",
        category="运维", tags=["ops"], description="运维说明",
    )
    assert doc["kind"] == "doc" and doc["category"] == "运维"
    assert Path(doc["path"]) == st.home / "docs" / "my-ops-doc.md"
    draw = _read(st.home / "docs" / "my-ops-doc.md")
    assert "name: My Ops Doc\n" in draw and "category: 运维\n" in draw
    assert "tags: ops\n" in draw and "description: 运维说明\n" in draw
    # Same explicit slug -> -2 collision for docs as well.
    doc2 = _create(client, kind="doc", title="Other", content="# Other\n\n另一份。", slug="my-ops-doc")
    assert Path(doc2["path"]).name == "my-ops-doc-2.md"

    # All created entries show up in the list with the expected kinds.
    items = _items(client)
    kinds = {e["title"]: e["kind"] for e in items}
    assert kinds["统一新建经验"] == "note"
    assert kinds["我的新技能"] == "skill"
    assert kinds["我的规范"] == "spec"
    assert kinds["我的参考"] == "reference"
    assert kinds["My Ops Doc"] == "doc"

    # Duplicate body (against any file-backed copy) is rejected; notes may repeat it.
    r = client.post("/api/knowledge/entries", json={"kind": "doc", "title": "重复", "content": "# My Ops Doc\n\n平台文档正文。"})
    assert r.status_code == 422 and "重复" in r.json()["error"]["message"]
    ok_note = _create(client, title="同正文经验", content="# My Ops Doc\n\n平台文档正文。")
    assert ok_note["kind"] == "note"

    # Validation.
    assert client.post("/api/knowledge/entries", json={"kind": "weird", "title": "x", "content": "y"}).status_code == 422
    assert client.post("/api/knowledge/entries", json={"kind": "doc", "title": "", "content": "y"}).status_code == 422
    assert client.post("/api/knowledge/entries", json={"kind": "doc", "title": "x", "content": "  "}).status_code == 422
    assert client.post("/api/knowledge/entries", json={"kind": "doc", "title": "x", "content": "y", "slug": "../evil"}).status_code == 422
    assert client.post("/api/knowledge/entries", json={"kind": "doc", "title": "x", "content": "y", "slug": "中文"}).status_code == 422
    assert client.post("/api/knowledge/entries", json={"kind": "spec", "title": "x", "content": "y", "category": "x" * 81}).status_code == 422
    # Category traversal is sanitised into a safe single directory name.
    dotted = _create(client, kind="spec", title="越界分类", content="# 越界分类\n\n正文。", category="../../evil")
    assert Path(dotted["path"]).parent.parent == ref
    assert Path(dotted["path"]).parent.name == "evil"


# --------------------------------------------------------------------- patch
def test_patch_note_via_unified_endpoint_and_noop(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    _seed(st, monkeypatch, tmp_path)
    note = _create(client, title="统一经验", content="原始内容。", category="经验", tags=["a"], pinned=False)
    kid = note["id"]

    # No-op patch returns the entry unchanged.
    assert client.patch(f"/api/knowledge/entries/{kid}", json={}).status_code == 200

    r = client.patch(f"/api/knowledge/entries/{kid}", json={
        "title": "统一经验（改）", "content": "更新内容。", "category": "踩坑",
        "tags": ["a", "b"], "pinned": True,
    })
    assert r.status_code == 200, r.text
    edited = r.json()["data"]
    assert edited["title"] == "统一经验（改）" and edited["content"] == "更新内容。"
    assert edited["category"] == "踩坑" and edited["tags"] == ["a", "b"] and edited["pinned"] is True
    # Legacy note detail endpoint sees the same row.
    nid = note["note_id"]
    legacy = client.get(f"/api/knowledge/note-{nid}").json()["data"]
    assert legacy["title"] == "统一经验（改）" and legacy["pinned"] is True
    assert client.patch(f"/api/knowledge/entries/note-{nid}", json={"title": ""}).status_code == 422
    assert client.patch(f"/api/knowledge/entries/note-missing", json={"title": "x"}).status_code == 404


# --------------------------------------------------------------------- batch
def test_batch_update_notes_and_files(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    _seed(st, monkeypatch, tmp_path)
    note1 = _create(client, title="批量经验1", content="经验1正文。", category="经验", tags=["a", "b"])
    note2 = _create(client, title="批量经验2", content="经验2正文。", category="经验", tags=[])
    doc = _create(client, kind="doc", title="批量文档", content="# 批量文档\n\n文档正文。")
    spec = _create(client, kind="spec", title="批量规范", content="# 批量规范\n\n规范正文。", category="规则", tags=["x"])

    r = client.post("/api/knowledge/batch", json={
        "action": "update",
        "ids": [note1["id"], note1["id"], note2["id"]],
        "fields": {"category": "工具", "add_tags": ["c"], "remove_tags": ["a"], "pinned": True},
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["action"] == "update" and data["ok"] is True and data["total"] == 2
    assert data["failed"] == [] and data["skipped"] == [] and len(data["updated"]) == 2
    by_id = {e["id"]: e for e in data["updated"]}
    assert by_id[note1["id"]]["category"] == "工具"
    assert by_id[note1["id"]]["tags"] == ["b", "c"]
    assert by_id[note1["id"]]["pinned"] is True
    assert by_id[note2["id"]]["tags"] == ["c"]
    notes = {e["title"]: e for e in _items(client, kind="note")}
    assert notes["批量经验1"]["tags"] == ["b", "c"] and notes["批量经验1"]["pinned"] is True

    r = client.post("/api/knowledge/batch", json={
        "action": "update",
        "ids": [doc["id"], spec["id"]],
        "fields": {"category": "新分类", "add_tags": ["t1"], "remove_tags": ["x"]},
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["ok"] is True and len(data["updated"]) == 2
    by_id = {e["id"]: e for e in data["updated"]}
    assert by_id[doc["id"]]["category"] == "新分类" and by_id[doc["id"]]["tags"] == ["t1"]
    assert by_id[spec["id"]]["category"] == "新分类" and by_id[spec["id"]]["tags"] == ["t1"]
    # File locations do not move; frontmatter is line-edited in place.
    assert Path(doc["path"]).is_file() and Path(spec["path"]).is_file()
    assert "category: 新分类\n" in _read(Path(doc["path"]))
    assert "tags: t1\n" in _read(Path(doc["path"]))
    assert "kind: spec\n" in _read(Path(spec["path"]))  # unknown/untouched keys preserved
    assert "tags: t1\n" in _read(Path(spec["path"]))

    # pinned-only is a no-op for files -> skipped with a clear reason, not a failure.
    r = client.post("/api/knowledge/batch", json={
        "action": "update", "ids": [doc["id"]], "fields": {"pinned": True, "category": "新分类"},
    })
    assert r.status_code == 200 and r.json()["data"]["ok"] is True
    # pinned only file -> skipped
    r = client.post("/api/knowledge/batch", json={"action": "update", "ids": [doc["id"]], "fields": {"pinned": False}})
    data = r.json()["data"]
    assert data["updated"] == [] and len(data["skipped"]) == 1 and "pinned" in data["skipped"][0]["reason"]

    # Missing id is reported in failed (no silent partial failure); valid ids still update.
    r = client.post("/api/knowledge/batch", json={
        "action": "update", "ids": ["note-missing", note2["id"]], "fields": {"category": "再分类"},
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["ok"] is False and len(data["failed"]) == 1
    assert data["failed"][0]["id"] == "note-missing" and data["failed"][0]["code"] == "E_NOT_FOUND"
    assert len(data["updated"]) == 1 and data["updated"][0]["id"] == note2["id"]

    # Request-level validation.
    assert client.post("/api/knowledge/batch", json={"action": "nope", "ids": [note1["id"]]}).status_code == 422
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": [], "fields": {"category": "x"}}).status_code == 422
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": "x", "fields": {"category": "x"}}).status_code == 422
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": [note1["id"]], "fields": {}}).status_code == 422
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": [note1["id"]], "fields": {"foo": 1}}).status_code == 422
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": [note1["id"]], "fields": {"category": ""}}).status_code == 422
    many = [f"note-{i}" for i in range(201)]
    assert client.post("/api/knowledge/batch", json={"action": "update", "ids": many, "fields": {"category": "x"}}).status_code == 422


def test_batch_update_syncs_duplicate_file_copies(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    ref = st.home / "references"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    body = "# Btwin\n\n批量同步正文。\n"
    p_dsh = _write(dsh / "btwin" / "SKILL.md", "---\nname: BTwin DSH\n---\n\n" + body)
    p_ref = _write(ref / "btwin" / "SKILL.md", "---\nname: BTwin 08\n---\n\n" + body)
    kid = _entry(client, "BTwin DSH")["id"]
    r = client.post("/api/knowledge/batch", json={
        "action": "update", "ids": [kid], "fields": {"category": "同步类", "add_tags": ["sync"]},
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["ok"] is True and len(data["updated"]) == 1
    for p in (p_dsh, p_ref):
        text = _read(p)
        assert "category: 同步类\n" in text and "tags: sync\n" in text


def test_batch_delete(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    dsh = tmp_path / "dsh-skills"
    ref = st.home / "references"
    monkeypatch.setenv("MANJU_DSH_SKILLS_DIR", str(dsh))
    note = _create(client, title="批量删除经验", content="经验正文。")
    body = "# Bdel\n\n批量删除正文。\n"
    p_dsh = _write(dsh / "bdel" / "SKILL.md", "---\nname: BDel DSH\n---\n\n" + body)
    p_ref = _write(ref / "bdel" / "SKILL.md", "---\nname: BDel 08\n---\n\n" + body)
    skill_id = _entry(client, "BDel DSH")["id"]
    spec = _create(client, kind="spec", title="独立规范", content="# 独立规范\n\n规范正文。", category="规则")

    # Any file-backed id requires confirm=true.
    r = client.post("/api/knowledge/batch", json={"action": "delete", "ids": [note["id"], skill_id]})
    assert r.status_code == 422, r.text
    assert "confirm" in r.json()["error"]["message"] or "确认" in r.json()["error"]["message"]
    assert (p_dsh).is_file() and client.get(f"/api/knowledge/{note['id']}").status_code == 200

    # Note-only batch delete needs no confirm.
    r = client.post("/api/knowledge/batch", json={"action": "delete", "ids": [note["id"]]})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["ok"] is True and len(data["deleted"]) == 1 and data["deleted"][0]["kind"] == "note"
    assert client.get(f"/api/knowledge/{note['id']}").status_code == 404

    # Confirmed delete: twins move together, missing ids are skipped (not silent, not failed).
    r = client.post("/api/knowledge/batch", json={
        "action": "delete", "ids": [skill_id, "skill-missing", note["id"]], "confirm": True,
    })
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["ok"] is True and data["failed"] == []
    assert len(data["deleted"]) == 1 and len(data["deleted"][0]["moved_to"]) == 2
    assert data["deleted"][0]["id"] == skill_id
    skipped_ids = {x["id"] for x in data["skipped"]}
    assert skipped_ids == {"skill-missing", note["id"]}
    assert not p_dsh.exists() and not p_dsh.parent.exists()
    assert not p_ref.exists() and not p_ref.parent.exists()
    assert any(p.is_dir() for p in _trash_root(st).glob("*/*/bdel"))

    # Single-file batch delete with confirm.
    r = client.post("/api/knowledge/batch", json={"action": "delete", "ids": [spec["id"]], "confirm": True})
    assert r.status_code == 200, r.text
    sdata = r.json()["data"]
    assert sdata["ok"] is True and len(sdata["deleted"]) == 1
    assert not Path(spec["path"]).exists()


# ------------------------------------------------------- knowledge_refs kept
def test_knowledge_refs_reflect_edits_and_deletes(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    _seed(st, monkeypatch, tmp_path)
    from app.api.routes_knowledge import knowledge_refs

    note = _create(client, title="引用经验", content="旧的引用正文。")
    refs = knowledge_refs(st, [note["id"]])
    assert refs and "旧的引用正文" in refs[0]["content"]
    assert refs[0]["title"] == "引用经验"

    r = client.patch(f"/api/knowledge/entries/{note['id']}", json={
        "title": "引用经验（改）", "content": "新的引用正文。",
    })
    assert r.status_code == 200, r.text
    refs = knowledge_refs(st, [note["id"]])
    assert refs[0]["title"] == "引用经验（改）" and "新的引用正文" in refs[0]["content"]
    assert "旧的引用正文" not in refs[0]["content"]

    doc = _create(client, kind="doc", title="引用文档", content="# 引用文档\n\n文档旧正文。")
    r = client.patch(f"/api/knowledge/entries/{doc['id']}", json={"content": "# 引用文档\n\n文档新正文。"})
    assert r.status_code == 200, r.text
    refs = knowledge_refs(st, [doc["id"]])
    assert "文档新正文" in refs[0]["content"]

    assert client.delete(f"/api/knowledge/entries/{doc['id']}", params={"confirm": "true"}).status_code == 200
    assert knowledge_refs(st, [doc["id"]]) == []
    assert len(knowledge_refs(st, [note["id"], doc["id"]])) == 1
