"""Synchronous ComfyUI HTTP client (v2 §7.1).

Design goals
------------
* **Injectable base URL** — nothing in this module hard-codes port 8188.  The
  default is ``COMFY_URL`` / ``http://127.0.0.1:8188`` but every method works
  against any ComfyUI-compatible server (FakeComfy, another port, etc.).
* **Structured results** — every method returns parsed JSON (or bytes for
  ``view``) shaped like the ComfyUI API; convenience methods add small,
  documented envelopes (``queue_state``, ``prompt``, ``wait``, ``run``,
  ``cancel``, ``interrupt``).
* **Error classification** — ``ComfyError`` and its subclasses map onto the
  workbench error codes used by the API layer:

  ===========================  =========================  =====================
  exception                    ``code``                   ``kind``
  ===========================  =========================  =====================
  ``ComfyReject``              ``E_COMFY_REJECT``         reject (HTTP 400)
  ``ComfyTimeout``             ``E_TIMEOUT``              timeout
  ``ComfyOOM``                 ``E_OOM``                  oom
  ``ComfyExecutionError``      ``E_INTERNAL``             execution
  ``ComfyCancelled``           ``E_CANCELLED``            cancelled
  ``ComfyOffline``             ``E_COMFY_OFFLINE``        offline
  ``ComfyOutputMissing``       ``E_OUTPUT_MISSING``       output_missing
  ``ComfyError``               ``E_INTERNAL``             error
  ===========================  =========================  =====================

* **Safe cancellation** — ``cancel(prompt_id)`` only acts on prompts this
  client instance submitted (or that were registered via ``register_prompt`` /
  explicit ``allow_unknown=True`` for crash recovery).  It deletes a *pending*
  item (``POST /queue {"delete": [...]}``) or interrupts a *running* item whose
  id matches (``POST /interrupt {"prompt_id": ...}``).  It never calls a global
  interrupt and never interrupts another user's job; an unowned prompt is
  skipped with ``reason="not_owned"``.  ``interrupt(None)`` refuses unless
  ``force=True``.
* **Retries** — idempotent requests (GET, interrupt, free, queue delete) retry
  on connect errors, timeouts and 5xx; ``POST /prompt`` retries only on
  connection failures (a read timeout may mean the job was already queued, so
  it is never blindly re-submitted).
"""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import quote

import httpx

DEFAULT_BASE_URL = "http://127.0.0.1:8188"
DEFAULT_TIMEOUT = 30.0
DEFAULT_CONNECT_TIMEOUT = 3.0
DEFAULT_RETRIES = 2
DEFAULT_POLL_INTERVAL = 0.5
DEFAULT_WAIT_TIMEOUT = 1800.0

# Node classes that mean "this graph produces a video" (mirrors FakeComfy).
_VIDEO_NODES = {"SaveVideo", "CreateVideo", "MiniMaxH3Unified", "MiniMaxH3TurboSampler"}
_VIDEO_NODE_PREFIXES = ("MiniMaxH3",)
_IMAGE_ONLY_PREFIX_NODES = {
    "MiniMaxH3ImageConditioning", "PH3ImageConditioning", "MiniMaxH3SigmaShift",
    "MiniMaxH3TurboLoRA", "MiniMaxH3ImageToVideoTail",
}


# --------------------------------------------------------------------------- errors
class ComfyError(RuntimeError):
    """Base error for ComfyUI transport / execution problems."""

    kind = "error"
    code = "E_INTERNAL"
    http_status = 500

    def __init__(self, message: str, *, kind: str | None = None, code: str | None = None,
                 status_code: int | None = None, payload: Any = None,
                 prompt_id: str | None = None, fix: str | None = None,
                 retryable: bool = False):
        super().__init__(message)
        if kind is not None:
            self.kind = kind
        if code is not None:
            self.code = code
        self.message = message
        self.status_code = status_code
        self.payload = payload
        self.prompt_id = prompt_id
        self.fix = fix
        self.retryable = retryable

    def to_dict(self) -> dict:
        out: dict[str, Any] = {"code": self.code, "message": self.message, "kind": self.kind}
        if self.fix:
            out["fix"] = self.fix
        if self.prompt_id:
            out["prompt_id"] = self.prompt_id
        if self.status_code is not None:
            out["http_status"] = self.status_code
        if self.payload is not None:
            out["details"] = self.payload
        return out


class ComfyReject(ComfyError):
    """The server rejected the prompt (HTTP 400 / validation error)."""

    kind = "reject"
    code = "E_COMFY_REJECT"
    http_status = 422

    def __init__(self, message: str, *, error: Any = None, node_errors: Any = None,
                 status_code: int | None = None, payload: Any = None):
        super().__init__(message, status_code=status_code, payload=payload,
                         fix="检查节点/模型/LoRA 名是否在盘；查看 error/node_errors 明细")
        self.error = error
        self.node_errors = node_errors or {}


class ComfyTimeout(ComfyError):
    kind = "timeout"
    code = "E_TIMEOUT"
    http_status = 500

    def __init__(self, message: str, *, prompt_id: str | None = None, payload: Any = None):
        super().__init__(message, prompt_id=prompt_id, payload=payload,
                         fix="任务可能仍在运行；先查 /queue 与 /history，不要盲目重提长视频")


class ComfyOffline(ComfyError):
    kind = "offline"
    code = "E_COMFY_OFFLINE"
    http_status = 503

    def __init__(self, message: str, *, url: str = "", payload: Any = None):
        super().__init__(message, payload=payload,
                         fix="确认 ComfyUI 已启动（本机 8188）；检查端口/占用；不要改启动参数")
        self.url = url


class ComfyCancelled(ComfyError):
    kind = "cancelled"
    code = "E_CANCELLED"
    http_status = 409

    def __init__(self, message: str = "任务被中断/取消", *, prompt_id: str | None = None,
                 payload: Any = None):
        super().__init__(message, prompt_id=prompt_id, payload=payload)


class ComfyOOM(ComfyError):
    kind = "oom"
    code = "E_OOM"
    http_status = 500

    def __init__(self, message: str = "ComfyUI 显存不足（CUDA out of memory）", *,
                 prompt_id: str | None = None, payload: Any = None):
        super().__init__(message, prompt_id=prompt_id, payload=payload,
                         fix="先 /free 清显存；降低分辨率/帧数；确保 GPU 串行（不并发）；检查外部占用")


class ComfyExecutionError(ComfyError):
    kind = "execution"
    code = "E_INTERNAL"
    http_status = 500

    def __init__(self, message: str, *, prompt_id: str | None = None, payload: Any = None):
        super().__init__(message, prompt_id=prompt_id, payload=payload,
                         fix="查看 history.status.messages 的 exception_message；检查模型/节点/参数")


class ComfyOutputMissing(ComfyError):
    kind = "output_missing"
    code = "E_OUTPUT_MISSING"
    http_status = 500

    def __init__(self, message: str = "任务完成但 history 里没有产物引用", *,
                 prompt_id: str | None = None, payload: Any = None):
        super().__init__(message, prompt_id=prompt_id, payload=payload,
                         fix="检查 SaveImage / SaveVideo 是否接线到输出；查看 history.outputs")


# --------------------------------------------------------------------------- helpers
def infer_graph_kind(graph: dict) -> str:
    """Return ``"video"`` or ``"image"`` for a ComfyUI API graph."""
    classes = [str((node or {}).get("class_type") or "") for node in (graph or {}).values()]
    if "SaveVideo" in classes or "CreateVideo" in classes:
        return "video"
    if "SaveImage" in classes:
        return "image"
    for cls in classes:
        if cls in _VIDEO_NODES:
            return "video"
        if cls.startswith(_VIDEO_NODE_PREFIXES) and cls not in _IMAGE_ONLY_PREFIX_NODES:
            return "video"
    return "image"


def _queue_ids(items: Iterable[Any] | None) -> list[str]:
    ids: list[str] = []
    for item in items or []:
        if isinstance(item, (list, tuple)) and len(item) > 1:
            ids.append(str(item[1]))
        elif isinstance(item, dict) and item.get("prompt_id"):
            ids.append(str(item["prompt_id"]))
    return ids


def _iso_now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def extract_output_refs(entry: dict | None, kinds: Iterable[str] | None = None) -> list[dict]:
    """Flatten ``history[prompt_id]["outputs"]`` into a list of output refs.

    Each ref is ``{filename, subfolder, type, node_id, kind, local_path?}``.
    ``kinds`` accepts both bucket names (``images``/``videos``/``gifs``/``audio``)
    and singular aliases (``image``/``video``/``gif``).
    """
    buckets = (entry or {}).get("outputs") or {}
    wanted: set[str] | None = None
    if kinds:
        wanted = set()
        for k in kinds:
            key = str(k).lower()
            wanted.add(key)
            if key in ("image", "images"):
                wanted.update({"image", "images"})
            elif key in ("video", "videos"):
                wanted.update({"video", "videos"})
            elif key in ("gif", "gifs"):
                wanted.update({"gif", "gifs"})
            elif key in ("audio", "audios"):
                wanted.update({"audio", "audios"})
    refs: list[dict] = []
    for node_id, node_out in buckets.items():
        if not isinstance(node_out, dict):
            continue
        for key, value in node_out.items():
            if not isinstance(value, list):
                continue
            if wanted and key not in wanted:
                continue
            for item in value:
                if isinstance(item, dict) and (item.get("filename") or item.get("local_path")):
                    ref = {
                        "filename": str(item.get("filename") or ""),
                        "subfolder": str(item.get("subfolder") or ""),
                        "type": str(item.get("type") or "output"),
                        "node_id": str(node_id),
                        "kind": str(key),
                    }
                    if item.get("local_path"):
                        ref["local_path"] = str(item["local_path"])
                    refs.append(ref)
                elif isinstance(item, str):
                    refs.append({"filename": "", "subfolder": "", "type": "output",
                                 "node_id": str(node_id), "kind": str(key),
                                 "local_path": item})
    return refs


def _message_entries(messages: Any) -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = []
    for msg in messages or []:
        if isinstance(msg, (list, tuple)) and msg:
            name = str(msg[0])
            data = msg[1] if len(msg) > 1 and isinstance(msg[1], dict) else {}
            out.append((name, data))
    return out


class HealthResult(dict):
    """Dict returned by :meth:`ComfyClient.health`; truthy only when online.

    Lets callers write either ``if client.health():`` (worker preflight) or
    inspect ``health["online"]`` / ``health["version"]``.
    """

    def __bool__(self) -> bool:
        return bool(self.get("online"))


# --------------------------------------------------------------------------- client
class ComfyClient:
    """Synchronous ComfyUI client.  Use as a context manager or call ``close()``."""

    def __init__(self, base_url: str | None = None, *, timeout: float = DEFAULT_TIMEOUT,
                 connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
                 retries: int = DEFAULT_RETRIES, retry_backoff: float = 0.25,
                 poll_interval: float = DEFAULT_POLL_INTERVAL,
                 client_id: str | None = None,
                 transport: httpx.BaseTransport | None = None,
                 headers: dict[str, str] | None = None,
                 failure_dir: str | Path | None = None,
                 save_failures: bool = False):
        raw_url = (base_url or os.environ.get("COMFY_URL") or DEFAULT_BASE_URL).strip()
        if not raw_url:
            raw_url = DEFAULT_BASE_URL
        if not raw_url.startswith(("http://", "https://")):
            raw_url = "http://" + raw_url
        self.base_url = raw_url.rstrip("/")
        self.timeout = float(timeout)
        self.connect_timeout = float(connect_timeout)
        self.retries = max(0, int(retries))
        self.retry_backoff = max(0.0, float(retry_backoff))
        self.poll_interval = max(0.0, float(poll_interval))
        self.client_id = client_id or ("manju-" + uuid.uuid4().hex[:12])
        self.failure_dir = Path(failure_dir) if failure_dir else None
        self.save_failures = bool(save_failures)
        self._node_info: dict[str, dict] = {}
        self._object_info: dict | None = None
        self._owned_prompts: set[str] = set()
        # Loopback ComfyUI is plain HTTP; skipping CA-bundle loading keeps client
        # construction fast (~2s → ~1ms on Windows).  HTTPS keeps normal verification.
        verify: bool = self.base_url.lower().startswith("https://")
        self._client = httpx.Client(
            base_url=self.base_url,
            timeout=self._timeout(self.timeout),
            headers=headers or {"Accept": "application/json"},
            transport=transport,
            verify=verify,
            trust_env=False,
            follow_redirects=False,
        )

    # ------------------------------------------------------------------ plumbing
    def _timeout(self, read: float | None = None) -> httpx.Timeout:
        read = self.timeout if read is None else float(read)
        return httpx.Timeout(connect=self.connect_timeout, read=read, write=read,
                             pool=self.connect_timeout)

    @property
    def url(self) -> str:
        return self.base_url

    @property
    def owned_prompts(self) -> frozenset[str]:
        """Prompt ids submitted by this client (or registered for recovery)."""
        return frozenset(self._owned_prompts)

    def register_prompt(self, prompt_id: str) -> None:
        """Declare ownership of a prompt id (e.g. after restart, read from DB)."""
        if prompt_id:
            self._owned_prompts.add(str(prompt_id))

    def __repr__(self) -> str:
        return "ComfyClient(%s)" % self.base_url

    def close(self) -> None:
        try:
            self._client.close()
        except Exception:  # noqa: BLE001 - best-effort close
            pass

    def __enter__(self) -> "ComfyClient":
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        self.close()
        return False

    def _backoff(self, attempt: int) -> None:
        if self.retry_backoff > 0:
            time.sleep(self.retry_backoff * (2 ** attempt))

    def _save_failure(self, stage: str, payload: dict) -> None:
        if not self.save_failures or self.failure_dir is None:
            return
        try:
            self.failure_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            path = self.failure_dir / ("fail_%s_%s.json" % (stage, stamp))
            data = {"at": _iso_now(), "server": self.base_url, "stage": stage, **payload}
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
        except Exception:  # noqa: BLE001 - never mask the original error
            pass

    def _error_from_response(self, resp: httpx.Response, method: str, path: str) -> ComfyError:
        status = resp.status_code
        text = resp.text or ""
        parsed: Any = None
        try:
            parsed = resp.json() if text.strip() else None
        except Exception:  # noqa: BLE001
            parsed = None
        if path == "/prompt" and status in (400, 422):
            err = (parsed or {}).get("error") if isinstance(parsed, dict) else None
            node_errors = (parsed or {}).get("node_errors") if isinstance(parsed, dict) else None
            detail = ""
            if isinstance(err, dict):
                detail = str(err.get("message") or err.get("type") or "")
            elif err:
                detail = str(err)
            msg = "提交被拒（HTTP %s）：%s" % (status, detail or text[:500])
            return ComfyReject(msg, error=err, node_errors=node_errors, status_code=status, payload=parsed)
        detail = text[:800] if text else ""
        if isinstance(parsed, dict) and parsed.get("error"):
            detail = json.dumps(parsed.get("error"), ensure_ascii=False)[:800]
        return ComfyError("HTTP %s %s %s：%s" % (status, method, path, detail),
                          status_code=status, payload=parsed)

    def _request(self, method: str, path: str, *, json_body: Any = None,
                 params: dict | None = None, timeout: float | None = None,
                 retries: int | None = None, retry_safe: bool = True,
                 expect_json: bool = True) -> Any:
        """Low-level request with retry / error classification.

        ``retry_safe=False`` is used for ``POST /prompt``: only connect errors
        are retried, never read timeouts (the job may already be queued).
        """
        method = method.upper()
        attempts = self.retries if retries is None else max(0, int(retries))
        read_timeout = self.timeout if timeout is None else float(timeout)
        last_exc: ComfyError | None = None
        for attempt in range(attempts + 1):
            try:
                resp = self._client.request(method, path, json=json_body, params=params,
                                            timeout=self._timeout(read_timeout))
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                last_exc = ComfyOffline("连不上 ComfyUI %s（%s %s）：%s" % (self.base_url, method, path, exc),
                                        url=self.base_url)
                if attempt < attempts:
                    self._backoff(attempt)
                    continue
                raise last_exc from exc
            except httpx.TimeoutException as exc:
                last_exc = ComfyTimeout("%s %s 超时（%.0fs）" % (method, path, read_timeout))
                if retry_safe and attempt < attempts:
                    self._backoff(attempt)
                    continue
                raise last_exc from exc
            except httpx.TransportError as exc:
                last_exc = ComfyError("网络错误 %s %s：%s" % (method, path, exc), kind="transport",
                                      retryable=True)
                if attempt < attempts:
                    self._backoff(attempt)
                    continue
                raise last_exc from exc

            if resp.status_code >= 400:
                err = self._error_from_response(resp, method, path)
                if resp.status_code >= 500 and retry_safe and attempt < attempts:
                    last_exc = err
                    self._backoff(attempt)
                    continue
                raise err

            if not expect_json:
                return resp.content
            raw = resp.content
            if not raw or not raw.strip():
                return {}
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception as exc:  # noqa: BLE001
                raise ComfyError("%s %s 返回非 JSON：%r" % (method, path, raw[:300]),
                                 status_code=resp.status_code) from exc
        raise last_exc or ComfyError("%s %s 失败" % (method, path))

    # ------------------------------------------------------------------ health / discovery
    def system_stats(self, *, timeout: float | None = None, retries: int | None = None) -> dict:
        """``GET /system_stats`` — raw payload (``system`` + ``devices``)."""
        data = self._request("GET", "/system_stats", timeout=timeout, retries=retries)
        return data if isinstance(data, dict) else {}

    def health(self, *, timeout: float = 2.0) -> HealthResult:
        """Structured probe that never raises: ``{online, url, version, vram_free_gb, ...}``.

        The returned :class:`HealthResult` is truthy iff ``online`` is True, so
        ``if client.health(): ...`` and ``health["online"]`` both work.
        """
        try:
            stats = self.system_stats(timeout=timeout, retries=0)
        except ComfyError as exc:
            return HealthResult({"online": False, "url": self.base_url, "error": str(exc),
                                 "kind": exc.kind, "code": exc.code})
        system = stats.get("system") or {}
        devices = stats.get("devices") or []
        vram_total = sum(int(d.get("vram_total") or 0) for d in devices)
        vram_free = sum(int(d.get("vram_free") or 0) for d in devices)
        return HealthResult({
            "online": True,
            "url": self.base_url,
            "version": system.get("comfyui_version"),
            "os": system.get("os"),
            "python": system.get("python_version"),
            "devices": [d.get("name") for d in devices],
            "vram_total": vram_total,
            "vram_free": vram_free,
            "vram_free_gb": round(vram_free / (1024 ** 3), 2) if vram_total else None,
            "raw": stats,
        })

    def queue(self, *, timeout: float | None = None) -> dict:
        """``GET /queue`` — raw ``{queue_running, queue_pending}``."""
        data = self._request("GET", "/queue", timeout=timeout)
        return data if isinstance(data, dict) else {"queue_running": [], "queue_pending": []}

    def queue_state(self, *, timeout: float | None = None) -> dict:
        """Structured queue view used by preflight / cancellation."""
        raw = self.queue(timeout=timeout)
        running = _queue_ids(raw.get("queue_running"))
        pending = _queue_ids(raw.get("queue_pending"))
        return {
            "running": running,
            "pending": pending,
            "all": running + pending,
            "running_count": len(running),
            "pending_count": len(pending),
            "busy": bool(running or pending),
            "raw": raw,
        }

    def history(self, prompt_id: str | None = None, *, timeout: float | None = None) -> dict:
        """``GET /history[/{prompt_id}]`` — raw mapping ``{prompt_id: entry}``."""
        path = "/history" if not prompt_id else "/history/%s" % quote(str(prompt_id), safe="")
        data = self._request("GET", path, timeout=timeout)
        return data if isinstance(data, dict) else {}

    def history_entry(self, prompt_id: str, *, timeout: float | None = None) -> dict | None:
        hist = self.history(prompt_id, timeout=timeout)
        entry = hist.get(str(prompt_id))
        return entry if isinstance(entry, dict) else None

    def object_info(self, node: str | None = None, *, timeout: float | None = None,
                    refresh: bool = False) -> dict:
        """``GET /object_info[/{node}]`` — full map or ``{node: schema}``."""
        if node is None:
            if self._object_info is not None and not refresh:
                return self._object_info
            data = self._request("GET", "/object_info", timeout=timeout if timeout is not None else 120.0)
            if not isinstance(data, dict):
                raise ComfyError("/object_info 返回结构非法（应为 dict）")
            self._object_info = data
            return data
        key = str(node)
        if key in self._node_info and not refresh:
            return {key: self._node_info[key]}
        data = self._request("GET", "/object_info/%s" % quote(key, safe=""), timeout=timeout)
        if isinstance(data, dict) and key in data:
            self._node_info[key] = data[key]
            return data
        if isinstance(data, dict) and data:
            # server may return {node: schema} with a different key spelling
            first_key = next(iter(data))
            if isinstance(data[first_key], dict):
                self._node_info[key] = data[first_key]
        return data if isinstance(data, dict) else {}

    def node_info(self, node: str, *, timeout: float | None = None, refresh: bool = False) -> dict | None:
        data = self.object_info(node, timeout=timeout, refresh=refresh)
        info = data.get(str(node))
        return info if isinstance(info, dict) else None

    def node_names(self, *, timeout: float | None = None, refresh: bool = False) -> list[str]:
        return sorted(self.object_info(timeout=timeout, refresh=refresh).keys())

    def models(self, kind: str | None = None, *, timeout: float | None = None) -> list[str]:
        """``GET /models`` (list of kinds) or ``GET /models/<kind>`` (files)."""
        path = "/models" if kind is None else "/models/%s" % quote(str(kind), safe="")
        data = self._request("GET", path, timeout=timeout)
        if isinstance(data, list):
            return [str(x) for x in data]
        return []

    def models_all(self, kinds: Iterable[str] | None = None, *, timeout: float | None = None) -> dict[str, list[str]]:
        """Fetch ``/models/<kind>`` for ``kinds`` (default: every kind on the server)."""
        if kinds is None:
            kinds = self.models(timeout=timeout)
        out: dict[str, list[str]] = {}
        for kind in kinds:
            try:
                out[str(kind)] = self.models(str(kind), timeout=timeout)
            except ComfyError:
                out[str(kind)] = []
        return out

    # ------------------------------------------------------------------ prompt / wait / cancel
    def prompt(self, graph: dict, *, extra_data: dict | None = None,
               client_id: str | None = None, prompt_id: str | None = None,
               timeout: float | None = None, retries: int | None = None) -> dict:
        """Submit a graph via ``POST /prompt``.

        Returns ``{prompt_id, number, node_errors, raw}``.  Raises
        :class:`ComfyReject` when the server rejects the prompt (HTTP 400 or an
        ``error`` / non-empty ``node_errors`` body).
        """
        if not isinstance(graph, dict) or not graph:
            raise ComfyError("graph 必须是非空 dict")
        bad = [k for k, v in graph.items() if not isinstance(v, dict) or not v.get("class_type")]
        if bad:
            raise ComfyError("graph 节点缺 class_type：%s" % bad[:5])
        payload: dict[str, Any] = {"prompt": graph, "client_id": client_id or self.client_id}
        if extra_data:
            payload["extra_data"] = extra_data
        if prompt_id:
            payload["prompt_id"] = prompt_id
        try:
            resp = self._request("POST", "/prompt", json_body=payload,
                                 timeout=timeout if timeout is not None else max(self.timeout, 60.0),
                                 retries=retries, retry_safe=False)
        except ComfyReject as exc:
            self._save_failure("submit", {"graph": graph, "error": exc.payload})
            raise
        if not isinstance(resp, dict):
            raise ComfyError("POST /prompt 返回结构非法：%r" % (resp,))
        error = resp.get("error")
        node_errors = resp.get("node_errors") or {}
        pid = resp.get("prompt_id")
        if error or node_errors or not pid:
            msg = "提交被拒：%s" % json.dumps({"error": error, "node_errors": node_errors},
                                              ensure_ascii=False)[:1200]
            exc = ComfyReject(msg, error=error, node_errors=node_errors,
                              status_code=200 if error else None, payload=resp)
            self._save_failure("submit", {"graph": graph, "response": resp})
            raise exc
        pid = str(pid)
        self._owned_prompts.add(pid)
        return {"prompt_id": pid, "number": resp.get("number"),
                "node_errors": node_errors, "raw": resp}

    def submit(self, graph: dict, **kwargs) -> str:
        """Convenience: submit and return just the ``prompt_id``."""
        return self.prompt(graph, **kwargs)["prompt_id"]

    def _classify_failure(self, entry: dict, prompt_id: str) -> ComfyError:
        status = entry.get("status") or {}
        messages = status.get("messages") or []
        parsed = _message_entries(messages)
        names = [name for name, _data in parsed]
        joined = json.dumps(messages, ensure_ascii=False)
        if "execution_interrupted" in names or "execution_interrupted" in joined:
            return ComfyCancelled("任务被中断：%s" % prompt_id, prompt_id=prompt_id, payload=entry)
        low = joined.lower()
        if (re.search(r"out of memory|cuda oom|allocation on device|\boom\b", low)
                or any("out of memory" in str(data.get("exception_message") or "").lower()
                       for _n, data in parsed if isinstance(data, dict))):
            return ComfyOOM("任务显存不足：%s" % prompt_id, prompt_id=prompt_id, payload=entry)
        detail = ""
        for name, data in parsed:
            if name in ("execution_error", "execution_failed") and isinstance(data, dict):
                detail = str(data.get("exception_message") or data.get("exception_type") or "")
                break
        msg = "任务执行失败：%s%s" % (prompt_id, (" — " + detail) if detail else "")
        return ComfyExecutionError(msg, prompt_id=prompt_id, payload=entry)

    def wait(self, prompt_id: str, *, timeout: float = DEFAULT_WAIT_TIMEOUT,
             poll: float | None = None, on_poll=None) -> dict:
        """Poll ``/history/{prompt_id}`` until the prompt finishes.

        Returns a structured success envelope::

            {prompt_id, status: "success", entry, outputs: [refs],
             elapsed, polls, raw_status}

        Raises :class:`ComfyCancelled` / :class:`ComfyOOM` /
        :class:`ComfyExecutionError` on execution failure, and
        :class:`ComfyTimeout` when the deadline passes.  A successful run with
        no outputs is returned as ``outputs=[]`` (``run()`` raises
        :class:`ComfyOutputMissing` for that case).
        """
        pid = str(prompt_id)
        poll_s = self.poll_interval if poll is None else max(0.0, float(poll))
        deadline = time.monotonic() + float(timeout)
        started = time.monotonic()
        polls = 0
        while True:
            polls += 1
            entry = self.history_entry(pid)
            if entry:
                status = entry.get("status") or {}
                status_str = str(status.get("status_str") or "")
                messages = status.get("messages") or []
                failed = status_str == "error" or any(
                    name in ("execution_error", "execution_interrupted", "execution_failed")
                    for name, _ in _message_entries(messages)
                )
                if failed:
                    exc = self._classify_failure(entry, pid)
                    self._save_failure("wait", {"prompt_id": pid, "history": entry, "error": exc.code})
                    raise exc
                if status_str == "success" or status.get("completed") is True or entry.get("outputs"):
                    refs = extract_output_refs(entry)
                    return {
                        "prompt_id": pid,
                        "status": "success",
                        "entry": entry,
                        "outputs": refs,
                        "elapsed": round(time.monotonic() - started, 3),
                        "polls": polls,
                        "raw_status": status_str or "success",
                    }
            if on_poll is not None:
                on_poll(polls, entry)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._save_failure("wait", {"prompt_id": pid, "error": "timeout",
                                            "timeout": timeout, "polls": polls})
                raise ComfyTimeout("等待任务超时 %.1fs：%s" % (float(timeout), pid),
                                   prompt_id=pid, payload={"polls": polls})
            time.sleep(min(poll_s, remaining) if poll_s > 0 else min(0.05, remaining))

    def cancel(self, prompt_id: str, *, allow_unknown: bool = False,
               timeout: float | None = None) -> dict:
        """Safely cancel a prompt submitted by this client.

        * not owned (and not ``allow_unknown``) → ``action="skipped"``,
          ``reason="not_owned"`` — no delete, no interrupt
        * pending  → ``POST /queue {"delete": [pid]}`` → ``action="deleted"``
        * running  → ``POST /interrupt {"prompt_id": pid}`` → ``action="interrupted"``
        * finished → ``action="already_finished"``
        * unknown  → ``action="not_found"`` (no interrupt is sent)

        Never performs a global interrupt and never interrupts another job.
        Pass ``allow_unknown=True`` (or ``register_prompt(pid)``) for recovery
        of prompts submitted before a process restart.
        """
        pid = str(prompt_id)
        state = self.queue_state(timeout=timeout)
        if pid not in self._owned_prompts and not allow_unknown:
            return {"prompt_id": pid, "action": "skipped", "reason": "not_owned", "queue": state}
        if pid in state["pending"]:
            self._request("POST", "/queue", json_body={"delete": [pid]}, timeout=timeout)
            return {"prompt_id": pid, "action": "deleted", "queue": state}
        if pid in state["running"]:
            res = self.interrupt(pid, allow_unknown=True, timeout=timeout)
            return {"prompt_id": pid, "action": res.get("action", "interrupted"),
                    "queue": state, "interrupt": res}
        entry = self.history_entry(pid, timeout=timeout)
        if entry is not None:
            status = (entry.get("status") or {}).get("status_str")
            return {"prompt_id": pid, "action": "already_finished", "status": status, "queue": state}
        return {"prompt_id": pid, "action": "not_found", "queue": state}

    def interrupt(self, prompt_id: str | None = None, *, force: bool = False,
                  allow_unknown: bool = False, timeout: float | None = None) -> dict:
        """Targeted interrupt for a prompt owned by this client.

        Refuses a global interrupt unless ``force=True``.  Only interrupts when
        the prompt is *owned* (submitted via this client / ``register_prompt`` /
        ``allow_unknown=True``) **and** currently running in ``/queue`` — a
        foreign or non-running prompt is skipped with no ``/interrupt`` call.
        """
        if prompt_id is None:
            if not force:
                raise ComfyError("拒绝全局 interrupt：必须提供 prompt_id（非本任务绝不 interrupt）；"
                                 "确需全局中断请显式传 force=True", kind="safety")
            self._request("POST", "/interrupt", json_body={}, timeout=timeout)
            return {"action": "interrupted", "prompt_id": None, "global": True}
        pid = str(prompt_id)
        state = self.queue_state(timeout=timeout)
        if pid not in self._owned_prompts and not allow_unknown:
            return {"action": "skipped", "prompt_id": pid, "reason": "not_owned", "queue": state}
        if pid not in state["running"]:
            return {"action": "skipped", "prompt_id": pid, "reason": "not_running", "queue": state}
        self._request("POST", "/interrupt", json_body={"prompt_id": pid}, timeout=timeout)
        return {"action": "interrupted", "prompt_id": pid, "queue": state}

    # ------------------------------------------------------------------ free / upload / view / download
    def free_memory(self, *, unload_models: bool = True, free_memory: bool = True,
                    timeout: float = 30.0, raise_on_error: bool = False) -> bool:
        """``POST /free`` — unload models / free VRAM (call before image/video runs)."""
        try:
            self._request("POST", "/free", json_body={"unload_models": bool(unload_models),
                                                      "free_memory": bool(free_memory)},
                          timeout=timeout)
            return True
        except ComfyError:
            if raise_on_error:
                raise
            return False

    # alias matching the ComfyUI endpoint name
    free = free_memory

    def free_if_idle(self, *, unload_models: bool = True, free_memory: bool = True,
                     timeout: float = 10.0, raise_on_error: bool = False) -> bool:
        """``POST /free`` only when ComfyUI's queue is idle.

        Used both by the worker's idle cleanup timer and immediately before each
        prompt submission.  Never unloads models while a job is running or
        pending, so an external/foreign ComfyUI job cannot be disrupted.
        """
        try:
            state = self.queue_state(timeout=min(max(float(timeout), 1.0), 3.0))
            if state.get("busy") or state.get("running_count") or state.get("pending_count"):
                return False
        except ComfyError:
            if raise_on_error:
                raise
            return False
        return self.free_memory(
            unload_models=unload_models, free_memory=free_memory,
            timeout=timeout, raise_on_error=raise_on_error,
        )

    def upload(self, image_path: str | Path, *, subfolder: str = "", overwrite: bool = True,
               type: str = "input", filename: str | None = None,
               timeout: float | None = None) -> dict:
        """Upload a local image to ComfyUI's input dir (``POST /upload/image``).

        Returns ``{name, subfolder, type, comfy_name, raw}`` where
        ``comfy_name`` is what ``LoadImage.image`` should reference.
        """
        path = Path(image_path)
        if not path.is_file():
            raise FileNotFoundError("要上传的图片不存在：%s" % path)
        name = filename or path.name
        data = path.read_bytes()
        form = {"overwrite": "true" if overwrite else "false", "type": type}
        if subfolder:
            form["subfolder"] = subfolder
        read_timeout = self.timeout if timeout is None else float(timeout)
        try:
            resp = self._client.post("/upload/image",
                                     files={"image": (name, data, "application/octet-stream")},
                                     data=form, timeout=self._timeout(max(read_timeout, 60.0)))
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            raise ComfyOffline("上传失败，连不上 ComfyUI %s：%s" % (self.base_url, exc),
                               url=self.base_url) from exc
        except httpx.TimeoutException as exc:
            raise ComfyTimeout("上传图片超时：%s" % path.name) from exc
        except httpx.TransportError as exc:
            raise ComfyError("上传图片网络错误：%s" % exc, kind="transport") from exc
        if resp.status_code >= 400:
            raise self._error_from_response(resp, "POST", "/upload/image")
        try:
            payload = resp.json() if resp.content.strip() else {}
        except Exception as exc:  # noqa: BLE001
            raise ComfyError("上传返回非 JSON：%r" % resp.content[:300]) from exc
        if not isinstance(payload, dict):
            payload = {}
        uploaded_name = str(payload.get("name") or name)
        sub = str(payload.get("subfolder") or subfolder or "")
        comfy_name = "%s/%s" % (sub, uploaded_name) if sub else uploaded_name
        return {"name": uploaded_name, "subfolder": sub,
                "type": str(payload.get("type") or type),
                "comfy_name": comfy_name, "raw": payload}

    def view(self, filename: str, *, subfolder: str = "", type: str = "output",
             timeout: float | None = None) -> bytes:
        """``GET /view`` — download output bytes."""
        if not filename:
            raise ComfyError("view 需要 filename")
        params = {"filename": filename, "subfolder": subfolder, "type": type}
        data = self._request("GET", "/view", params=params,
                             timeout=timeout if timeout is not None else max(self.timeout, 120.0),
                             expect_json=False)
        return data if isinstance(data, (bytes, bytearray)) else bytes(data or b"")

    def download(self, filename: str, dest_path: str | Path, *, subfolder: str = "",
                 type: str = "output", timeout: float | None = None) -> Path:
        """Download one output file to ``dest_path``; returns the local path."""
        data = self.view(filename, subfolder=subfolder, type=type, timeout=timeout)
        dest = Path(dest_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        return dest

    def download_outputs(self, entry: dict | None, dest_dir: str | Path, *,
                         kinds: Iterable[str] | None = None,
                         timeout: float | None = None) -> list[dict]:
        """Download every output reference in a history entry into ``dest_dir``."""
        refs = extract_output_refs(entry, kinds)
        out_dir = Path(dest_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        downloaded: list[dict] = []
        for ref in refs:
            if ref.get("local_path"):
                local = Path(ref["local_path"])
                downloaded.append({**ref, "path": str(local), "size": local.stat().st_size if local.is_file() else 0})
                continue
            filename = Path(ref.get("filename") or "output.bin").name
            if not filename:
                continue
            dest = out_dir / filename
            data = self.view(ref["filename"], subfolder=ref.get("subfolder") or "",
                             type=ref.get("type") or "output", timeout=timeout)
            dest.write_bytes(data)
            downloaded.append({**ref, "path": str(dest), "size": len(data)})
        return downloaded

    def run(self, graph: dict, *, save_dir: str | Path | None = None, kind: str | None = None,
            outputs: Iterable[str] | None = None, timeout: float = DEFAULT_WAIT_TIMEOUT,
            poll: float | None = None, extra_data: dict | None = None,
            prompt_id: str | None = None, meta: dict | None = None) -> dict:
        """One-shot submit + wait + download.

        Returns ``{prompt_id, status, kind, entry, outputs, downloaded, files, elapsed}``.
        Raises :class:`ComfyOutputMissing` when the run finished without outputs.
        """
        inferred = kind or infer_graph_kind(graph)
        submitted = self.prompt(graph, extra_data=extra_data, prompt_id=prompt_id)
        pid = submitted["prompt_id"]
        result = self.wait(pid, timeout=timeout, poll=poll)
        refs = extract_output_refs(result["entry"], outputs)
        if not refs:
            self._save_failure("run", {"prompt_id": pid, "graph": graph,
                                       "history": result["entry"], "error": "no outputs"})
            raise ComfyOutputMissing("任务 %s 完成但 history 里没有产物引用" % pid,
                                     prompt_id=pid, payload=result["entry"])
        downloaded: list[dict] = []
        files: list[str] = []
        if save_dir is not None:
            downloaded = self.download_outputs(result["entry"], save_dir, kinds=outputs)
            files = [d["path"] for d in downloaded]
        if meta is not None:
            meta.setdefault("prompt_id", pid)
            meta.setdefault("server", self.base_url)
            meta.setdefault("files", files)
            meta.setdefault("outputs", refs)
        return {
            "prompt_id": pid,
            "status": "success",
            "kind": inferred,
            "entry": result["entry"],
            "outputs": refs,
            "downloaded": downloaded,
            "files": files,
            "elapsed": result["elapsed"],
            "polls": result["polls"],
            "number": submitted.get("number"),
        }


__all__ = [
    "DEFAULT_BASE_URL", "DEFAULT_TIMEOUT", "DEFAULT_WAIT_TIMEOUT",
    "ComfyClient", "HealthResult", "ComfyError", "ComfyReject", "ComfyTimeout", "ComfyOffline",
    "ComfyCancelled", "ComfyOOM", "ComfyExecutionError", "ComfyOutputMissing",
    "infer_graph_kind", "extract_output_refs",
]
