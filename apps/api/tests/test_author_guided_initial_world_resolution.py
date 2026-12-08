from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from app.chapter_world_branch import ChapterWorldBranchService
from app.director import DirectorContextBuilder
from app.formal_state import FormalStateIdentityService
from app.models import AutoDirectorRun, ChapterWorldBranch, Project
from test_chapter_world_branch import session
from test_author_guided_volume import (
    _inject_committed_row_before_cas,
    _setup,
    _world_information_checkpoint,
    _world_information_payload,
    _world_information_snapshot,
)


def _create_empty_branch(db):
    project = Project(name="Synthetic empty branch lifecycle")
    db.add(project)
    db.flush()
    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key="synthetic-empty-branch-lifecycle",
        run_mode="AUTHOR_GUIDED_VOLUME",
    )
    db.add(run)
    db.flush()
    branch = ChapterWorldBranchService().get_or_create(
        db, project.id, run.id, 1,
        history_fingerprint=DirectorContextBuilder().build(db, project.id)["current_history_fingerprint"],
    )
    return project, branch


def test_created_empty_branch_persists_computed_fingerprint(session):
    _, branch = _create_empty_branch(session)
    session.commit()
    session.refresh(branch)

    assert branch.current_fingerprint == ChapterWorldBranchService().fingerprint(branch)


def test_rebased_empty_branch_persists_computed_fingerprint(session):
    project, branch = _create_empty_branch(session)
    old_base = branch.base_world_fingerprint
    project.current_world_time = datetime(2026, 1, 2)
    session.flush()
    world_fingerprint = FormalStateIdentityService().rebuild(session, project.id).state_fingerprint
    history_fingerprint = DirectorContextBuilder().build(session, project.id)["current_history_fingerprint"]

    ChapterWorldBranchService().rebase_empty_branch(
        session, branch,
        world_fingerprint=world_fingerprint,
        history_fingerprint=history_fingerprint,
    )
    session.commit()
    session.refresh(branch)

    assert branch.base_world_fingerprint == world_fingerprint != old_base
    assert branch.base_history_fingerprint == history_fingerprint
    assert branch.current_fingerprint == ChapterWorldBranchService().fingerprint(branch)


def _initial_chapter_case(monkeypatch, *, fingerprint="historical_base"):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        run.current_chapter_id = None
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        if fingerprint == "historical_base":
            branch.current_fingerprint = branch.base_world_fingerprint
        elif fingerprint == "computed":
            branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
        elif isinstance(fingerprint, str):
            branch.current_fingerprint = fingerprint
        db.commit()
    payload = _world_information_payload(client, checkpoint)
    return client, Session, project_id, checkpoint, payload


def test_historical_pristine_base_fingerprint_can_confirm_initial_chapter_checkpoint(monkeypatch):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)
    with Session() as db:
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        assert branch.current_fingerprint == branch.base_world_fingerprint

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


@pytest.mark.parametrize("fingerprint", ["computed", "computed:stale"])
def test_initial_chapter_resolution_accepts_computed_fingerprint_and_rejects_other_mismatch(
    monkeypatch, fingerprint,
):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(
        monkeypatch,
        fingerprint="computed" if fingerprint == "computed" else "historical_base",
    )
    if fingerprint != "computed":
        with Session() as db:
            db.get(ChapterWorldBranch, checkpoint.branch_id).current_fingerprint = "arbitrary-mismatch"
            db.commit()

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    if fingerprint == "computed":
        assert response.status_code == 200, response.text
    else:
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("state_overrides", {"synthetic": True}),
        ("state_overrides", {"author_confirmed_world_contexts": {"other-turn": {}}}),
        ("staged_cognition", {"synthetic": True}),
        ("state_changes", [{"synthetic": True}]),
        ("scene_ids", ["synthetic-scene"]),
        ("performance_ids", ["synthetic-performance"]),
    ],
)
def test_initial_chapter_rejects_nonempty_branch_with_historical_base_fingerprint(
    monkeypatch, field, value,
):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)
    with Session() as db:
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        setattr(branch, field, value)
        assert branch.current_fingerprint == branch.base_world_fingerprint
        db.commit()

    # Target discovery itself must reject a base fingerprint once candidate state exists.
    snapshot = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}"
    ).json()["world_resolution_checkpoint"]
    assert snapshot["available"] is False

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] in {
        "WORLD_RESOLUTION_NOT_ELIGIBLE",
        "WORLD_RESOLUTION_SNAPSHOT_STALE",
    }
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        assert run.status.value == "FAILED"
        assert "author_unresolved_world_resolution_policy" not in run.context


def test_initial_chapter_branch_cas_still_rejects_concurrent_mutation(monkeypatch):
    client, Session, project_id, checkpoint, payload = _initial_chapter_case(monkeypatch)

    def add_branch_state(db):
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        branch.state_changes = [{"synthetic": True}]
        branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)

    injected = _inject_committed_row_before_cas(
        monkeypatch, Session, ChapterWorldBranch, add_branch_state,
    )
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert injected["done"] is True
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"
    after = _world_information_snapshot(Session, checkpoint)
    assert after["branch_state_changes"] == [{"synthetic": True}]
    assert after["parent_status"] == before["parent_status"]
    assert after["parent_context"] == before["parent_context"]
    assert after["guidance_count"] == before["guidance_count"] == 0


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
