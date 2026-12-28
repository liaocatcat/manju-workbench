"""ACE-Step 1.5 配乐 API（剧情上下文 → 方案预览 → 入队生成 → 列表/试听）。

端点：

* ``GET  /api/projects/{pid}/music``              已生成配乐列表（可按 ep 过滤）
* ``GET  /api/projects/{pid}/music/plan``         根据剧情/对话的默认配乐方案（只读）
* ``POST /api/projects/{pid}/music/plan``         带人工覆盖的配乐方案预览（只读）
* ``POST /api/projects/{pid}/music/generate``     入队 ACE-Step 生成（生产接口，复用人工闸门）

生成走工坊 jobs/worker 队列（单卡串行、不抢外部 ComfyUI 任务）；提交即返回
``run_id/job_ids``，前端用现有 jobs 轮询看进度。音频落到项目
``06_music/epNN/``，旧文件/旧版本保留。
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.deps import require_human_production, require_token
from app.core import jobs as jobs_mod
from app.core import music as music_mod
from app.registry.loader import load_registry

router = APIRouter(prefix="/api")
AUTH = [Depends(require_token)]


def _st(request: Request):
    return request.app.state.settings


def _ok(data: Any, status_code: int = 200):
    return JSONResponse(status_code=status_code, content={"ok": True, "data": data})


def _body(body: Any) -> dict:
    return body if isinstance(body, dict) else {}


@router.get("/projects/{pid}/music", dependencies=AUTH)
async def list_music(request: Request, pid: str, ep: int | None = Query(default=None)):
    st = _st(request)
    return _ok(music_mod.list_music(st, pid, ep=ep))


@router.get("/projects/{pid}/music/plan", dependencies=AUTH)
async def get_music_plan(request: Request, pid: str, ep: int | None = Query(default=None)):
    st = _st(request)
    return _ok(music_mod.preview_plan(st, pid, {"ep": ep or 1}))


@router.post("/projects/{pid}/music/plan", dependencies=AUTH)
async def preview_music_plan(request: Request, pid: str, body: dict = Body(default={})):
    """Read-only preview with manual overrides (tags/bpm/duration/preset/seed/...)."""
    st = _st(request)
    return _ok(music_mod.preview_plan(st, pid, _body(body)))


@router.post("/projects/{pid}/music/generate", dependencies=AUTH)
def generate_music(request: Request, pid: str, body: dict = Body(default={}),
                   actor: dict = Depends(require_human_production)):
    st = _st(request)
    reg = load_registry(st, force=False)
    spec, plan = music_mod.plan_music_job(st, pid, _body(body))
    res = jobs_mod.enqueue_run(
        reg, st, pid, kind="music", specs=[spec],
        scope={"kind": "music", "ep": plan.get("ep"),
               "targets": [spec["target_id"]]},
        plan_hash=plan.get("plan_hash"), actor=actor["actor"],
        agent_task=actor.get("agent_task"),
        base_revision=_body(body).get("base_revision"),
        force=bool(_body(body).get("force")),
    )
    return _ok({**res, "plan": plan}, 201)
