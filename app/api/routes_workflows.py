"""Workflow import / run API (ComfyUI API-format JSON workflows).

Mounted by ``app.main`` alongside the other routers (``router`` already carries
the ``/api`` prefix, exactly like ``routes_core.py`` / ``routes_jobs.py``)::

    from app.api.routes_workflows import router as workflows_router
    app.include_router(workflows_router)

Endpoints
---------
GET    /api/workflows                       列表
POST   /api/workflows/import                导入 API JSON（自动分析 + 绑定）
POST   /api/workflows/generate              生成新工作流（直接 API JSON 或按 recipe）
GET    /api/workflows/{wid}                 详情（nodes / analysis / bindings / graph）
PATCH  /api/workflows/{wid}                 改名 / 覆盖绑定
DELETE /api/workflows/{wid}                 删除
POST   /api/workflows/{wid}/run             后台运行（不阻塞 HTTP；不用主 Worker）
GET    /api/workflows/runs/{rid}            运行详情（状态/输出/错误/日志）
POST   /api/workflows/runs/{rid}/cancel     请求取消（协作式）
GET    /api/workflows/{wid}/runs            该工作流运行历史
GET    /api/workflows/media/{rel}           工作流产物（exports/workflows/...）

Notes
-----
* Outputs live under ``<exports_dir>/workflows/<wid>/<rid>/``; the existing
  ``/api/media/{rel}`` route only serves ``projects/``, so this router exposes
  ``/api/workflows/media/{rel}`` (``rel`` relative to ``exports_dir``).
* Runs execute in a dedicated daemon thread and use a fresh ``ComfyClient``
  (``st.comfy_url``, local 8188).  The main job Worker / queue is untouched.
* If ComfyUI is offline the run is marked ``failed`` with ``E_COMFY_OFFLINE``.
"""
from __future__ import annotations

import asyncio
import hashlib
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import FileResponse, JSONResponse

from app.api.deps import require_human_production, require_token
from app.core import deletion, finish as finish_mod
from app.core import stages, store
from app.core import workflow_generate as wfgen
from app.core import workflow_import as wf
from app.core.ids import new_id, now_iso
from app.db.conn import connect, transaction
from app.errors import ManjuError, NotFoundError, ValidationError

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


# --------------------------------------------------------------------- list / import
@router.get("/workflows", dependencies=AUTH)
async def list_workflows(request: Request):
    st = _st(request)
    items = wf.list_workflows(st.data_dir)
    return _ok({"items": items, "total": len(items)})


@router.post("/workflows/import", dependencies=AUTH)
async def import_workflow(request: Request, body: dict = Body(default={})):
    """Import a ComfyUI API-format workflow.

    Body: ``{name?: str, json: object|string, kind_hint?: "image"|"video"|"auto"}``
    """
    st = _st(request)
    if not isinstance(body, dict):
        raise ValidationError("导入请求体必须是 JSON 对象", errors=[{"code": "E_VALIDATION", "message": "body 必须是对象"}])
    if "json" not in body:
        raise ValidationError(
            "缺少 json 字段：请把 ComfyUI「Save (API Format)」导出的内容放到 json（对象或字符串）",
            errors=[{"code": "E_VALIDATION", "message": "json 必填"}],
            fix="POST /api/workflows/import 的 body 形如 {name?, json: {...} 或 \"{...}\", kind_hint?: \"auto\"}。",
        )
    raw = body.get("json")
    if raw is None:
        raise ValidationError("json 不能为 null", errors=[{"code": "E_VALIDATION", "message": "json 为空"}])
    name = body.get("name")
    kind_hint = str(body.get("kind_hint") or "auto").strip().lower()
    if kind_hint not in ("auto", "image", "video"):
        raise ValidationError(
            "kind_hint 只能是 auto / image / video",
            errors=[{"code": "E_VALIDATION", "message": "kind_hint=%r" % (body.get("kind_hint"),)}],
            fix="kind_hint 留空（auto）即可自动识别，或显式指定 image / video。",
        )
    # Probe /object_info in a thread so a slow/offline 8188 never blocks the loop.
    detail = await asyncio.to_thread(
        wf.import_workflow,
        data_dir=st.data_dir,
        raw_json=raw,
        name=name,
        kind_hint=kind_hint,
        comfy_url=st.comfy_url,
    )
    return _ok({"workflow": detail}, 201)


@router.post("/workflows/generate", dependencies=AUTH)
async def generate_workflow(request: Request, body: dict = Body(default={})):
    """Generate a new workflow (direct API JSON or from a registry recipe).

    Body (choose one mode):
      * ``{name?, kind_hint?, json|graph: <ComfyUI API JSON object|string>}``
      * ``{name?, recipe_id, prompt?, negative?, seed?, steps?, cfg?, sampler?,
        scheduler?, size?: [w,h], duration_sec?, fps?, mode?, refs?: [...],
        first_frame?, last_frame?, loras?: [{name,strength}], base?, clip?,
        vae?, audio_vae?}``

    Returns ``{workflow: detail, source: {...}}`` with status 201.  The graph
    is persisted exactly like a normal import, so weights / LoRA editing and
    run endpoints work on it.  This endpoint never calls a live ComfyUI.
    """
    st = _st(request)
    res = await asyncio.to_thread(
        wfgen.generate_workflow,
        settings=st,
        body=body if isinstance(body, dict) else {},
    )
    return _ok(res, 201)


# --------------------------------------------------------------------- runs (static paths first!)
@router.get("/workflows/runs/{rid}", dependencies=AUTH)
async def get_workflow_run(request: Request, rid: str):
    st = _st(request)
    return _ok(wf.get_run(st.data_dir, rid))


@router.post("/workflows/runs/{rid}/cancel", dependencies=AUTH)
async def cancel_workflow_run(request: Request, rid: str):
    st = _st(request)
    return _ok(wf.request_cancel(st.data_dir, rid))


@router.get("/workflows/media/{rel:path}", dependencies=AUTH)
async def workflow_media(request: Request, rel: str):
    """Serve a workflow output from ``exports/workflows/...`` (safe, confined)."""
    st = _st(request)
    base = Path(st.exports_dir).resolve()
    rel_clean = str(rel or "").replace("\\", "/").lstrip("/")
    if rel_clean.startswith("exports/"):
        rel_clean = rel_clean[len("exports/"):]
    target = (base / rel_clean).resolve()
    if not target.is_relative_to(base):
        raise ManjuError("E_FORBIDDEN", "非法工作流产物路径", http_status=403)
    if not target.is_file():
        raise NotFoundError("工作流产物", rel)
    return FileResponse(str(target))


# --------------------------------------------------------------------- per-workflow routes
@router.get("/workflows/{wid}/runs", dependencies=AUTH)
async def list_workflow_runs(request: Request, wid: str, limit: int = 30):
    st = _st(request)
    wf.get_workflow(st.data_dir, wid)  # 404 when unknown
    items = wf.list_runs(st.data_dir, workflow_id=wid, limit=limit)
    return _ok({"items": items, "total": len(items)})


@router.get("/workflows/{wid}", dependencies=AUTH)
async def get_workflow(request: Request, wid: str):
    st = _st(request)
    return _ok(wf.get_workflow(st.data_dir, wid))


@router.patch("/workflows/{wid}", dependencies=AUTH)
async def patch_workflow(request: Request, wid: str, body: dict = Body(default={})):
    st = _st(request)
    return _ok(wf.patch_workflow(st.data_dir, wid, body))


@router.delete("/workflows/{wid}", dependencies=AUTH)
async def delete_workflow(request: Request, wid: str,
                          actor: dict = Depends(require_human_production)):
    st = _st(request)
    return _ok(wf.delete_workflow(st.data_dir, wid))


@router.delete("/workflows/{wid}/runs/{rid}", dependencies=AUTH)
async def delete_workflow_run(request: Request, wid: str, rid: str, confirm: bool = Query(False),
                              actor: dict = Depends(require_human_production)):
    """Delete one finished workflow run and its generated outputs."""
    deletion.require_confirm(confirm, "工作流运行")
    st = _st(request)
    return _ok(wf.delete_run(st.data_dir, st.exports_dir, wid, rid))


@router.post("/workflows/{wid}/run", dependencies=AUTH)
async def run_workflow(request: Request, wid: str, body: dict = Body(default={}),
                       actor: dict = Depends(require_human_production)):
    """Queue a background run of an imported workflow.

    Body: ``{prompt?, negative_prompt?, images?: {<bindingKey>: <local path>},
    params?: {seed?, steps?, cfg?, width?, height?, output_prefix?}, project_id?}``
    """
    st = _st(request)
    workflow = wf.get_workflow(st.data_dir, wid)
    res = wf.start_run(
        data_dir=st.data_dir,
        exports_dir=st.exports_dir,
        comfy_url=st.comfy_url,
        workflow=workflow,
        body=body if isinstance(body, dict) else {},
        home=st.home,
    )
    return _ok(res, 201)


@router.post("/projects/{pid}/workflows/import-clip", dependencies=AUTH)
async def import_project_workflow_clip(request: Request, pid: str, body: dict = Body(default={}),
                                       actor: dict = Depends(require_human_production)):
    """Attach a successful workflow run's video output to a project segment.

    This is the project bridge for the standalone workflow library: select a
    workflow in the project-scoped workflow page, run it, then import the
    selected video output as a new clip version of one segment.
    """
    st = _st(request)
    run_id = str(body.get("run_id") or "").strip()
    segment_id = str(body.get("segment_id") or "").strip()
    if not run_id or not segment_id:
        raise ValidationError(
            "缺少 run_id 或 segment_id",
            errors=[{"code": "E_VALIDATION", "message": "run_id 和 segment_id 必填"}],
            fix="先运行工作流，再选择要导入的分镜段",
        )
    run = wf.get_run(st.data_dir, run_id)
    if str(run.get("status") or "") != "succeeded":
        raise ValidationError(
            f"工作流运行尚未成功（当前状态：{run.get('status') or 'unknown'}）",
            errors=[{"code": "E_VALIDATION", "message": "只有 succeeded 的运行可以导入"}],
            fix="等待运行完成，或从运行历史里选择成功的运行",
        )
    video_outputs = [
        o for o in (run.get("outputs") or [])
        if isinstance(o, dict) and str(o.get("kind") or "") == "video" and o.get("path")
    ]
    if not video_outputs:
        raise ValidationError(
            "该工作流运行没有视频产物",
            errors=[{"code": "E_VALIDATION", "message": "没有 kind=video 的输出"}],
            fix="目前仅支持把视频工作流的视频输出导入为片段；图片工作流请在资产页使用",
        )
    src = Path(str(video_outputs[0]["path"]))
    if not src.is_file():
        raise ValidationError(
            "工作流视频产物文件不存在",
            errors=[{"code": "E_VALIDATION", "message": "输出文件不存在"}],
            fix="确认 exports/workflows 下的产物仍在盘上",
        )
    workflow_id = str(run.get("workflow_id") or "")
    request_data = run.get("request") if isinstance(run.get("request"), dict) else {}
    run_project_id = request_data.get("project_id")
    if run_project_id and str(run_project_id) != pid:
        raise ValidationError(
            "该工作流运行属于其他项目",
            errors=[{"code": "E_VALIDATION", "message": "运行没有关联当前项目"}],
            fix="请在当前项目的「项目工作流」页重新运行后再导入",
        )
    req_params = request_data.get("params") if isinstance(request_data.get("params"), dict) else {}
    seed = req_params.get("seed")
    try:
        seed = int(seed) if seed is not None and str(seed).strip() != "" else None
    except (TypeError, ValueError):
        seed = None
    select = bool(body.get("select", True))

    conn = connect(st.db_path)
    dest: Path | None = None
    try:
        project = store.get_project(conn, pid)
        seg = conn.execute(
            "SELECT * FROM segments WHERE id=? AND project_id=?", (segment_id, pid)
        ).fetchone()
        if seg is None:
            raise NotFoundError("段", segment_id)
        root = Path(str(project.get("root_path") or (Path(st.projects_dir) / pid)))
        with transaction(conn):
            ver = int(
                conn.execute(
                    "SELECT COALESCE(MAX(version),0)+1 AS v FROM clips WHERE segment_id=?",
                    (segment_id,),
                ).fetchone()["v"]
            )
            dest_dir = root / "04_clips"
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / f"{seg['code']}_v{ver}{src.suffix or '.mp4'}"
            shutil.copy2(src, dest)
            sha = hashlib.sha256(dest.read_bytes()).hexdigest()
            try:
                probe = finish_mod.probe_media(st.ffprobe, dest)
            except ManjuError:
                try:
                    dest.unlink()
                except OSError:
                    pass
                raise
            duration = float(probe.get("duration_sec") or 0.0)
            if duration <= 0:
                try:
                    dest.unlink()
                except OSError:
                    pass
                raise ValidationError(
                    "工作流视频产物无法探测时长",
                    errors=[{"code": "E_VALIDATION", "message": "ffprobe 无法读取视频时长"}],
                    fix="确认产物是完整视频文件",
                )
            fps = probe.get("fps")
            width = probe.get("width")
            height = probe.get("height")
            frames = int(round(duration * float(fps))) if fps else None
            cid = new_id("c")
            now = now_iso()
            params = {
                "workflow_id": workflow_id,
                "workflow_name": run.get("workflow_name"),
                "run_id": run_id,
                "source": "workflow",
                "mode": "workflow",
                "prompt": request_data.get("prompt"),
                "seed": seed,
                "duration_sec": duration,
                "fps": fps,
                "size": [width, height],
                "refs": list((request_data.get("images") or {}).values())
                if isinstance(request_data.get("images"), dict) else [],
            }
            conn.execute(
                "INSERT INTO clips(id,project_id,segment_id,branch_id,kind,version,recipe_id,combo_hash,plan_hash,"
                "stage_plan_hash,mode,params_json,video_path,sha256,duration_sec,frames,fps,width,height,prompt_hash,"
                "keyframe_sha,asset_sha,refs_json,deps_json,run_id,job_id,seed,status,qc_json,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    cid, pid, segment_id, project.get("active_branch_id"), "single", ver,
                    workflow_id, None, None, None, "workflow", store._dump(params), str(dest), sha,
                    duration, frames, fps, width, height, None, None, None,
                    store._dump({"images": request_data.get("images") or {}}),
                    store._dump({"workflow_id": workflow_id, "run_id": run_id}),
                    None, None, seed, "candidate", "{}", now,
                ),
            )
            if select:
                conn.execute(
                    "UPDATE clips SET status='candidate' WHERE segment_id=? AND id<>?",
                    (segment_id, cid),
                )
                conn.execute(
                    "UPDATE segments SET selected_clip_id=?, status='video_ready' WHERE id=?",
                    (cid, segment_id),
                )
                conn.execute("UPDATE clips SET status='selected' WHERE id=?", (cid,))
                finish_stale = []
                if conn.execute("SELECT 1 FROM deliveries WHERE project_id=? LIMIT 1", (pid,)).fetchone():
                    finish_stale = [{"stage": "finish", "reasons": ["workflow clip imported"]}]
                stages._seg_stage_update(
                    conn, segment_id, stage="video", plan_hash=None, stage_hash=None,
                    add_stale=finish_stale,
                )
            conn.execute(
                "UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?", (now, pid)
            )
            store._event(
                conn, pid, "workflow.clip_imported", actor="owner",
                payload={"clip_id": cid, "segment_id": segment_id, "version": ver,
                         "workflow_id": workflow_id, "run_id": run_id, "selected": select},
            )
    finally:
        conn.close()
    rel_path = f"04_clips/{dest.name}" if dest else None
    return _ok(
        {
            "clip_id": cid,
            "segment_id": segment_id,
            "segment_code": seg["code"],
            "version": ver,
            "path": str(dest) if dest else None,
            "rel_path": rel_path,
            "url": f"/api/media/{pid}/{rel_path}" if rel_path else None,
            "selected": select,
            "workflow_id": workflow_id,
            "run_id": run_id,
            "duration_sec": duration,
            "width": width,
            "height": height,
        }
    )


# --------------------------------------------------------------------- weights / LoRA editing
@router.post("/workflows/{wid}/weights", dependencies=AUTH)
async def patch_workflow_weights(request: Request, wid: str, body: dict = Body(default={})):
    """Edit weight file names (base model / CLIP / VAE / other).

    Body: ``{updates: [{node_id, field, value}, ...]}`` — e.g.
    ``{"updates": [{"node_id": "30", "field": "unet_name", "value": "..."}]}``.
    """
    st = _st(request)
    detail = await asyncio.to_thread(wf.patch_weights, st.data_dir, wid, body, comfy_url=st.comfy_url)
    return _ok({"workflow": detail})


@router.post("/workflows/{wid}/loras", dependencies=AUTH)
async def add_workflow_lora(request: Request, wid: str, body: dict = Body(default={})):
    """Insert a new LoRA into the base-model chain.

    Body: ``{lora_name, strength?, class_type?}`` (LoraLoaderModelOnly /
    MiniMaxH3TurboLoRA).  Returns the detail plus the new node id.
    """
    st = _st(request)
    res = await asyncio.to_thread(wf.add_lora, st.data_dir, wid, body, comfy_url=st.comfy_url)
    return _ok(res, 201)


@router.patch("/workflows/{wid}/loras/{nid}", dependencies=AUTH)
async def update_workflow_lora(request: Request, wid: str, nid: str, body: dict = Body(default={})):
    """Change an existing LoRA's file name and/or strength."""
    st = _st(request)
    detail = await asyncio.to_thread(
        wf.update_lora, st.data_dir, wid, nid, body, comfy_url=st.comfy_url
    )
    return _ok({"workflow": detail})


@router.delete("/workflows/{wid}/loras/{nid}", dependencies=AUTH)
async def delete_workflow_lora(request: Request, wid: str, nid: str):
    """Remove a LoRA node and rewire its consumers back to its sources."""
    st = _st(request)
    detail = await asyncio.to_thread(
        wf.delete_lora, st.data_dir, wid, nid, comfy_url=st.comfy_url
    )
    return _ok({"workflow": detail})
