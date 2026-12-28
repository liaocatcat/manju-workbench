"""Fake ComfyUI server smoke tests (hermetic, no GPU)."""
from __future__ import annotations

import json
import time

import httpx

from tests.fake_comfy import FakeComfy


def _submit(url: str, graph: dict) -> str:
    r = httpx.post(url + "/prompt", json={"prompt": graph, "client_id": "test"}, timeout=5)
    assert r.status_code == 200, r.text
    return r.json()["prompt_id"]


def _wait_history(url: str, pid: str, *, polls: int = 10, sleep: float = 0.02) -> dict:
    for _ in range(polls):
        h = httpx.get(f"{url}/history/{pid}", timeout=5).json()
        if pid in h:
            return h[pid]
        time.sleep(sleep)
    raise AssertionError("fake prompt never finished")


def test_success_image_and_video():
    with FakeComfy() as fake:
        img_graph = {"30": {"class_type": "SaveImage", "inputs": {}}}
        pid = _submit(fake.url, img_graph)
        entry = _wait_history(fake.url, pid)
        assert entry["status"]["status_str"] == "success"
        assert "images" in entry["outputs"]["30"]

        vid_graph = {"5": {"class_type": "SaveVideo", "inputs": {}}}
        pid2 = _submit(fake.url, vid_graph)
        entry2 = _wait_history(fake.url, pid2)
        assert "videos" in entry2["outputs"]["5"]

        # view returns bytes
        r = httpx.get(fake.url + "/view?filename=fake_00001_.png&type=output", timeout=5)
        assert r.status_code == 200 and r.content.startswith(b"\x89PNG")

        # free is counted
        httpx.post(fake.url + "/free", json={"unload_models": True, "free_memory": True}, timeout=5)
        assert fake.state.freed == 1
        assert len(fake.state.requests) == 2


def test_reject_and_error_paths():
    with FakeComfy() as fake:
        fake.state.behavior["fail_prompts"] = True
        fake.state.behavior["fail_mode"] = "reject"
        r = httpx.post(fake.url + "/prompt", json={"prompt": {"1": {"class_type": "X"}}}, timeout=5)
        assert r.status_code == 400
        assert "error" in r.json()

        fake.state.behavior["fail_mode"] = "error"
        pid = _submit(fake.url, {"1": {"class_type": "X"}})
        entry = _wait_history(fake.url, pid)
        assert entry["status"]["status_str"] == "error"


def test_empty_output_and_interrupt():
    with FakeComfy() as fake:
        fake.state.behavior["fail_prompts"] = True
        fake.state.behavior["fail_mode"] = "empty"
        pid = _submit(fake.url, {"1": {"class_type": "X"}})
        entry = _wait_history(fake.url, pid)
        assert entry["outputs"] == {}

        fake.state.reset()
        fake.state.behavior["fail_prompts"] = False
        fake.state.behavior["interrupt_delay_polls"] = 1
        pid2 = _submit(fake.url, {"1": {"class_type": "X"}})
        # poll -> interrupt happens
        h = httpx.get(f"{fake.url}/history/{pid2}", timeout=5).json()
        assert h[pid2]["status"]["status_str"] == "error"
        assert "execution_interrupted" in json.dumps(h[pid2]["status"]["messages"])
