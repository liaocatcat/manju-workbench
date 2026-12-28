"""Tests for the infinite canvas backend (design contract §1).

The canvas router is spliced into the test app before the ``/api/{rest:path}``
catch-all until the lead wires it into ``app.main`` (same approach as
``tests/test_workflow_import.py``).  Hermetic: ``manju_env`` temp home only.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.core import canvas_doc


# ===========================================================================
# Fixtures / helpers
# ===========================================================================
def _build_client(st):
    from app.api.routes_canvas import router as canvas_router
    from app.main import create_app

    app = create_app(st)
    # Lead wires the router in app.main; until then splice it before the
    # /api catch-all so tests exercise the real app error handlers.
    if not any(getattr(r, "path", "") == "/api/projects/{pid}/canvas"
               for r in app.router.routes):
        routes = list(canvas_router.routes)
        inserted = False
        for i, r in enumerate(app.router.routes):
            if getattr(r, "path", "") == "/api/{rest:path}":
                app.router.routes[i:i] = routes
                inserted = True
                break
        if not inserted:
            app.router.routes.extend(routes)
    return app


@pytest.fixture()
def canvas_client(manju_env):
    st, token = manju_env
    app = _build_client(st)
    with TestClient(app) as c:
        c.headers.update({"X-Manju-Token": token})
        yield c, st


def _new_project(client) -> str:
    r = client.post("/api/projects", json={"title": "画布测试"})
    assert r.status_code == 201, r.text
    return r.json()["data"]["project"]["id"]


def _get(client, pid):
    r = client.get(f"/api/projects/{pid}/canvas")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True, body
    return body["data"]


def _ops(client, pid, ops, **extra):
    r = client.post(f"/api/projects/{pid}/canvas/ops", json={"ops": ops, **extra})
    return r


def _ops_ok(client, pid, ops, **extra):
    r = _ops(client, pid, ops, **extra)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True, body
    return body["data"]


# ===========================================================================
# 1. Default document
# ===========================================================================
def test_get_default_canvas(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)

    data = _get(client, pid)
    assert data["version"] == 0
    assert data["doc"] == {
        "schema_version": 1,
        "viewport": {"x": 0, "y": 0, "zoom": 1.0},
        "nodes": [],
        "edges": [],
    }
    assert "exists" not in data

    # Unknown project → 404 from creative_docs.
    r = client.get("/api/projects/p_missing/canvas")
    assert r.status_code == 404, r.text
    assert r.json()["error"]["code"] == "E_NOT_FOUND"


# ===========================================================================
# 2. PUT save / read back / persist across app instances / conflicts
# ===========================================================================
def test_put_canvas_save_read_and_persist(canvas_client):
    client, st = canvas_client
    pid = _new_project(client)

    doc = {
        "schema_version": 1,
        "viewport": {"x": 12, "y": -8, "zoom": 0.75},
        "nodes": [
            {"id": "n_a", "type": "text", "title": "笔记", "x": 10, "y": 20,
             "w": 300, "h": 160, "color": "#ff0", "data": {"text": "你好"}},
            {"id": "n_b", "type": "custom_widget", "title": "未知类型"},
        ],
        "edges": [
            {"id": "e_1", "from": "n_a", "to": "n_b", "label": "连到",
             "style": {"stroke": "#fff"}},
        ],
    }
    r = client.put(f"/api/projects/{pid}/canvas", json={"doc": doc})
    assert r.status_code == 200, r.text
    saved = r.json()["data"]
    assert saved["version"] == 1
    assert saved["doc"]["viewport"] == {"x": 12, "y": -8, "zoom": 0.75}
    assert [n["id"] for n in saved["doc"]["nodes"]] == ["n_a", "n_b"]
    # Unknown node types are allowed (front-end renders them as notes).
    assert saved["doc"]["nodes"][1]["type"] == "custom_widget"
    # Defaults filled in.
    n_b = saved["doc"]["nodes"][1]
    assert n_b["x"] == 0 and n_b["y"] == 0
    assert n_b["w"] == 240 and n_b["h"] == 140
    assert n_b["ref_id"] is None and n_b["collapsed"] is False
    assert n_b["data"] == {}
    assert saved["doc"]["edges"][0]["from_port"] == "out"
    assert saved["doc"]["edges"][0]["to_port"] == "in"

    # GET returns the same document + version.
    again = _get(client, pid)
    assert again["version"] == 1
    assert again["doc"] == saved["doc"]

    # Second save with the right base_version increments the version.
    doc2 = {**saved["doc"], "viewport": {"x": 1, "y": 2, "zoom": 2.5}}
    r = client.put(f"/api/projects/{pid}/canvas",
                   json={"doc": doc2, "base_version": 1})
    assert r.status_code == 200, r.text
    saved2 = r.json()["data"]
    assert saved2["version"] == 2
    assert saved2["doc"]["viewport"]["zoom"] == 2.5

    # Stale base_version → 409 E_CONFLICT.
    r = client.put(f"/api/projects/{pid}/canvas",
                   json={"doc": doc2, "base_version": 1})
    assert r.status_code == 409, r.text
    err = r.json()
    assert err["ok"] is False
    assert err["error"]["code"] == "E_CONFLICT"
    assert err["error"]["details"]["current_version"] == 2

    # Invalid document (edge to a missing node) → 422 and nothing written.
    bad = {
        "schema_version": 1,
        "viewport": {"x": 0, "y": 0, "zoom": 1},
        "nodes": [{"id": "n_only"}],
        "edges": [{"id": "e_bad", "from": "n_only", "to": "n_missing"}],
    }
    r = client.put(f"/api/projects/{pid}/canvas", json={"doc": bad})
    assert r.status_code == 422, r.text
    assert r.json()["error"]["code"] == "E_VALIDATION"
    assert _get(client, pid)["version"] == 2

    # Persistence: a brand-new app instance over the same data dir sees it.
    app2 = _build_client(st)
    with TestClient(app2) as c2:
        c2.headers.update({"X-Manju-Token": "whatever"})
        data = c2.get(f"/api/projects/{pid}/canvas").json()["data"]
    assert data["version"] == 2
    assert data["doc"] == saved2["doc"]
    assert data["doc"]["nodes"][0]["data"] == {"text": "你好"}


# ===========================================================================
# 3. Ops: nodes / edges / cascade delete
# ===========================================================================
def test_ops_add_update_delete_nodes_and_edges(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)

    # --- add nodes (one auto id, one explicit) ---------------------------
    data = _ops_ok(client, pid, [
        {"op": "add_node", "node": {"type": "note", "title": "第一", "x": 5, "y": 6}},
        {"op": "add_node", "node": {"id": "n_custom", "type": "image",
                                    "title": "第二", "w": 320, "h": 180,
                                    "data": {"path": "a.png"}}},
    ])
    assert len(data["created_ids"]) == 2
    auto_id, custom_id = data["created_ids"]
    assert auto_id.startswith("n_") and custom_id == "n_custom"
    assert data["version"] == 1
    nodes = {n["id"]: n for n in data["doc"]["nodes"]}
    assert set(nodes) == {auto_id, "n_custom"}
    assert nodes[auto_id]["type"] == "note"
    assert nodes[auto_id]["title"] == "第一"
    assert nodes[auto_id]["x"] == 5 and nodes[auto_id]["y"] == 6
    assert nodes[auto_id]["w"] == 240 and nodes[auto_id]["h"] == 140
    assert nodes[auto_id]["collapsed"] is False and nodes[auto_id]["data"] == {}
    assert nodes["n_custom"]["w"] == 320 and nodes["n_custom"]["data"] == {"path": "a.png"}

    # --- add edges -------------------------------------------------------
    data = _ops_ok(client, pid, [
        {"op": "add_edge", "edge": {"from": auto_id, "to": "n_custom",
                                    "label": "连", "from_port": "out2"}},
        {"op": "add_edge", "edge": {"id": "e_custom", "from": "n_custom", "to": auto_id}},
    ])
    assert len(data["created_ids"]) == 2
    e_auto, e_custom = data["created_ids"]
    assert e_auto.startswith("e_") and e_custom == "e_custom"
    edges = {e["id"]: e for e in data["doc"]["edges"]}
    assert edges[e_auto]["from"] == auto_id and edges[e_auto]["to"] == "n_custom"
    assert edges[e_auto]["from_port"] == "out2"
    assert edges[e_auto]["to_port"] == "in"
    assert edges[e_auto]["label"] == "连"
    assert edges[e_auto]["style"] == {}
    assert edges[e_custom]["from_port"] == "out"

    # --- update node -----------------------------------------------------
    data = _ops_ok(client, pid, [
        {"op": "update_node", "id": "n_custom",
         "patch": {"title": "改名", "color": "#00ff00", "collapsed": True,
                   "x": 100, "data": {"path": "b.png", "tag": 1}}},
    ])
    n = next(n for n in data["doc"]["nodes"] if n["id"] == "n_custom")
    assert n["title"] == "改名" and n["color"] == "#00ff00"
    assert n["collapsed"] is True and n["x"] == 100
    assert n["data"] == {"path": "b.png", "tag": 1}
    assert n["y"] == 0 and n["w"] == 320  # untouched fields keep values

    # --- update edge -----------------------------------------------------
    data = _ops_ok(client, pid, [
        {"op": "update_edge", "id": e_auto,
         "patch": {"label": "新标签", "to_port": "in2",
                   "style": {"stroke": "#f00"}}},
    ])
    e = next(e for e in data["doc"]["edges"] if e["id"] == e_auto)
    assert e["label"] == "新标签" and e["to_port"] == "in2"
    assert e["style"] == {"stroke": "#f00"}
    assert e["from"] == auto_id and e["to"] == "n_custom"

    # --- delete edge -----------------------------------------------------
    data = _ops_ok(client, pid, [{"op": "delete_edge", "id": e_custom}])
    assert [e["id"] for e in data["doc"]["edges"]] == [e_auto]

    # --- delete node cascades to associated edges ------------------------
    data = _ops_ok(client, pid, [
        {"op": "delete_node", "id": "n_custom"},
    ])
    assert [n["id"] for n in data["doc"]["nodes"]] == [auto_id]
    assert data["doc"]["edges"] == []  # e_auto referenced n_custom → removed
    assert data["created_ids"] == []


def test_delete_node_removes_incoming_and_outgoing_edges(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)
    data = _ops_ok(client, pid, [
        {"op": "add_node", "node": {"id": "n1"}},
        {"op": "add_node", "node": {"id": "n2"}},
        {"op": "add_node", "node": {"id": "n3"}},
        {"op": "add_edge", "edge": {"id": "e12", "from": "n1", "to": "n2"}},
        {"op": "add_edge", "edge": {"id": "e21", "from": "n2", "to": "n1"}},
        {"op": "add_edge", "edge": {"id": "e23", "from": "n2", "to": "n3"}},
    ])
    assert {e["id"] for e in data["doc"]["edges"]} == {"e12", "e21", "e23"}

    data = _ops_ok(client, pid, [{"op": "delete_node", "id": "n2"}])
    assert {n["id"] for n in data["doc"]["nodes"]} == {"n1", "n3"}
    assert [e["id"] for e in data["doc"]["edges"]] == []


# ===========================================================================
# 4. set_viewport
# ===========================================================================
def test_set_viewport_and_zoom_clamp(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)

    data = _ops_ok(client, pid, [{"op": "set_viewport", "x": 100, "y": -50, "zoom": 2.5}])
    assert data["doc"]["viewport"] == {"x": 100, "y": -50, "zoom": 2.5}

    data = _ops_ok(client, pid, [{"op": "set_viewport", "zoom": 9}])
    assert data["doc"]["viewport"]["zoom"] == 3.0
    assert data["doc"]["viewport"]["x"] == 100  # untouched

    data = _ops_ok(client, pid, [{"op": "set_viewport", "zoom": 0.01}])
    assert data["doc"]["viewport"]["zoom"] == 0.2

    data = _ops_ok(client, pid, [{"op": "set_viewport", "x": -3.5, "y": 4.25}])
    assert data["doc"]["viewport"] == {"x": -3.5, "y": 4.25, "zoom": 0.2}

    # PUT also clamps an out-of-range zoom instead of rejecting it.
    doc = data["doc"]
    doc["viewport"]["zoom"] = 10
    r = client.put(f"/api/projects/{pid}/canvas", json={"doc": doc})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["doc"]["viewport"]["zoom"] == 3.0


# ===========================================================================
# 5. Validation errors (422) + atomicity
# ===========================================================================
def test_ops_validation_errors_leave_document_untouched(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)

    base = _ops_ok(client, pid, [
        {"op": "add_node", "node": {"id": "n1"}},
        {"op": "add_node", "node": {"id": "n2"}},
        {"op": "add_edge", "edge": {"id": "e1", "from": "n1", "to": "n2"}},
    ])
    version = base["version"]
    snapshot = base["doc"]

    cases = [
        # unknown op
        ([{"op": "nope"}], "未知 op"),
        # missing / bad op field
        ([{"node": {"id": "n3"}}], "op"),
        # update / delete unknown node
        ([{"op": "update_node", "id": "n_missing", "patch": {"title": "x"}}], "节点不存在"),
        ([{"op": "delete_node", "id": "n_missing"}], "节点不存在"),
        # update unknown edge / delete unknown edge
        ([{"op": "update_edge", "id": "e_missing", "patch": {"label": "x"}}], "边不存在"),
        ([{"op": "delete_edge", "id": "e_missing"}], "边不存在"),
        # add edge referencing missing nodes
        ([{"op": "add_edge", "edge": {"from": "n1", "to": "n_missing"}}], "不存在的节点"),
        ([{"op": "add_edge", "edge": {"from": "n_missing", "to": "n1"}}], "不存在的节点"),
        # edge update to a missing node
        ([{"op": "update_edge", "id": "e1", "patch": {"to": "n_missing"}}], "不存在的节点"),
        # duplicate ids
        ([{"op": "add_node", "node": {"id": "n1"}}], "已存在"),
        ([{"op": "add_edge", "edge": {"id": "e1", "from": "n1", "to": "n2"}}], "已存在"),
        # unknown fields
        ([{"op": "update_node", "id": "n1", "patch": {"bogus": 1}}], "未知字段"),
        ([{"op": "update_node", "id": "n1", "patch": {"id": "n9"}}], "不可修改"),
        ([{"op": "add_node", "node": {"id": "n3", "bogus": 1}}], "未知字段"),
        # type checks
        ([{"op": "update_node", "id": "n1", "patch": {"x": "abc"}}], "数字"),
        ([{"op": "update_node", "id": "n1", "patch": {"title": 5}}], "字符串"),
        ([{"op": "update_node", "id": "n1", "patch": {"collapsed": "yes"}}], "布尔"),
        ([{"op": "add_node", "node": {"type": 123}}], "字符串"),
        ([{"op": "set_viewport", "zoom": "big"}], "数字"),
        ([{"op": "set_viewport", "x": "abc"}], "数字"),
    ]
    for ops, needle in cases:
        r = _ops(client, pid, ops)
        assert r.status_code == 422, (ops, r.status_code, r.text)
        err = r.json()
        assert err["ok"] is False
        assert err["error"]["code"] == "E_VALIDATION"
        assert needle in err["error"]["message"], (ops, err["error"]["message"])

    # Atomic batch: a valid add_node followed by a bad op writes nothing.
    r = _ops(client, pid, [
        {"op": "add_node", "node": {"id": "n_should_not_exist"}},
        {"op": "delete_node", "id": "n_missing"},
    ])
    assert r.status_code == 422, r.text

    after = _get(client, pid)
    assert after["version"] == version
    assert after["doc"] == snapshot

    # Body / ops shape errors.
    assert client.post(f"/api/projects/{pid}/canvas/ops", json={"ops": "nope"}).status_code == 422
    assert client.post(f"/api/projects/{pid}/canvas/ops", json={}).status_code == 422
    assert _get(client, pid)["version"] == version


def test_ops_missing_node_and_edge_payloads(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)
    for ops in (
        [{"op": "add_node"}],
        [{"op": "add_node", "node": "not-an-object"}],
        [{"op": "add_edge"}],
        [{"op": "add_edge", "edge": {"from": "n1"}}],
        [{"op": "update_node", "id": "n1"}],
        [{"op": "update_node", "id": "n1", "patch": "x"}],
        [{"op": "update_edge", "id": "e1"}],
        [{"op": "update_edge", "id": "e1", "patch": []}],
    ):
        r = _ops(client, pid, ops)
        assert r.status_code == 422, (ops, r.status_code, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"


# ===========================================================================
# 6. Version conflicts through ops
# ===========================================================================
def test_ops_version_conflict_409(canvas_client):
    client, _st = canvas_client
    pid = _new_project(client)

    data = _ops_ok(client, pid, [{"op": "add_node", "node": {"id": "n1"}}])
    assert data["version"] == 1

    # Stale base_version → 409, and no node is added.
    r = _ops(client, pid, [{"op": "add_node", "node": {"id": "n2"}}], base_version=0)
    assert r.status_code == 409, r.text
    err = r.json()
    assert err["ok"] is False
    assert err["error"]["code"] == "E_CONFLICT"
    assert err["error"]["details"]["current_version"] == 1
    assert [n["id"] for n in _get(client, pid)["doc"]["nodes"]] == ["n1"]

    # Current base_version succeeds.
    data = _ops_ok(client, pid, [{"op": "add_node", "node": {"id": "n2"}}], base_version=1)
    assert data["version"] == 2
    assert [n["id"] for n in data["doc"]["nodes"]] == ["n1", "n2"]

    # Bad base_version types → 422 (not 500).
    for bad in ("1", True, 1.5, -1):
        r = _ops(client, pid, [{"op": "set_viewport", "x": 1}], base_version=bad)
        assert r.status_code == 422, (bad, r.status_code, r.text)
        assert r.json()["error"]["code"] == "E_VALIDATION"
    r = client.put(f"/api/projects/{pid}/canvas", json={"doc": canvas_doc.default_canvas(), "base_version": "x"})
    assert r.status_code == 422
    # Stale PUT through the same path also conflicts.
    r = client.put(f"/api/projects/{pid}/canvas",
                   json={"doc": canvas_doc.default_canvas(), "base_version": 1})
    assert r.status_code == 409


# ===========================================================================
# 7. Core unit checks (no HTTP)
# ===========================================================================
def test_canvas_doc_normalize_defaults_and_apply_unit():
    default = canvas_doc.default_canvas()
    assert default == {
        "schema_version": 1,
        "viewport": {"x": 0, "y": 0, "zoom": 1.0},
        "nodes": [],
        "edges": [],
    }
    # normalize fills defaults and keeps unknown node types.
    doc = canvas_doc.normalize_doc({
        "nodes": [{"id": "n1", "type": "whatever", "data": {"k": [1, 2]}}],
        "edges": [],
    })
    n = doc["nodes"][0]
    assert n["type"] == "whatever"
    assert n["w"] == 240 and n["h"] == 140
    assert n["data"] == {"k": [1, 2]}
    assert doc["schema_version"] == 1

    # Pure apply_ops: original doc untouched; created ids collected.
    before = canvas_doc.default_canvas()
    new_doc, created = canvas_doc.apply_ops(before, [
        {"op": "add_node", "node": {"title": "a"}},
        {"op": "set_viewport", "zoom": 99},
    ])
    assert before["nodes"] == [] and before["viewport"]["zoom"] == 1.0
    assert len(new_doc["nodes"]) == 1 and created[0].startswith("n_")
    assert new_doc["viewport"]["zoom"] == 3.0

    # Unknown op / missing id raise ValidationError without mutating input.
    with pytest.raises(canvas_doc.ValidationError):
        canvas_doc.apply_ops(before, [{"op": "nope"}])
    with pytest.raises(canvas_doc.ValidationError):
        canvas_doc.apply_ops(before, [{"op": "delete_node", "id": "n_missing"}])
    with pytest.raises(canvas_doc.ValidationError):
        canvas_doc.normalize_doc({"nodes": [{"id": "n1"}, {"id": "n1"}]})
    with pytest.raises(canvas_doc.ValidationError):
        canvas_doc.normalize_doc({"schema_version": 2})
