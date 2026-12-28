"""ComfyUI adapter: synchronous HTTP client, discovery and graph builders.

Public surface::

    from app.adapters.comfy import ComfyClient, discover
    from app.adapters.comfy.graphs import build_graph, BUILDERS

See ``client.py`` (transport / errors / cancel semantics), ``discovery.py``
(live ``/object_info`` + ``/models`` diff vs registry, optional
``data/model_sync.json`` snapshot) and ``graphs/`` (graph builders returning
``(graph, meta)``).
"""
from __future__ import annotations

from .client import (
    DEFAULT_BASE_URL, DEFAULT_CONNECT_TIMEOUT, DEFAULT_POLL_INTERVAL,
    DEFAULT_RETRIES, DEFAULT_TIMEOUT, DEFAULT_WAIT_TIMEOUT,
    ComfyCancelled, ComfyClient, ComfyError, ComfyExecutionError, ComfyOOM,
    ComfyOffline, ComfyOutputMissing, ComfyReject, ComfyTimeout, HealthResult,
    extract_output_refs, infer_graph_kind,
)
from .discovery import (
    COMFY_KIND_TO_REGISTRY, DISCOVERY_KINDS, MODEL_KIND_MAP, SCHEMA_VERSION,
    default_snapshot_path, discover, expected_from_models, expected_from_registry,
    fetch_live, format_report, normalize_model_name, read_snapshot, write_snapshot,
)
from . import graphs
from .graphs import (
    BUILDERS, BUILDER_NODES, GraphValidationError, assert_valid_graph,
    build_graph, build_meta, required_nodes, validate_graph,
)

__all__ = [
    # client
    "ComfyClient", "HealthResult", "ComfyError", "ComfyReject", "ComfyTimeout", "ComfyOffline",
    "ComfyCancelled", "ComfyOOM", "ComfyExecutionError", "ComfyOutputMissing",
    "infer_graph_kind", "extract_output_refs", "DEFAULT_BASE_URL", "DEFAULT_TIMEOUT",
    "DEFAULT_CONNECT_TIMEOUT", "DEFAULT_RETRIES", "DEFAULT_POLL_INTERVAL",
    "DEFAULT_WAIT_TIMEOUT",
    # discovery
    "discover", "fetch_live", "expected_from_registry", "expected_from_models",
    "normalize_model_name", "format_report", "write_snapshot", "read_snapshot",
    "default_snapshot_path", "MODEL_KIND_MAP", "COMFY_KIND_TO_REGISTRY",
    "DISCOVERY_KINDS", "SCHEMA_VERSION",
    # graphs
    "graphs", "BUILDERS", "BUILDER_NODES", "build_graph", "required_nodes",
    "validate_graph", "assert_valid_graph", "build_meta", "GraphValidationError",
]
