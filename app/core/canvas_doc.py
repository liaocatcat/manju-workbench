"""Infinite canvas document: schema, defaults, validation and ops application.

The canvas document lives in ``creative_docs`` with ``kind='canvas'`` and
``scope='project'`` (see ``app.core.creative_docs``).  This module owns the
document schema (design contract §1)::

    {
      "schema_version": 1,
      "viewport": {"x": 0, "y": 0, "zoom": 1.0},
      "nodes": [{"id": "n_...", "type": "note", "title": "", "ref_id": null,
                 "x": 0, "y": 0, "w": 240, "h": 140, "color": "",
                 "collapsed": false, "data": {}}],
      "edges": [{"id": "e_...", "from": "n_1", "from_port": "out",
                 "to": "n_2", "to_port": "in", "label": "", "style": {}}]
    }

Design notes
------------
* Node ``type`` is intentionally *not* restricted (the front-end renders unknown
  types as notes).
* Node and edge ids are unique inside their own collection; ``add_node`` /
  ``add_edge`` generate ``n_…`` / ``e_…`` ids when omitted.
* Every op is validated before it is applied; ``apply_ops`` works on a copy so
  callers (``creative_docs.update_doc``) can let a raised error roll back the
  whole batch without half-applied state.
* ``delete_node`` also removes every edge referencing the node.
"""
from __future__ import annotations

import copy
import math
from typing import Any, Callable

from app.core.ids import new_id
from app.errors import ValidationError

SCHEMA_VERSION = 1
ZOOM_MIN = 0.2
ZOOM_MAX = 3.0

NODE_FIELDS = ("id", "type", "title", "ref_id", "x", "y", "w", "h",
               "color", "collapsed", "data")
EDGE_FIELDS = ("id", "from", "from_port", "to", "to_port", "label", "style")

NODE_DEFAULTS: dict[str, Any] = {
    "type": "note", "title": "", "ref_id": None,
    "x": 0, "y": 0, "w": 240, "h": 140,
    "color": "", "collapsed": False, "data": {},
}
EDGE_DEFAULTS: dict[str, Any] = {
    "from_port": "out", "to_port": "in", "label": "", "style": {},
}
VIEWPORT_DEFAULTS: dict[str, Any] = {"x": 0, "y": 0, "zoom": 1.0}

_MISSING = object()

_OP_FIELDS: dict[str, set[str]] = {
    "add_node": {"op", "node"},
    "update_node": {"op", "id", "patch"},
    "delete_node": {"op", "id"},
    "add_edge": {"op", "edge"},
    "update_edge": {"op", "id", "patch"},
    "delete_edge": {"op", "id"},
    "set_viewport": {"op", "x", "y", "zoom"},
}


# ===========================================================================
# Error helpers
# ===========================================================================
def _fail(message: str, *, op: str | None = None, path: str | None = None,
          fix: str | None = None) -> None:
    detail: dict[str, Any] = {"code": "E_VALIDATION", "message": message}
    if op:
        detail["op"] = op
    if path:
        detail["path"] = path
    raise ValidationError(message, errors=[detail], fix=fix)


def _is_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _num(value: Any, path: str, *, op: str | None = None,
         default: Any = _MISSING) -> Any:
    if value is _MISSING:
        if default is _MISSING:
            _fail(f"{path} 必填", op=op, path=path)
        return default
    if not _is_number(value):
        _fail(f"{path} 必须是有限数字", op=op, path=path)
    return value


def _zoom(value: Any, *, op: str | None = None, path: str = "viewport.zoom",
          default: Any = _MISSING) -> float:
    raw = _num(value, path, op=op, default=default)
    return max(ZOOM_MIN, min(ZOOM_MAX, float(raw)))


def _norm_id(value: Any, path: str, *, op: str | None = None) -> str:
    if not isinstance(value, str) or not value.strip():
        _fail(f"{path} 必须是非空字符串", op=op, path=path)
    return value


def _opt_str(value: Any, path: str, *, op: str | None = None,
             default: str = "") -> str:
    if value is None:
        return default
    if not isinstance(value, str):
        _fail(f"{path} 必须是字符串", op=op, path=path)
    return value


def _opt_dict(value: Any, path: str, *, op: str | None = None) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        _fail(f"{path} 必须是对象", op=op, path=path)
    return copy.deepcopy(value)


def _unknown_keys(raw: dict, allowed: set[str] | tuple[str, ...],
                  path: str, *, op: str | None = None) -> None:
    unknown = sorted(set(raw) - set(allowed))
    if unknown:
        _fail(f"{path} 含未知字段：{', '.join(unknown)}", op=op, path=path)


# ===========================================================================
# Document schema
# ===========================================================================
def default_canvas() -> dict:
    """The default (empty) canvas document."""
    return {
        "schema_version": SCHEMA_VERSION,
        "viewport": dict(VIEWPORT_DEFAULTS),
        "nodes": [],
        "edges": [],
    }


def _normalize_viewport(raw: Any, *, op: str | None = None) -> dict:
    if raw is None:
        return dict(VIEWPORT_DEFAULTS)
    if not isinstance(raw, dict):
        _fail("viewport 必须是对象", op=op, path="viewport")
    return {
        "x": _num(raw.get("x", 0), "viewport.x", op=op),
        "y": _num(raw.get("y", 0), "viewport.y", op=op),
        "zoom": _zoom(raw.get("zoom", 1.0), op=op, path="viewport.zoom"),
    }


def _normalize_node(raw: Any, *, op: str | None = None, path: str = "node",
                    require_id: bool = True) -> dict:
    if not isinstance(raw, dict):
        _fail(f"{path} 必须是对象", op=op, path=path)

    raw_id = raw.get("id")
    if raw_id is None:
        if require_id:
            _fail(f"{path}.id 必填", op=op, path=f"{path}.id")
        node_id = new_id("n")
    else:
        node_id = _norm_id(raw_id, f"{path}.id", op=op)

    node_type = raw.get("type", NODE_DEFAULTS["type"])
    if node_type is None or node_type == "":
        node_type = NODE_DEFAULTS["type"]
    if not isinstance(node_type, str):
        _fail(f"{path}.type 必须是字符串", op=op, path=f"{path}.type")

    title = raw.get("title", NODE_DEFAULTS["title"])
    if title is None:
        title = NODE_DEFAULTS["title"]
    if not isinstance(title, str):
        _fail(f"{path}.title 必须是字符串", op=op, path=f"{path}.title")

    ref_id = raw.get("ref_id")
    if ref_id is not None and not isinstance(ref_id, str):
        _fail(f"{path}.ref_id 必须是字符串或 null", op=op, path=f"{path}.ref_id")

    x = _num(raw.get("x", NODE_DEFAULTS["x"]), f"{path}.x", op=op)
    y = _num(raw.get("y", NODE_DEFAULTS["y"]), f"{path}.y", op=op)
    w = _num(raw.get("w", NODE_DEFAULTS["w"]), f"{path}.w", op=op)
    h = _num(raw.get("h", NODE_DEFAULTS["h"]), f"{path}.h", op=op)

    color = raw.get("color", NODE_DEFAULTS["color"])
    if color is None:
        color = NODE_DEFAULTS["color"]
    if not isinstance(color, str):
        _fail(f"{path}.color 必须是字符串", op=op, path=f"{path}.color")

    collapsed = raw.get("collapsed", NODE_DEFAULTS["collapsed"])
    if not isinstance(collapsed, bool):
        _fail(f"{path}.collapsed 必须是布尔值", op=op, path=f"{path}.collapsed")

    data = raw.get("data", NODE_DEFAULTS["data"])
    if data is None:
        data = {}
    if not isinstance(data, dict):
        _fail(f"{path}.data 必须是对象", op=op, path=f"{path}.data")

    return {
        "id": node_id,
        "type": node_type,
        "title": title,
        "ref_id": ref_id,
        "x": x,
        "y": y,
        "w": w,
        "h": h,
        "color": color,
        "collapsed": collapsed,
        "data": copy.deepcopy(data),
    }


def _normalize_edge(raw: Any, *, op: str | None = None, path: str = "edge",
                    node_ids: set[str] | None = None,
                    require_id: bool = True) -> dict:
    if not isinstance(raw, dict):
        _fail(f"{path} 必须是对象", op=op, path=path)

    raw_id = raw.get("id")
    if raw_id is None:
        if require_id:
            _fail(f"{path}.id 必填", op=op, path=f"{path}.id")
        edge_id = new_id("e")
    else:
        edge_id = _norm_id(raw_id, f"{path}.id", op=op)

    if raw.get("from") is None:
        _fail(f"{path}.from 必填", op=op, path=f"{path}.from")
    src = _norm_id(raw.get("from"), f"{path}.from", op=op)
    if raw.get("to") is None:
        _fail(f"{path}.to 必填", op=op, path=f"{path}.to")
    dst = _norm_id(raw.get("to"), f"{path}.to", op=op)
    if node_ids is not None:
        if src not in node_ids:
            _fail(f"边引用了不存在的节点：{src}", op=op, path=f"{path}.from")
        if dst not in node_ids:
            _fail(f"边引用了不存在的节点：{dst}", op=op, path=f"{path}.to")

    from_port = _opt_str(raw.get("from_port", EDGE_DEFAULTS["from_port"]),
                         f"{path}.from_port", op=op, default=EDGE_DEFAULTS["from_port"])
    to_port = _opt_str(raw.get("to_port", EDGE_DEFAULTS["to_port"]),
                       f"{path}.to_port", op=op, default=EDGE_DEFAULTS["to_port"])
    label = _opt_str(raw.get("label", EDGE_DEFAULTS["label"]),
                     f"{path}.label", op=op, default=EDGE_DEFAULTS["label"])
    style = _opt_dict(raw.get("style", EDGE_DEFAULTS["style"]),
                      f"{path}.style", op=op)

    return {
        "id": edge_id,
        "from": src,
        "from_port": from_port,
        "to": dst,
        "to_port": to_port,
        "label": label,
        "style": style,
    }


def normalize_doc(doc: Any, *, op: str | None = None) -> dict:
    """Validate + canonicalise a canvas document (raises ``ValidationError``)."""
    if not isinstance(doc, dict):
        _fail("文档必须是 JSON 对象", op=op, path="doc")

    schema_version = doc.get("schema_version", SCHEMA_VERSION)
    if schema_version is None:
        schema_version = SCHEMA_VERSION
    if (isinstance(schema_version, bool) or not isinstance(schema_version, int)
            or schema_version != SCHEMA_VERSION):
        _fail(f"不支持的 schema_version：{schema_version!r}（当前只支持 {SCHEMA_VERSION}）",
              op=op, path="schema_version")

    viewport = _normalize_viewport(doc.get("viewport"), op=op)

    raw_nodes = doc.get("nodes", [])
    if raw_nodes is None:
        raw_nodes = []
    if not isinstance(raw_nodes, list):
        _fail("nodes 必须是数组", op=op, path="nodes")
    nodes: list[dict] = []
    node_ids: set[str] = set()
    for i, raw in enumerate(raw_nodes):
        node = _normalize_node(raw, op=op, path=f"nodes[{i}]", require_id=True)
        if node["id"] in node_ids:
            _fail(f"节点 id 重复：{node['id']}", op=op, path=f"nodes[{i}].id")
        node_ids.add(node["id"])
        nodes.append(node)

    raw_edges = doc.get("edges", [])
    if raw_edges is None:
        raw_edges = []
    if not isinstance(raw_edges, list):
        _fail("edges 必须是数组", op=op, path="edges")
    edges: list[dict] = []
    edge_ids: set[str] = set()
    for i, raw in enumerate(raw_edges):
        edge = _normalize_edge(raw, op=op, path=f"edges[{i}]",
                               node_ids=node_ids, require_id=True)
        if edge["id"] in edge_ids:
            _fail(f"边 id 重复：{edge['id']}", op=op, path=f"edges[{i}].id")
        edge_ids.add(edge["id"])
        edges.append(edge)

    return {
        "schema_version": SCHEMA_VERSION,
        "viewport": viewport,
        "nodes": nodes,
        "edges": edges,
    }


# ===========================================================================
# Ops
# ===========================================================================
def _require_op_id(op: dict, op_name: str) -> str:
    if "id" not in op:
        _fail(f"{op_name} 缺少 id", op=op_name, path="id")
    return _norm_id(op.get("id"), "id", op=op_name)


def _op_add_node(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    raw = op.get("node")
    if raw is None:
        _fail("add_node 缺少 node", op=op_name, path="node")
    if not isinstance(raw, dict):
        _fail("add_node.node 必须是对象", op=op_name, path="node")
    _unknown_keys(raw, NODE_FIELDS, "node", op=op_name)
    node = _normalize_node(raw, op=op_name, path="node", require_id=False)
    if any(n["id"] == node["id"] for n in doc["nodes"]):
        _fail(f"节点 id 已存在：{node['id']}", op=op_name, path="node.id")
    doc["nodes"].append(node)
    created.append(node["id"])


def _op_update_node(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    node_id = _require_op_id(op, op_name)
    patch = op.get("patch")
    if patch is None:
        _fail("update_node 缺少 patch", op=op_name, path="patch")
    if not isinstance(patch, dict):
        _fail("update_node.patch 必须是对象", op=op_name, path="patch")
    if "id" in patch:
        _fail("节点 id 不可修改", op=op_name, path="patch.id")
    _unknown_keys(patch, [f for f in NODE_FIELDS if f != "id"], "patch", op=op_name)

    node = next((n for n in doc["nodes"] if n["id"] == node_id), None)
    if node is None:
        _fail(f"节点不存在：{node_id}", op=op_name, path="id")
    candidate = {**node, **patch}
    updated = _normalize_node(candidate, op=op_name, path="node", require_id=True)
    node.clear()
    node.update(updated)


def _op_delete_node(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    node_id = _require_op_id(op, op_name)
    if not any(n["id"] == node_id for n in doc["nodes"]):
        _fail(f"节点不存在：{node_id}", op=op_name, path="id")
    doc["nodes"] = [n for n in doc["nodes"] if n["id"] != node_id]
    # Cascade: drop every edge touching the node (both directions).
    doc["edges"] = [e for e in doc["edges"] if e["from"] != node_id and e["to"] != node_id]


def _op_add_edge(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    raw = op.get("edge")
    if raw is None:
        _fail("add_edge 缺少 edge", op=op_name, path="edge")
    if not isinstance(raw, dict):
        _fail("add_edge.edge 必须是对象", op=op_name, path="edge")
    _unknown_keys(raw, EDGE_FIELDS, "edge", op=op_name)
    node_ids = {n["id"] for n in doc["nodes"]}
    edge = _normalize_edge(raw, op=op_name, path="edge",
                           node_ids=node_ids, require_id=False)
    if any(e["id"] == edge["id"] for e in doc["edges"]):
        _fail(f"边 id 已存在：{edge['id']}", op=op_name, path="edge.id")
    doc["edges"].append(edge)
    created.append(edge["id"])


def _op_update_edge(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    edge_id = _require_op_id(op, op_name)
    patch = op.get("patch")
    if patch is None:
        _fail("update_edge 缺少 patch", op=op_name, path="patch")
    if not isinstance(patch, dict):
        _fail("update_edge.patch 必须是对象", op=op_name, path="patch")
    if "id" in patch:
        _fail("边 id 不可修改", op=op_name, path="patch.id")
    _unknown_keys(patch, [f for f in EDGE_FIELDS if f != "id"], "patch", op=op_name)

    edge = next((e for e in doc["edges"] if e["id"] == edge_id), None)
    if edge is None:
        _fail(f"边不存在：{edge_id}", op=op_name, path="id")
    node_ids = {n["id"] for n in doc["nodes"]}
    candidate = {**edge, **patch}
    updated = _normalize_edge(candidate, op=op_name, path="edge",
                              node_ids=node_ids, require_id=True)
    edge.clear()
    edge.update(updated)


def _op_delete_edge(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    edge_id = _require_op_id(op, op_name)
    if not any(e["id"] == edge_id for e in doc["edges"]):
        _fail(f"边不存在：{edge_id}", op=op_name, path="id")
    doc["edges"] = [e for e in doc["edges"] if e["id"] != edge_id]


def _op_set_viewport(doc: dict, op: dict, created: list[str], *, op_name: str) -> None:
    viewport = doc["viewport"]
    if "x" in op:
        viewport["x"] = _num(op.get("x"), "x", op=op_name)
    if "y" in op:
        viewport["y"] = _num(op.get("y"), "y", op=op_name)
    if "zoom" in op:
        viewport["zoom"] = _zoom(op.get("zoom"), op=op_name, path="zoom")


_OP_HANDLERS: dict[str, Callable[..., None]] = {
    "add_node": _op_add_node,
    "update_node": _op_update_node,
    "delete_node": _op_delete_node,
    "add_edge": _op_add_edge,
    "update_edge": _op_update_edge,
    "delete_edge": _op_delete_edge,
    "set_viewport": _op_set_viewport,
}


def apply_op(doc: dict, op: Any, created: list[str] | None = None,
             *, index: int | None = None) -> dict:
    """Apply one op to ``doc`` in place; returns the doc.

    ``created`` collects ids of created nodes/edges.  Raises
    ``ValidationError`` for unknown ops / bad fields / missing references.
    """
    if created is None:
        created = []
    where = f"ops[{index}]" if index is not None else "op"
    if not isinstance(op, dict):
        _fail(f"{where} 必须是对象", path=where)
    name = op.get("op")
    if not isinstance(name, str) or not name.strip():
        _fail(f"{where}.op 必填（字符串）", path=f"{where}.op")
    handler = _OP_HANDLERS.get(name)
    if handler is None:
        _fail(f"未知 op：{name}", op=name, path=where,
              fix="支持的 op：add_node/update_node/delete_node/"
                  "add_edge/update_edge/delete_edge/set_viewport")
    _unknown_keys(op, _OP_FIELDS[name], where, op=name)
    handler(doc, op, created, op_name=name)
    return doc


def apply_ops(doc: dict, ops: list) -> tuple[dict, list[str]]:
    """Apply an ops batch atomically to a copy of ``doc``.

    Returns ``(new_doc, created_ids)``.  Any validation failure raises
    ``ValidationError`` and the caller's document is untouched.
    """
    if not isinstance(ops, list):
        _fail("ops 必须是数组", path="ops")
    current = normalize_doc(doc)
    created: list[str] = []
    for i, op in enumerate(ops):
        apply_op(current, op, created, index=i)
    # Re-validate the final document (defensive; each op already keeps invariants).
    current = normalize_doc(current)
    return current, created


__all__ = [
    "SCHEMA_VERSION", "ZOOM_MIN", "ZOOM_MAX", "NODE_FIELDS", "EDGE_FIELDS",
    "default_canvas", "normalize_doc", "apply_op", "apply_ops",
]
