"""Admin maintenance API: backup/list/download, restore guards, rebuild index, inbox tasks."""
from __future__ import annotations

import json
import os
import sqlite3
import zipfile
from pathlib import Path

from app.core import dsh_bridge, maintenance
from app.core.ids import new_id, now_iso
from app.db.conn import connect


def _new_project(client, title: str) -> str:
    r = client.post("/api/projects", json={
        "title": title, "template": "T-PROJ-25DC-SUSPENSE", "episodes": 1,
        "segments_per_episode": 0,
    })
    assert r.status_code == 201, r.text[:500]
    return r.json()["data"]["project"]["id"]


def _insert_job(st, pid: str, status: str) -> str:
    jid = new_id("j")
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute(
                "INSERT INTO jobs(id, project_id, stage, target_type, target_id, status, created_at) "
                "VALUES (?,?,?,?,?,?,?)",
                (jid, pid, "video", "segment", new_id("s"), status, now_iso()),
            )
    finally:
        conn.close()
    return jid


def _set_job_status(st, jid: str, status: str) -> None:
    conn = connect(st.db_path)
    try:
        with conn:
            conn.execute("UPDATE jobs SET status=?, finished_at=? WHERE id=?", (status, now_iso(), jid))
    finally:
        conn.close()


def _backup(client, **kwargs) -> dict:
    r = client.post("/api/admin/backup", **kwargs)
    assert r.status_code == 200, r.text[:1000]
    body = r.json()
    assert body["ok"] is True
    return body["data"]


def _backup_names(st) -> list[str]:
    return sorted(p.name for p in (st.data_dir / "backups").glob("manju-backup-*.zip"))


def test_backup_create_list_download_and_contents(client, manju_env, tmp_path):
    st, _token = manju_env
    pid = _new_project(client, "备份测试项目")

    # Optional sources should be included when present.
    (st.home / ".env.ps1").write_text("# env marker\n", encoding="utf-8")
    (st.data_dir / "settings.json").write_text(json.dumps({"theme": "dark"}), encoding="utf-8")

    data = _backup(client)
    name = data["name"]
    assert maintenance.BACKUP_RE.fullmatch(name)
    assert data["size_bytes"] > 0
    assert data["created_at"]
    assert Path(data["path"]).is_file()
    assert isinstance(data["entries"], list)

    expected = {
        "backup-meta.json",
        "data/workbench.db",
        "data/settings.json",
        ".env.ps1",
        "registry/models_manual.json",
    }
    assert expected <= set(data["entries"])
    assert any(entry.startswith(f"projects/{pid}/") for entry in data["entries"])

    zip_path = Path(data["path"])
    with zipfile.ZipFile(zip_path) as zf:
        meta = json.loads(zf.read("backup-meta.json").decode("utf-8"))
        assert meta["created_at"]
        assert meta["db_backup"] == "sqlite3 online backup API"
        assert {"data/workbench.db", "projects", "registry",
                "data/settings.json", ".env.ps1"} <= set(meta["files"])
        # The DB inside the ZIP must contain committed WAL rows, not an empty DB.
        (tmp_path / "from-zip.db").write_bytes(zf.read("data/workbench.db"))

    conn = sqlite3.connect(str(tmp_path / "from-zip.db"))
    try:
        row = conn.execute("SELECT COUNT(*) FROM projects WHERE id=?", (pid,)).fetchone()
        assert row[0] == 1
    finally:
        conn.close()

    listed = client.get("/api/admin/backups")
    assert listed.status_code == 200
    listing = listed.json()["data"]
    assert listing["keep"] == 10
    assert listing["total"] == 1
    item = listing["items"][0]
    assert item["name"] == name
    assert item["size_bytes"] == zip_path.stat().st_size
    assert item["created_at"]

    download = client.get(f"/api/admin/backups/{name}")
    assert download.status_code == 200
    assert download.headers["content-type"].startswith("application/zip")
    assert name in download.headers.get("content-disposition", "")
    assert download.content == zip_path.read_bytes()

    # Invalid / missing names never escape the backups directory.
    assert client.get("/api/admin/backups/not-a-backup.txt").status_code == 404
    assert client.get("/api/admin/backups/manju-backup-20990101-000000.zip").status_code == 404


def test_backup_retention_keeps_newest_ten(client, manju_env):
    st, _token = manju_env
    directory = st.data_dir / "backups"
    directory.mkdir(parents=True, exist_ok=True)
    for i in range(10):
        path = directory / f"manju-backup-20200101-0000{i:02d}.zip"
        path.write_bytes(b"old")
        stamp = 1_600_000_000 + i
        os.utime(path, (stamp, stamp))

    created = _backup(client)
    names = _backup_names(st)
    assert len(names) == maintenance.BACKUP_KEEP
    assert created["name"] in names
    assert "manju-backup-20200101-000000.zip" not in names

    listing = client.get("/api/admin/backups").json()["data"]
    assert listing["total"] == 10
    assert listing["keep"] == 10


def test_restore_requires_confirm_and_refuses_busy(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client, "原项目")
    backup_name = _backup(client)["name"]
    count_before = len(_backup_names(st))

    # No confirm -> 409 with a useful impact description, nothing written.
    r = client.post("/api/admin/restore", json={"name": backup_name})
    assert r.status_code == 409, r.text
    err = r.json()["error"]
    assert err["code"] == "E_CONFIRM_REQUIRED"
    details = err["details"]
    assert details["reason"] == "restore_overwrite"
    assert details["safety_backup"] is True
    assert any("projects" in line for line in details["impact"])
    assert len(_backup_names(st)) == count_before
    assert client.get(f"/api/projects/{pid}").status_code == 200

    # Invalid name (traversal) is rejected as validation.
    bad = client.post("/api/admin/restore", json={"name": "../evil.zip", "confirm": True})
    assert bad.status_code == 422
    assert bad.json()["error"]["code"] == "E_VALIDATION"

    # queued job -> E_BUSY, no safety backup, no data changes.
    jid = _insert_job(st, pid, "queued")
    r = client.post("/api/admin/restore", json={"name": backup_name, "confirm": True})
    assert r.status_code == 409, r.text
    err = r.json()["error"]
    assert err["code"] == "E_BUSY"
    assert "jobs" in err["details"]["reasons"]
    assert err["details"]["jobs"]["queued"] >= 1
    assert len(_backup_names(st)) == count_before
    assert client.get(f"/api/projects/{pid}").status_code == 200

    # Clear the job, then a running assistant turn / pending inbox request blocks.
    _set_job_status(st, jid, "cancelled")
    chat = client.post("/api/assistant/chat", json={"message": "正在运行", "wait_ms": 0})
    assert chat.status_code == 200, chat.text
    r = client.post("/api/admin/restore", json={"name": backup_name, "confirm": True})
    assert r.status_code == 409, r.text
    err = r.json()["error"]
    assert err["code"] == "E_BUSY"
    reasons = err["details"]["reasons"]
    assert "assistant" in reasons and "inbox" in reasons
    assert err["details"]["assistant_running"] >= 1
    assert err["details"]["inbox_pending"] >= 1
    assert len(_backup_names(st)) == count_before
    assert client.get(f"/api/projects/{pid}").status_code == 200


def test_restore_success_replaces_db_projects_and_registry(client, manju_env):
    st, _token = manju_env
    pid_before = _new_project(client, "Before")
    backup = _backup(client)
    backup_name = backup["name"]

    # Diverge after the backup: new project, changed DB title, registry marker.
    pid_after = _new_project(client, "After")
    marker = st.registry_dir / "after-restore-marker.txt"
    marker.write_text("should disappear\n", encoding="utf-8")
    patch = client.patch(f"/api/projects/{pid_before}", json={"title": "Before Changed"})
    assert patch.status_code == 200, patch.text

    # Omit name -> newest backup.  This exercise is the one just created.
    r = client.post("/api/admin/restore", json={"confirm": True})
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["restored"] == backup_name
    assert maintenance.BACKUP_RE.fullmatch(data["safety_backup"])
    assert (st.data_dir / "backups" / data["safety_backup"]).is_file()
    assert data["counts"]["projects"] == 1
    assert data["counts"]["jobs"] == 0
    assert data["counts"]["project_files"] >= 1
    assert data["counts"]["registry_files"] >= 1

    projects = client.get("/api/projects").json()["data"]["items"]
    assert {p["id"] for p in projects} == {pid_before}
    assert projects[0]["title"] == "Before"
    assert not marker.exists()
    assert not (st.projects_dir / pid_after).exists()
    assert not list(st.home.glob(".manju-restore-*"))


def test_restore_rejects_zip_slip(client, manju_env):
    st, _token = manju_env
    pid = _new_project(client, "保留项目")
    directory = st.data_dir / "backups"
    directory.mkdir(parents=True, exist_ok=True)
    name = "manju-backup-20200101-000001.zip"
    with zipfile.ZipFile(directory / name, "w") as zf:
        zf.writestr("../evil.txt", "owned")
        zf.writestr("data/workbench.db", b"not-a-db")

    r = client.post("/api/admin/restore", json={"name": name, "confirm": True})
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_BACKUP_INVALID"
    assert not (st.home / "evil.txt").exists()
    assert not (st.home.parent / "evil.txt").exists()
    assert client.get(f"/api/projects/{pid}").status_code == 200
    assert _backup_names(st) == [name]  # no safety backup for a rejected archive
    assert not list(st.home.glob(".manju-restore-*"))


def test_restore_failure_rolls_back_db_and_directories(client, manju_env, monkeypatch):
    st, _token = manju_env
    pid_before = _new_project(client, "Before")
    _backup(client)
    pid_after = _new_project(client, "After")
    marker = st.registry_dir / "keep-on-rollback.txt"
    marker.write_text("keep\n", encoding="utf-8")

    # Fail after DB + directories have been swapped, forcing the rollback path.
    def broken_registry(*_args, **_kwargs):
        raise RuntimeError("simulated registry reload failure")

    monkeypatch.setattr(maintenance, "load_registry", broken_registry)
    r = client.post("/api/admin/restore", json={"confirm": True})
    assert r.status_code == 500, r.text
    err = r.json()["error"]
    assert err["code"] == "E_RESTORE_FAILED"
    assert err["details"]["safety_backup"]

    projects = client.get("/api/projects").json()["data"]["items"]
    assert {p["id"] for p in projects} == {pid_before, pid_after}
    assert marker.exists()
    assert (st.projects_dir / pid_after).exists()
    assert not list(st.home.glob(".manju-restore-*"))


def test_rebuild_index_scans_disk_and_updates_manual(client, manju_env, tmp_path, monkeypatch):
    st, _token = manju_env
    manual_path = st.registry_dir / "models_manual.json"
    raw = json.loads(manual_path.read_text(encoding="utf-8"))
    items = raw.get("items") or raw.get("models")
    target = next(
        item for item in items
        if item.get("file") and "/" not in str(item["file"])
        and item.get("kind") in ("lora", "diffusion_model")
    )
    other = next(
        item for item in items
        if item is not target and item.get("file") and item.get("available") is True
    )

    fake_root = tmp_path / "fake-comfy"
    kind_dir = {"diffusion_model": "diffusion_models", "lora": "loras"}[target["kind"]]
    (fake_root / "models" / kind_dir).mkdir(parents=True, exist_ok=True)
    (fake_root / "models" / kind_dir / Path(target["file"]).name).write_bytes(b"weights")
    (fake_root / "models" / "loras").mkdir(parents=True, exist_ok=True)
    (fake_root / "models" / "loras" / "extra-brand-new.safetensors").write_bytes(b"x")
    monkeypatch.setenv("COMFY_ROOT", str(fake_root))

    r = client.post("/api/admin/rebuild-index")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["written"] is True
    assert data["changed"] >= 1
    assert data["items"] == len(items)
    assert data["missing_count"] >= 1
    assert data["extra_count"] >= 1
    assert data["comfy_root"] == str(fake_root)
    assert data["registry_fingerprint"]

    updated = json.loads(manual_path.read_text(encoding="utf-8"))
    updated_items = updated.get("items") or updated.get("models")
    target_after = next(i for i in updated_items if i.get("file") == target.get("file"))
    other_after = next(i for i in updated_items if i.get("file") == other.get("file"))
    assert target_after["available"] is True
    assert target_after.get("last_checked")
    assert other_after["available"] is False
    assert other_after.get("last_checked")

    # The legacy endpoint now uses the same scan implementation and keeps its old fields.
    legacy = client.post("/api/models/refresh")
    assert legacy.status_code == 200, legacy.text
    old = legacy.json()["data"]
    assert old["synced"] is True
    assert "comfy_online" in old and "detail" in old and "counts" in old
    assert "缓存 registry" not in old["note"]
    assert old["written"] is False
    assert old["changed"] == 0
    assert old["registry_fingerprint"]


def test_assistant_tasks_is_read_only(client, manju_env):
    st, _token = manju_env
    long_message = "任务详情" * 60
    chat = client.post("/api/assistant/chat", json={
        "message": long_message, "context": {"secret": "must-not-leak"}, "wait_ms": 0,
    })
    assert chat.status_code == 200, chat.text
    done_id = "done-task-1"
    dsh_bridge.enqueue_request(st, {
        "id": done_id, "type": "poll", "status": "done", "message": "已完成",
        "conversation_id": "conv_done", "created_at": now_iso(), "finished_at": now_iso(),
    })

    before = dsh_bridge.load_inbox(st)
    r = client.get("/api/assistant/tasks")
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["live_count"] == len([x for x in before if x.get("status") != "done"])
    assert data["done_count"] == len([x for x in before if x.get("status") == "done"])
    assert len(data["items"]) == len(before)

    live = next(item for item in data["items"] if item["type"] == "chat")
    done = next(item for item in data["items"] if item["id"] == done_id)
    assert set(live) == {
        "id", "type", "status", "conversation_id", "session_id", "message_preview",
        "created_at", "claimed_at", "finished_at",
    }
    assert len(live["message_preview"]) == 160
    assert "message" not in live and "context" not in live
    assert "secret" not in json.dumps(live, ensure_ascii=False)
    assert done["status"] == "done"

    # Reading tasks must not claim/complete/alter inbox entries.
    after = dsh_bridge.load_inbox(st)
    assert after == before
    stored_chat = next(item for item in after if item["id"] == live["id"])
    assert stored_chat["status"] == "pending"
    assert "claimed_at" not in stored_chat


def test_assistant_tasks_read_failure_is_structured(client, monkeypatch):
    def boom(_settings):
        raise RuntimeError("db exploded")

    monkeypatch.setattr(maintenance.dsh_bridge, "load_inbox", boom)
    r = client.get("/api/assistant/tasks")
    assert r.status_code == 500
    body = r.json()
    assert body["ok"] is False
    assert body["error"]["code"] == "E_INBOX_READ"
    assert "db exploded" in body["error"]["message"]
