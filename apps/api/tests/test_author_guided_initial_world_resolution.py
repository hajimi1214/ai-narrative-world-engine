from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from app.models import AutoDirectorRun
from test_author_guided_volume import (
    _setup,
    _world_information_checkpoint,
    _world_information_payload,
)


def _initial_chapter_case(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        run.current_chapter_id = None
        db.commit()
    payload = _world_information_payload(client, checkpoint)
    return client, Session, project_id, checkpoint, payload


def test_initial_chapter_without_current_chapter_id_can_confirm_exact_checkpoint(monkeypatch):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 200, response.text
    assert response.json()["world_resolution_decision"] == "PRESERVE_UNRESOLVED_NOOP"
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        assert run.current_chapter_id is None
        assert run.context["author_unresolved_world_resolution_policy"]["chapter_number"] == 6


@pytest.mark.parametrize(
    ("field", "value"),
    [("branch_id", "wrong-branch"), ("chapter_number", 7)],
)
def test_initial_chapter_resolution_rejects_wrong_branch_or_chapter_without_writes(
    monkeypatch, field, value,
):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)
    payload[field] = value

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        assert run.status.value == "FAILED"
        assert run.current_chapter_id is None
        assert "author_unresolved_world_resolution_policy" not in run.context


def test_initial_chapter_resolution_rejects_wrong_project(monkeypatch):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)

    response = client.post(
        f"/projects/{uuid4()}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 404
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        assert run.status.value == "FAILED"
        assert run.context.get("author_unresolved_world_resolution_policy") is None


def test_initial_chapter_resolution_rejects_different_existing_chapter_id(monkeypatch):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        run.current_chapter_id = "different-chapter"
        db.commit()

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"


@pytest.mark.parametrize("claim_state", ["claim", "lease"])
def test_initial_chapter_resolution_rejects_active_worker(monkeypatch, claim_state):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        if claim_state == "claim":
            run.worker_claim_token = "synthetic-active-claim"
        else:
            run.worker_lease_until = datetime.now(timezone.utc) + timedelta(minutes=1)
        db.commit()

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"
