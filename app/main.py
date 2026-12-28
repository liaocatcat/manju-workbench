"""FastAPI entrypoint for Manju Workbench (M0 skeleton).

Run:
    python -m app.main
or:
    uvicorn app.main:app --host 127.0.0.1 --port 8780
"""
from __future__ import annotations

import asyncio
import shutil
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app import __version__
from app.api.deps import require_token
from app.api.routes_admin import router as admin_router
from app.api.routes_assistant import router as assistant_router
from app.api.routes_batch import router as batch_router
from app.api.routes_knowledge import router as knowledge_router
from app.api.routes_canvas import router as canvas_router
from app.api.routes_cards import router as cards_router
from app.api.routes_core import router as core_router
from app.api.routes_edit import router as edit_router
from app.api.routes_finish import router as finish_router
from app.api.routes_jobs import router as jobs_router
from app.api.routes_music import router as music_router
from app.api.routes_prompts import router as prompts_router
from app.api.routes_subtitles import router as subtitles_router
from app.api.routes_system import router as system_router
from app.api.routes_workflows import router as workflows_router
from app.config import Settings, get_settings
from app.core import comfy_logs, dsh_bridge
from app.db.conn import init_db
from app.errors import ManjuError


def create_app(settings: Settings | None = None) -> FastAPI:
    st = settings or get_settings()
    st.ensure_dirs()
    init_db(st)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        worker = None
        if st.worker_enabled:
            from app.core.jobs import Worker

            worker = Worker(st, poll_interval=st.worker_poll_interval)
            app.state.worker = worker
            worker.start()
        # Capture ComfyUI's own console while we are running.  The supervisor
        # restarts the helper if ComfyUI's console window is closed/reopened.
        monitor_task = None
        if comfy_logs.console_monitor_enabled(st):
            monitor_task = asyncio.create_task(comfy_logs.supervise_console_monitor(st))
        try:
            yield
        finally:
            if monitor_task is not None:
                monitor_task.cancel()
                try:
                    await monitor_task
                except asyncio.CancelledError:
                    pass
            if worker is not None:
                worker.stop()

    app = FastAPI(
        title="Manju Workbench",
        version=__version__,
        docs_url="/api/docs",
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )
    app.state.settings = st

    # ------------------------------------------------------------ no stale cache
    @app.middleware("http")
    async def _no_stale_cache(request: Request, call_next):
        """API 与 SPA 外壳都不允许浏览器缓存旧版本。

        否则前端更新后，浏览器仍用缓存里的旧 index.html / 旧 bundle（例如旧版
        还会发送 X-Manju-Token），页面会一直显示旧行为，甚至误报后端离线。
        """
        resp = await call_next(request)
        if request.url.path.startswith("/api/"):
            resp.headers["Cache-Control"] = "no-store"
        elif resp.headers.get("content-type", "").startswith("text/html"):
            resp.headers["Cache-Control"] = "no-store, max-age=0, must-revalidate"
            resp.headers["Pragma"] = "no-cache"
            resp.headers["Expires"] = "0"
        return resp

    # ------------------------------------------------------------ errors
    @app.exception_handler(ManjuError)
    async def _manju_error(request: Request, exc: ManjuError):
        return JSONResponse(status_code=exc.http_status,
                            content={"ok": False, "error": exc.to_dict()})

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException):
        return JSONResponse(
            status_code=exc.status_code,
            content={"ok": False, "error": {"code": "E_HTTP_%s" % exc.status_code,
                                             "message": str(exc.detail)}},
        )

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError):
        return JSONResponse(
            status_code=422,
            content={"ok": False, "error": {"code": "E_VALIDATION",
                                             "message": "请求参数校验失败",
                                             "details": exc.errors()}},
        )

    # ------------------------------------------------------------ public
    @app.get("/api/health")
    async def health():
        return {"ok": True, "status": "ok", "version": __version__}

    @app.get("/api/version", dependencies=[Depends(require_token)])
    async def version():
        return {
            "ok": True,
            "data": {
                "app_version": __version__,
                "rules_version": st.rules_version,
                "registry_version": st.registry_version,
            },
        }

    # ------------------------------------------------------------ auth
    @app.get("/api/status", dependencies=[Depends(require_token)])
    async def status():
        comfy = {"url": st.comfy_url, "online": False, "detail": None}
        tela_exe = str(st.tela_exe or "").strip()
        tela = {"url": st.tela_url, "online": False, "configured": bool(tela_exe),
                "exe_exists": Path(tela_exe).is_file() if tela_exe else False}

        async def _probe(url: str, path: str, timeout: float = 2.5):
            """Fast probe: TCP pre-check, then a bounded HTTP GET.

            httpx's own connect timeout can take 3-4s on Windows for closed
            loopback ports, so bound the whole operation with wait_for.
            """
            import asyncio
            from urllib.parse import urlparse

            parsed = urlparse(url)
            host = parsed.hostname or "127.0.0.1"
            port = parsed.port or (443 if parsed.scheme == "https" else 80)

            def _tcp():
                import socket

                try:
                    with socket.create_connection((host, port), timeout=0.5):
                        return True
                except OSError:
                    return False

            if not await asyncio.to_thread(_tcp):
                return None, "connection refused"
            try:
                async with httpx.AsyncClient(
                    timeout=timeout,
                    # Loopback HTTP: never load the Windows CA bundle (≈2s per
                    # client construction, which stalled /api/status for 3–5s
                    # and froze the event loop) and never route via a proxy.
                    verify=not url.lower().startswith("http://"),
                    trust_env=False,
                ) as client:
                    resp = await asyncio.wait_for(client.get(url + path), timeout=timeout)
                return resp, None
            except Exception as exc:  # noqa: BLE001
                return None, type(exc).__name__

        resp, err = await _probe(st.comfy_url, "/system_stats")
        if resp is not None and resp.status_code == 200:
            comfy["online"] = True
            try:
                data = resp.json()
                comfy["detail"] = {
                    "version": (data.get("system") or {}).get("comfyui_version"),
                    "devices": [d.get("name") for d in (data.get("devices") or [])],
                }
            except Exception:  # noqa: BLE001
                comfy["detail"] = {"raw": "non-json"}
        elif resp is not None:
            comfy["detail"] = {"http_status": resp.status_code}
        else:
            comfy["detail"] = err

        resp, err = await _probe(st.tela_url, "/health")
        tela["online"] = bool(resp is not None and resp.status_code == 200)

        dsh = await dsh_bridge.probe_integration(st)

        disk = None
        try:
            usage = shutil.disk_usage(str(st.home))
            disk = {
                "total_gb": round(usage.total / 1024 ** 3, 1),
                "free_gb": round(usage.free / 1024 ** 3, 1),
            }
        except Exception:  # noqa: BLE001
            disk = None

        return {
            "ok": True,
            "data": {
                "app_version": __version__,
                "rules_version": st.rules_version,
                "home": str(st.home),
                "projects_dir": str(st.projects_dir),
                "comfy": comfy,
                "tela": tela,
                "dsh": dsh,
                "disk": disk,
                "registry_dir": str(st.registry_dir),
                "web_dist_exists": st.web_dist.is_dir(),
            },
        }

    # ------------------------------------------------------------ API routers
    app.include_router(core_router)
    app.include_router(jobs_router)
    app.include_router(music_router)
    app.include_router(prompts_router)
    app.include_router(finish_router)
    app.include_router(assistant_router)
    app.include_router(admin_router)
    app.include_router(workflows_router)
    app.include_router(canvas_router)
    app.include_router(edit_router)
    app.include_router(subtitles_router)
    app.include_router(cards_router)
    app.include_router(batch_router)
    app.include_router(knowledge_router)
    app.include_router(system_router)

    # Unknown /api/* paths must return JSON 404, never the SPA shell.
    @app.api_route("/api", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    async def _api_not_found(rest: str = ""):
        return JSONResponse(status_code=404, content={
            "ok": False,
            "error": {"code": "E_NOT_FOUND", "message": f"API 不存在：/api/{rest}".rstrip("/"),
                      "fix": "查看 /api/docs"},
        })

    # ------------------------------------------------------------ SPA static (optional)
    _mount_spa(app, st)

    return app


def _mount_spa(app: FastAPI, st: Settings) -> None:
    """Serve web/dist if built.  M0: only a friendly placeholder at /."""
    dist = st.web_dist
    index = dist / "index.html"
    if index.is_file():
        from fastapi.responses import FileResponse
        from fastapi.staticfiles import StaticFiles

        assets = dist / "assets"
        if assets.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

        @app.get("/")
        async def _index():
            return FileResponse(str(index))

        @app.get("/{full_path:path}")
        async def _spa(full_path: str):
            target = (dist / full_path).resolve()
            if target.is_file() and str(target).startswith(str(dist.resolve())):
                return FileResponse(str(target))
            return FileResponse(str(index))
    else:
        @app.get("/")
        async def _placeholder():
            return JSONResponse({
                "ok": True,
                "service": "manju-workbench",
                "version": __version__,
                "note": "前端尚未构建（运行 web 的 npm run build 生成 web/dist）；API 见 /api/docs",
            })


# Module-level app for `uvicorn app.main:app`.  Tests call create_app(settings)
# with an isolated home instead of using this instance.
app = create_app()


def main() -> int:
    import uvicorn

    st = get_settings()
    st.ensure_dirs()
    print(f"[manju] home={st.home}", flush=True)
    print("[manju] auth disabled (local single-user; no token required)", flush=True)
    print(f"[manju] http://{st.host}:{st.port}/  (docs: /api/docs)", flush=True)
    uvicorn.run(app, host=st.host, port=st.port, log_level="info")
    return 0


if __name__ == "__main__":
    sys.exit(main())
