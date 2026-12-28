"""ID, code and time helpers.

Global IDs are prefixed random IDs (ULID-like: time-ordered + random) while
human codes (ep001/seg001) are unique inside their parent.  See v2 §4.2.
"""
from __future__ import annotations

import secrets
import time
from datetime import datetime, timedelta, timezone

TZ = timezone(timedelta(hours=8))
_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def _b32(value: int, length: int) -> str:
    out = []
    for _ in range(length):
        out.append(_ALPHABET[value & 31])
        value >>= 5
    return "".join(reversed(out))


def new_id(prefix: str) -> str:
    """Time-ordered random id: <prefix>_<10 char time><10 char random>."""
    ms = int(time.time() * 1000)
    rand = secrets.randbits(50)
    return f"{prefix}_{_b32(ms, 10)}{_b32(rand, 10)}"


def now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def ep_code(idx: int) -> str:
    return f"ep{int(idx):03d}"


def seg_code(idx: int) -> str:
    return f"seg{int(idx):03d}"


def shot_code(idx: int) -> str:
    return f"shot{int(idx):03d}"
