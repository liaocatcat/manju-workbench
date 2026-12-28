from __future__ import annotations


def test_segment_approval_roundtrip_and_validation(client):
    created = client.post(
        "/api/projects",
        json={
            "title": "段验收测试",
            "profile": "red",
            "content_rating": "sfw",
            "episodes": 1,
            "segments": [{"ep": 1, "seg": 1, "title": "测试段"}],
        },
    )
    assert created.status_code == 201, created.text
    pid = created.json()["data"]["project"]["id"]
    segs = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"]
    assert len(segs) == 1
    sid = segs[0]["id"]

    patched = client.patch(
        f"/api/segments/{sid}",
        json={"status": "done", "approved": True},
    )
    assert patched.status_code == 200, patched.text
    seg = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg["status"] == "done"
    assert seg["approved"] is True
    assert seg["approved_at"]
    assert seg["approved_by"] == "owner"

    # Only explicit draft/done statuses are accepted over PATCH; generation
    # stamps such as video_ready remain owned by the execution pipeline.
    invalid = client.patch(f"/api/segments/{sid}", json={"status": "video_ready"})
    assert invalid.status_code == 422
    unapproved = client.patch(f"/api/segments/{sid}", json={"approved": False})
    assert unapproved.status_code == 200
    seg2 = client.get(f"/api/projects/{pid}/segments").json()["data"]["items"][0]
    assert seg2["approved"] is False
    assert "approved_at" not in seg2 or seg2["approved_at"] is None
