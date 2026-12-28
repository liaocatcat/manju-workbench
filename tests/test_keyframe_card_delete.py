"""Deleting the last keyframe card for a segment must stay deleted.

Listing cards used to call ``ensure_cards()`` and silently recreate an empty
primary card for every segment, so a batch delete looked like a no-op.  The
explicit clear marker must keep the list empty until the owner creates a card
or generation asks for one.
"""
from __future__ import annotations


def test_deleting_last_keyframe_card_stays_deleted(client):
    r = client.post(
        "/api/projects",
        json={
            "title": "卡删除测试",
            "template": "T-PROJ-25DC-SUSPENSE",
            "episodes": 1,
            "segments_per_episode": 1,
        },
    )
    assert r.status_code == 201, r.text
    pid = r.json()["data"]["project"]["id"]
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert len(segs) == 1

    cards = client.get(f"/api/projects/{pid}/keyframe-cards").json()["data"]
    assert cards["total"] == 1
    cid = cards["items"][0]["id"]

    r = client.post(
        f"/api/projects/{pid}/keyframe-cards/batch",
        json={"action": "delete", "card_ids": [cid], "confirm": True},
    )
    assert r.status_code == 200, r.text
    assert r.json()["data"]["ok"] == 1

    # Both list endpoints used to backfill a fresh empty card immediately.
    assert client.get(f"/api/projects/{pid}/keyframe-cards").json()["data"]["total"] == 0
    assert client.get(f"/api/projects/{pid}/keyframes").json()["data"]["total"] == 0

    # Explicitly adding a card is still allowed and clears the deletion guard.
    r = client.post(
        f"/api/projects/{pid}/keyframe-cards",
        json={"segment_id": segs[0]["id"], "title": "重新建卡"},
    )
    assert r.status_code == 201, r.text
    cards = client.get(f"/api/projects/{pid}/keyframe-cards").json()["data"]
    assert cards["total"] == 1
    assert cards["items"][0]["title"] == "重新建卡"
