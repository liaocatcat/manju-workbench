"""ComfyClient tests against FakeComfy (hermetic, random loopback port, no GPU)."""
from __future__ import annotations

import json
import time
from pathlib import Path

import httpx
import pytest

from app.adapters.comfy import (
    ComfyCancelled, ComfyClient, ComfyError, ComfyExecutionError, ComfyOOM,
    ComfyOffline, ComfyOutputMissing, ComfyReject, ComfyTimeout,
    extract_output_refs, infer_graph_kind,
)
from tests.fake_comfy import FakeComfy

SAVE_IMAGE_GRAPH = {
    "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "minimax_h3_image_pruned_w4a8.safetensors"}},
    "30": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": "test"}},
}
SAVE_VIDEO_GRAPH = {
    "5": {"class_type": "SaveVideo", "inputs": {"video": ["1", 0], "filename_prefix": "video/test"}},
}


def _client(fake: FakeComfy, **kw) -> ComfyClient:
    opts = dict(timeout=5.0, retries=0, poll_interval=0.01)
    opts.update(kw)
    return ComfyClient(fake.url, **opts)


def _calls(fake: FakeComfy, method: str, path: str) -> list[dict]:
    return [c for c in fake.state.calls if c["method"] == method and c["path"] == path]


# --------------------------------------------------------------------------- discovery-ish methods
def test_health_stats_queue_models_object_info():
    with FakeComfy() as fake:
        c = _client(fake)
        h = c.health()
        assert h["online"] is True and h["url"] == fake.url
        assert h["version"] == "fake-0.0" and h["vram_free_gb"] == 19.0
        stats = c.system_stats()
        assert stats["system"]["comfyui_version"] == "fake-0.0"
        q = c.queue()
        assert q == {"queue_running": [], "queue_pending": []}
        qs = c.queue_state()
        assert qs["busy"] is False and qs["running"] == [] and qs["pending"] == []
        kinds = c.models()
        assert "diffusion_models" in kinds and "loras" in kinds
        assert "pika_h3_flex_ref2va_v1_bf16.safetensors" in c.models("loras")
        all_models = c.models_all(["vae"])
        assert "minimax_h3_video_vae_fp16.safetensors" in all_models["vae"]
        oi = c.object_info()
        assert "KSampler" in oi and "MiniMaxH3ReferenceToVideo" in oi
        assert len(oi) >= 100
        one = c.object_info("KSampler")
        assert "KSampler" in one and "required" in one["KSampler"]["input"]
        assert c.node_info("KSampler")["input"]["required"]["model"][0] == "MODEL"
        assert "KSampler" in c.node_names()
        # node info is cached; refresh hits the server again
        n_before = len(_calls(fake, "GET", "/object_info/KSampler"))
        c.object_info("KSampler")
        assert len(_calls(fake, "GET", "/object_info/KSampler")) == n_before
        c.object_info("KSampler", refresh=True)
        assert len(_calls(fake, "GET", "/object_info/KSampler")) == n_before + 1
        assert c.history() == {}


def test_infer_graph_kind_and_extract_refs():
    assert infer_graph_kind(SAVE_IMAGE_GRAPH) == "image"
    assert infer_graph_kind(SAVE_VIDEO_GRAPH) == "video"
    # H3 image conditioning must not be mistaken for a video graph
    h3img = {"1": {"class_type": "MiniMaxH3ImageConditioning", "inputs": {}},
             "2": {"class_type": "SaveImage", "inputs": {}}}
    assert infer_graph_kind(h3img) == "image"
    refs = extract_output_refs({"outputs": {"30": {"images": [{"filename": "a.png", "subfolder": "", "type": "output"}]}}})
    assert refs == [{"filename": "a.png", "subfolder": "", "type": "output", "node_id": "30", "kind": "images"}]
    refs2 = extract_output_refs({"outputs": {"5": {"videos": [{"filename": "a.mp4", "subfolder": "s", "type": "output"}]}}})
    assert refs2[0]["kind"] == "videos" and refs2[0]["subfolder"] == "s"
    # singular kind aliases (stages.py passes kind="image"/"video")
    assert len(extract_output_refs({"outputs": {"30": {"images": [{"filename": "a.png"}]}}}, ["image"])) == 1
    assert len(extract_output_refs({"outputs": {"5": {"videos": [{"filename": "a.mp4"}]}}}, ["video"])) == 1
    assert extract_output_refs({"outputs": {"5": {"videos": [{"filename": "a.mp4"}]}}}, ["image"]) == []


def test_health_is_truthy_only_when_online():
    with FakeComfy() as fake:
        c = _client(fake)
        h = c.health()
        assert h and h["online"] is True and isinstance(h, dict)
    off = ComfyClient("http://127.0.0.1:9", timeout=0.3, connect_timeout=0.2, retries=0)
    h2 = off.health(timeout=0.3)
    assert not h2 and h2["online"] is False and h2["code"] == "E_COMFY_OFFLINE"


# --------------------------------------------------------------------------- submit / wait / download
def test_prompt_submit_wait_download_run(tmp_path):
    with FakeComfy() as fake:
        c = _client(fake, client_id="manju-test-client")
        res = c.prompt(SAVE_IMAGE_GRAPH, extra_data={"source": "unit-test"})
        assert set(res) >= {"prompt_id", "number", "node_errors", "raw"}
        assert res["number"] == 1 and res["node_errors"] == {}
        body = fake.state.requests[-1]
        assert body["prompt"] == SAVE_IMAGE_GRAPH
        assert body["client_id"] == "manju-test-client"
        assert body["extra_data"] == {"source": "unit-test"}
        pid = res["prompt_id"]
        assert pid in c.owned_prompts

        waited = c.wait(pid, timeout=5.0, poll=0.01)
        assert waited["status"] == "success" and waited["prompt_id"] == pid
        assert waited["outputs"][0]["filename"] == "fake_00001_.png"
        assert waited["outputs"][0]["node_id"] == "30"
        entry = c.history_entry(pid)
        assert entry["status"]["status_str"] == "success"
        assert entry["status"]["messages"][0][0] == "execution_start"
        assert "timestamp" in entry["status"]["messages"][0][1]
        # download via /view
        data = c.view("fake_00001_.png")
        assert data.startswith(b"\x89PNG")
        dest = c.download("fake_00001_.png", tmp_path / "sub" / "out.png")
        assert dest.is_file() and dest.read_bytes().startswith(b"\x89PNG")
        dl = c.download_outputs(entry, tmp_path / "dl")
        assert len(dl) == 1 and Path(dl[0]["path"]).stat().st_size > 1000

        # one-shot run()
        meta: dict = {}
        run = c.run(SAVE_IMAGE_GRAPH, save_dir=tmp_path / "run", poll=0.01, timeout=5.0, meta=meta)
        assert run["kind"] == "image" and run["status"] == "success"
        assert len(run["files"]) == 1 and Path(run["files"][0]).is_file()
        assert meta["prompt_id"] == run["prompt_id"] and meta["files"] == run["files"]
        assert meta["server"] == fake.url and meta["outputs"]

        # submit() convenience returns the prompt id
        pid2 = c.submit(SAVE_VIDEO_GRAPH)
        assert isinstance(pid2, str) and pid2
        run2 = c.run(SAVE_VIDEO_GRAPH, save_dir=tmp_path / "run_v", poll=0.01, timeout=5.0)
        assert run2["kind"] == "video" and Path(run2["files"][0]).suffix == ".mp4"


def test_prompt_local_validation():
    c = ComfyClient("http://127.0.0.1:9", timeout=0.3, connect_timeout=0.2, retries=0)
    with pytest.raises(ComfyError):
        c.prompt({})
    with pytest.raises(ComfyError):
        c.prompt({"1": {"inputs": {}}})
    # structurally valid graph reaches the transport → offline error
    with pytest.raises(ComfyOffline):
        c.prompt({"1": {"class_type": "X"}})
    c.close()


def test_reject_400_and_200():
    with FakeComfy() as fake:
        c = _client(fake)
        fake.state.behavior.update(fail_prompts=True, fail_mode="reject")
        with pytest.raises(ComfyReject) as exc:
            c.prompt(SAVE_IMAGE_GRAPH)
        e = exc.value
        assert e.code == "E_COMFY_REJECT" and e.kind == "reject" and e.http_status == 422
        assert e.status_code == 400 and e.node_errors
        assert "missing model" in str(e)
        assert fake.state.prompts == {}  # nothing queued
        # 200 body with error → still ComfyReject
        fake.state.behavior["reject_status"] = 200
        with pytest.raises(ComfyReject):
            c.prompt(SAVE_IMAGE_GRAPH)
        # structured error dict for API layer
        d = e.to_dict()
        assert d["code"] == "E_COMFY_REJECT" and d["kind"] == "reject" and d["fix"]


def test_execution_error_and_oom():
    with FakeComfy() as fake:
        c = _client(fake)
        fake.state.behavior.update(fail_prompts=True, fail_mode="error")
        pid = c.submit(SAVE_IMAGE_GRAPH)
        with pytest.raises(ComfyExecutionError) as exc:
            c.wait(pid, timeout=5.0, poll=0.01)
        assert exc.value.code == "E_INTERNAL" and exc.value.kind == "execution"
        assert exc.value.prompt_id == pid
        assert exc.value.payload["status"]["status_str"] == "error"

        fake.state.behavior["fail_mode"] = "oom"
        pid2 = c.submit(SAVE_IMAGE_GRAPH)
        with pytest.raises(ComfyOOM) as exc2:
            c.wait(pid2, timeout=5.0, poll=0.01)
        assert exc2.value.code == "E_OOM" and exc2.value.kind == "oom"
        assert "out of memory" in str(exc2.value).lower() or "显存" in str(exc2.value)


def test_empty_output_wait_and_run():
    with FakeComfy() as fake:
        c = _client(fake)
        fake.state.behavior.update(fail_prompts=True, fail_mode="empty")
        pid = c.submit(SAVE_IMAGE_GRAPH)
        res = c.wait(pid, timeout=5.0, poll=0.01)
        assert res["status"] == "success" and res["outputs"] == []
        with pytest.raises(ComfyOutputMissing) as exc:
            c.run(SAVE_IMAGE_GRAPH, poll=0.01, timeout=5.0)
        assert exc.value.code == "E_OUTPUT_MISSING"


def test_timeout_raises_comfy_timeout():
    with FakeComfy() as fake:
        c = _client(fake)
        fake.state.behavior["hang"] = True
        pid = c.submit(SAVE_IMAGE_GRAPH)
        t0 = time.monotonic()
        with pytest.raises(ComfyTimeout) as exc:
            c.wait(pid, timeout=0.15, poll=0.02)
        assert time.monotonic() - t0 < 2.0
        assert exc.value.code == "E_TIMEOUT" and exc.value.kind == "timeout"
        assert exc.value.prompt_id == pid
        assert exc.value.payload["polls"] >= 1


# --------------------------------------------------------------------------- cancel / interrupt semantics
def test_cancel_pending_deletes_only_own_prompt():
    with FakeComfy() as fake:
        c = _client(fake)
        pid = c.submit(SAVE_IMAGE_GRAPH)
        res = c.cancel(pid)
        assert res["action"] == "deleted"
        assert fake.state.deleted == [pid]
        assert fake.state.queue_pending == []
        assert fake.state.interrupted == []
        assert _calls(fake, "POST", "/interrupt") == []
        assert _calls(fake, "POST", "/queue")[-1]["body"] == {"delete": [pid]}
        # already gone → not_found (still no interrupt)
        res2 = c.cancel(pid)
        assert res2["action"] == "not_found"
        assert _calls(fake, "POST", "/interrupt") == []
        # finished prompt → already_finished
        pid2 = c.submit(SAVE_IMAGE_GRAPH)
        c.wait(pid2, timeout=5.0, poll=0.01)
        res3 = c.cancel(pid2)
        assert res3["action"] == "already_finished" and res3["status"] == "success"


def test_cancel_running_interrupts_targeted_and_wait_cancelled():
    with FakeComfy() as fake:
        c = _client(fake)
        pid = c.submit(SAVE_IMAGE_GRAPH)
        # simulate the job moving to running
        fake.state.queue_running.append([1, pid, SAVE_IMAGE_GRAPH, {}, []])
        fake.state.queue_pending[:] = [it for it in fake.state.queue_pending if it[1] != pid]
        res = c.cancel(pid)
        assert res["action"] == "interrupted"
        assert fake.state.interrupted == [pid]
        assert fake.state.queue_running == []
        interrupt_calls = _calls(fake, "POST", "/interrupt")
        assert len(interrupt_calls) == 1
        assert interrupt_calls[0]["body"] == {"prompt_id": pid}
        with pytest.raises(ComfyCancelled) as exc:
            c.wait(pid, timeout=5.0, poll=0.01)
        assert exc.value.code == "E_CANCELLED" and exc.value.kind == "cancelled"
        assert exc.value.prompt_id == pid


def test_foreign_prompt_never_interrupted_and_recovery_register():
    with FakeComfy() as fake:
        c = _client(fake)
        fake.state.behavior["busy_foreign"] = True
        foreign = fake.state.foreign_prompt_id
        qs = c.queue_state()
        assert qs["busy"] is True and qs["running"] == [foreign]
        # unowned foreign prompt: cancel / interrupt are skipped without any /interrupt POST
        assert c.cancel(foreign)["action"] == "skipped"
        assert c.cancel(foreign)["reason"] == "not_owned"
        assert c.interrupt(foreign)["action"] == "skipped"
        assert c.interrupt(foreign)["reason"] == "not_owned"
        assert _calls(fake, "POST", "/interrupt") == []
        assert fake.state.interrupted == []
        # global interrupt is refused unless force=True
        with pytest.raises(ComfyError) as exc:
            c.interrupt()
        assert exc.value.kind == "safety"
        assert _calls(fake, "POST", "/interrupt") == []
        # own pending prompt is still cancellable while a foreign job runs
        own = c.submit(SAVE_IMAGE_GRAPH)
        assert c.cancel(own)["action"] == "deleted"
        assert fake.state.interrupted == []
        # recovery: a new client can register ownership of a prompt id and cancel it
        fake.state.behavior["busy_foreign"] = False
        own2 = c.submit(SAVE_IMAGE_GRAPH)
        fake.state.queue_running.append([2, own2, SAVE_IMAGE_GRAPH, {}, []])
        fake.state.queue_pending[:] = [it for it in fake.state.queue_pending if it[1] != own2]
        c2 = _client(fake)
        assert c2.cancel(own2)["action"] == "skipped"  # not owned by c2
        c2.register_prompt(own2)
        assert c2.cancel(own2)["action"] == "interrupted"
        assert fake.state.interrupted == [own2]


# --------------------------------------------------------------------------- upload / view / free
def test_upload_view_download(tmp_path):
    with FakeComfy() as fake:
        c = _client(fake)
        src = tmp_path / "定妆_test.png"
        payload = b"\x89PNG\r\n\x1a\n" + b"payload" * 8
        src.write_bytes(payload)
        up = c.upload(src, subfolder="manju")
        assert up["name"] == "定妆_test.png" and up["subfolder"] == "manju"
        assert up["comfy_name"] == "manju/定妆_test.png"
        assert fake.state.uploads["manju/定妆_test.png"] == payload
        assert c.view("定妆_test.png", subfolder="manju", type="input") == payload
        dest = c.download("定妆_test.png", tmp_path / "copy.png", subfolder="manju", type="input")
        assert dest.read_bytes() == payload
        with pytest.raises(FileNotFoundError):
            c.upload(tmp_path / "nope.png")


def test_free_memory_semantics():
    with FakeComfy() as fake:
        c = _client(fake)
        assert c.free_memory() is True
        assert fake.state.freed == 1
        assert fake.state.free_payloads[-1] == {"unload_models": True, "free_memory": True}
        assert c.free(unload_models=False, free_memory=True) is True
        assert fake.state.free_payloads[-1] == {"unload_models": False, "free_memory": True}
        assert fake.state.freed == 2
    # offline: default returns False; raise_on_error surfaces ComfyOffline
    off = ComfyClient("http://127.0.0.1:9", timeout=0.3, connect_timeout=0.2, retries=0)
    assert off.free_memory() is False
    with pytest.raises(ComfyOffline):
        off.free_memory(raise_on_error=True)


def test_free_if_idle_skips_busy_queue():
    with FakeComfy() as fake:
        c = _client(fake)
        assert c.free_if_idle() is True
        assert fake.state.freed == 1
        assert fake.state.free_payloads[-1] == {"unload_models": True, "free_memory": True}
        # External/queued ComfyUI work: never unload models mid-job.
        fake.state.queue_running.append([1, "external", {}, [], []])
        assert c.free_if_idle() is False
        assert fake.state.freed == 1
        fake.state.queue_running.clear()
        assert c.free_if_idle() is True
        assert fake.state.freed == 2


# --------------------------------------------------------------------------- offline / retries
def test_offline_errors_and_health():
    c = ComfyClient("http://127.0.0.1:9", timeout=0.3, connect_timeout=0.2, retries=0)
    with pytest.raises(ComfyOffline) as exc:
        c.system_stats()
    assert exc.value.code == "E_COMFY_OFFLINE" and exc.value.kind == "offline"
    assert exc.value.url == "http://127.0.0.1:9"
    h = c.health(timeout=0.3)
    assert h["online"] is False and h["code"] == "E_COMFY_OFFLINE"


def test_retry_on_5xx_then_success():
    with FakeComfy() as fake:
        fake.state.behavior["transient_failures"] = 2
        c = _client(fake, retries=2, retry_backoff=0.01)
        stats = c.system_stats()
        assert stats["system"]["comfyui_version"] == "fake-0.0"
        # 3 GET attempts (2 failures + 1 success)
        assert len(_calls(fake, "GET", "/system_stats")) == 3
        # with retries=0 the 5xx surfaces as ComfyError with status_code
        fake.state.behavior["transient_failures"] = 1
        c0 = _client(fake, retries=0)
        with pytest.raises(ComfyError) as exc:
            c0.system_stats()
        assert exc.value.status_code == 503


def test_mock_transport_prompt_no_duplicate_submit_on_read_timeout():
    calls = {"system": 0, "prompt": 0, "prompt_connect": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/system_stats":
            calls["system"] += 1
            if calls["system"] == 1:
                raise httpx.ConnectError("transient connect", request=request)
            return httpx.Response(200, json={"system": {"comfyui_version": "mock"}, "devices": []})
        if request.url.path == "/prompt":
            calls["prompt"] += 1
            raise httpx.ReadTimeout("read timed out", request=request)
        return httpx.Response(404, json={"error": "not found"})

    c = ComfyClient("http://mock.local", timeout=1.0, retries=2, retry_backoff=0.0,
                    transport=httpx.MockTransport(handler))
    # GET retries on connect error and succeeds on the second attempt
    assert c.system_stats()["system"]["comfyui_version"] == "mock"
    assert calls["system"] == 2
    # POST /prompt read timeout must NOT be retried (job may already be queued)
    with pytest.raises(ComfyTimeout):
        c.prompt(SAVE_IMAGE_GRAPH)
    assert calls["prompt"] == 1

    # POST /prompt connect error (definitely not sent) is retried
    def handler2(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/prompt":
            calls["prompt_connect"] += 1
            if calls["prompt_connect"] == 1:
                raise httpx.ConnectError("refused", request=request)
            return httpx.Response(200, json={"prompt_id": "p-1", "number": 1, "node_errors": {}})
        return httpx.Response(404, json={})

    c2 = ComfyClient("http://mock.local", timeout=1.0, retries=2, retry_backoff=0.0,
                     transport=httpx.MockTransport(handler2))
    res = c2.prompt(SAVE_IMAGE_GRAPH)
    assert res["prompt_id"] == "p-1" and calls["prompt_connect"] == 2


# --------------------------------------------------------------------------- misc
def test_base_url_injection_env_and_context_manager(monkeypatch):
    with FakeComfy() as fake:
        # trailing slash is normalised; custom client_id accepted
        c = ComfyClient(fake.url + "/", client_id="cid-1", retries=0, timeout=5.0)
        assert c.base_url == fake.url and c.url == fake.url
        assert c.client_id == "cid-1"
        assert "ComfyClient(" in repr(c)
        with c as ctx:
            assert ctx is c
            assert ctx.health()["online"] is True
        # env fallback COMFY_URL
        monkeypatch.setenv("COMFY_URL", fake.url)
        c2 = ComfyClient()
        assert c2.base_url == fake.url
        assert c2.health()["online"] is True
        c2.close()
        # bare host:port gets http://
        c3 = ComfyClient(fake.url.replace("http://", ""))
        assert c3.base_url == fake.url
        c3.close()


def test_save_failures_to_log_dir(tmp_path):
    with FakeComfy() as fake:
        log_dir = tmp_path / "logs"
        c = _client(fake, failure_dir=log_dir, save_failures=True)
        fake.state.behavior.update(fail_prompts=True, fail_mode="reject")
        with pytest.raises(ComfyReject):
            c.prompt(SAVE_IMAGE_GRAPH)
        files = list(log_dir.glob("fail_submit_*.json"))
        assert len(files) == 1
        data = json.loads(files[0].read_text(encoding="utf-8"))
        assert data["stage"] == "submit" and data["server"] == fake.url and "graph" in data
        fake.state.behavior.update(fail_mode="error")
        pid = c.submit(SAVE_IMAGE_GRAPH)
        with pytest.raises(ComfyExecutionError):
            c.wait(pid, timeout=5.0, poll=0.01)
        assert list(log_dir.glob("fail_wait_*.json"))


def test_structured_error_to_dict_and_timeout_payload():
    e = ComfyTimeout("t", prompt_id="p1", payload={"polls": 3})
    d = e.to_dict()
    assert d["code"] == "E_TIMEOUT" and d["kind"] == "timeout" and d["prompt_id"] == "p1"
    assert d["details"] == {"polls": 3}
    r = ComfyReject("bad", status_code=400, payload={"error": {"message": "x"}})
    assert r.to_dict()["http_status"] == 400 and r.to_dict()["fix"]
