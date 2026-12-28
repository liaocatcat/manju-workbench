"""Project workflow bridge: import a successful workflow video output as a clip."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app.core.ids import now_iso

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
HAS_FFMPEG = FFMPEG is not None and FFPROBE is not None
requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 ffmpeg/ffprobe 在 PATH")


def _new_project(client) -> str:
    r = client.post(
        "/api/projects",
        json={"title": "工作流导入测试", "template": "T-PROJ-25DC-SUSPENSE",
              "episodes": 1, "segments_per_episode": 1},
    )
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _write_run(st, run_id: str, video: Path, *, project_id: str, status: str = "succeeded",
               kind: str = "video") -> None:
    path = Path(st.data_dir) / "workflow_runs.json"
    payload = {
        "items": {
            run_id: {
                "run_id": run_id,
                "workflow_id": "wf_test",
                "workflow_name": "测试视频工作流",
                "status": status,
                "kind": kind,
                "created_at": now_iso(),
                "outputs": [{
                    "path": str(video),
                    "rel": "workflows/wf_test/x/out.mp4",
                    "url": "/api/workflows/media/x",
                    "filename": video.name,
                    "kind": "video",
                }],
                "request": {
                    "prompt": "test prompt",
                    "images": {},
                    "params": {"seed": 123},
                    "project_id": project_id,
                },
            }
        }
    }
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


@requires_ffmpeg
def test_import_workflow_clip_into_segment(client, manju_env, tmp_path):
    st, _token = manju_env
    st.ffmpeg = FFMPEG or "ffmpeg"
    st.ffprobe = FFPROBE or "ffprobe"
    video = tmp_path / "wf-output.mp4"
    subprocess.run(
        [FFMPEG, "-y", "-f", "lavfi", "-i", "color=c=black:s=160x90:r=24:d=0.8",
         "-pix_fmt", "yuv420p", "-c:v", "libx264", str(video)],
        check=True, capture_output=True, timeout=60,
    )
    pid = _new_project(client)
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    run_id = "wr_import_test"
    _write_run(st, run_id, video, project_id=pid)

    r = client.post(
        f"/api/projects/{pid}/workflows/import-clip",
        json={"run_id": run_id, "segment_id": seg["id"], "select": True},
    )
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["selected"] is True and data["version"] == 1
    assert data["workflow_id"] == "wf_test" and data["run_id"] == run_id
    assert Path(data["path"]).is_file()
    assert data["duration_sec"] == pytest.approx(0.8, abs=0.2)

    clips = client.get(f"/api/projects/{pid}/clips").json()["data"]["items"]
    imported = [c for c in clips if c["id"] == data["clip_id"]]
    assert imported and imported[0]["status"] == "selected"
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    selected = next(s for s in segs if s["id"] == seg["id"])
    assert selected["selected"]["clip_id"] == data["clip_id"]

    # A second import creates version 2 and selects it; the old version remains.
    r2 = client.post(
        f"/api/projects/{pid}/workflows/import-clip",
        json={"run_id": run_id, "segment_id": seg["id"], "select": True},
    )
    assert r2.status_code == 200, r2.text
    data2 = r2.json()["data"]
    assert data2["version"] == 2 and data2["selected"] is True
    clips = client.get(f"/api/projects/{pid}/clips").json()["data"]["items"]
    assert len([c for c in clips if c["segment_id"] == seg["id"]]) == 2


@requires_ffmpeg
def test_import_workflow_clip_rejects_failed_run(client, manju_env, tmp_path):
    st, _token = manju_env
    st.ffmpeg = FFMPEG or "ffmpeg"
    st.ffprobe = FFPROBE or "ffprobe"
    video = tmp_path / "wf-output.mp4"
    video.write_bytes(b"fake")
    pid = _new_project(client)
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    _write_run(st, "wr_failed", video, project_id=pid, status="failed")
    r = client.post(
        f"/api/projects/{pid}/workflows/import-clip",
        json={"run_id": "wr_failed", "segment_id": seg["id"]},
    )
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "E_VALIDATION"
