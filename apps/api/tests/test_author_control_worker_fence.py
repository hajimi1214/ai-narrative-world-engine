import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api_module
from app.author_guided_volume import AuthorGuidedVolumeService
from app.author_recovery import LostRunClaim, utc_now
from app.auto_director import AutoDirectorOrchestrator, _UsageTrackingProvider
from app.auto_director_worker import AutoDirectorWorker
from app.autonomy import AutonomousWorldLoopService
from app.chapter_world_branch import ChapterWorldBranchService
from app.db import Base
from app.main import app
from app.models import (
    AutoDirectorRun,
    AutoDirectorRunStatus,
    AutoDirectorStage,
    AutonomousRunStatus,
    AutonomousStepStatus,
    AutonomousWorldRun,
    AutonomousWorldStep,
    ChapterWorldBranch,
    ChapterWorldBranchStatus,
    Project,
)
from app.runtime import _guarded_provider


@pytest.fixture
def control_run(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine, expire_on_commit=False)
    with sessions() as db:
        project = Project(name="Synthetic transaction fence")
        db.add(project)
        db.flush()
        run = AutoDirectorRun(
            project_id=project.id,
            idempotency_key="synthetic-worker-control",
            run_mode="FULL_AUTO",
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.CHAPTER_EXECUTION,
            worker_claim_token="synthetic-worker-token",
            settings={"operational_token_budget": 100000},
            context={},
        )
        db.add(run)
        db.commit()
        project_id, run_id = project.id, run.id
    monkeypatch.setattr(api_module, "SessionLocal", sessions)
    yield TestClient(app), sessions, project_id, run_id
    engine.dispose()


class SyntheticProvider:
    name = "synthetic-only"

    def __init__(self):
        self.calls = 0

    def generate(self, messages, model):
        self.calls += 1
        return "synthetic-result"

    def generate_stream(self, messages, model, on_delta):
        self.calls += 1
        return "synthetic-stream-result"


@pytest.mark.parametrize("run_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
@pytest.mark.parametrize("provider_path", ["tracked", "runtime", "runtime-stream"])
def test_model_guard_stops_next_call_after_committed_takeover(control_run, monkeypatch, run_mode, provider_path):
    client, sessions, project_id, run_id = control_run
    provider = SyntheticProvider()
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        db.get(AutoDirectorRun, run_id).run_mode = run_mode
        db.commit()

    def advance(service, db, run):
        if provider_path == "tracked":
            guarded = _UsageTrackingProvider(provider, db.info["author_model_call_guard"])
        else:
            guarded = _guarded_provider(db, provider)
        generate = (lambda: guarded.generate_stream([], "synthetic", lambda delta: None)) if provider_path == "runtime-stream" else (lambda: guarded.generate([], "synthetic"))
        generate()
        db.commit()
        route = "author-guided-volume" if run_mode == "AUTHOR_GUIDED_VOLUME" else "auto-director"
        takeover = client.post(f"/projects/{project_id}/{route}/runs/{run_id}/takeover")
        assert takeover.status_code == 200, takeover.text
        assert run.worker_claim_token == "synthetic-worker-token"
        generate()

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", advance)
    monkeypatch.setattr(AuthorGuidedVolumeService, "advance_run", advance)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        with pytest.raises(LostRunClaim):
            worker._advance(db, run, run_id, "synthetic-worker-token")
        db.rollback()
    assert provider.calls == 1
    with sessions() as db:
        saved = db.get(AutoDirectorRun, run_id)
        assert saved.status == AutoDirectorRunStatus.PAUSED
        assert saved.pause_reason == "AUTHOR_TAKEOVER"
        assert saved.worker_claim_token is None
        assert saved.total_calls == 0


@pytest.mark.parametrize("boundary", ["author_progression_guard", "author_commit_fence", "author_model_call_guard"])
def test_worker_rechecks_another_run_takeover_after_nested_commit(control_run, monkeypatch, boundary):
    client, sessions, project_id, run_id = control_run
    with sessions() as db:
        other = AutoDirectorRun(
            project_id=project_id,
            idempotency_key="synthetic-peer-takeover",
            run_mode="FULL_AUTO",
            status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.PAUSED,
            context={},
        )
        db.add(other)
        db.commit()
        other_run_id = other.id
    worker = AutoDirectorWorker(sessions)
    passed_boundary = []

    def advance(service, db, run):
        db.commit()
        takeover = client.post(f"/projects/{project_id}/auto-director/runs/{other_run_id}/takeover")
        assert takeover.status_code == 200, takeover.text
        if boundary == "author_model_call_guard":
            db.info[boundary]([], "synthetic")
        else:
            db.info[boundary](db)
        passed_boundary.append(True)

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", advance)
    with sessions() as db:
        with pytest.raises(LostRunClaim):
            worker._advance(db, db.get(AutoDirectorRun, run_id), run_id, "synthetic-worker-token")
        db.rollback()
    assert passed_boundary == []
    with sessions() as db:
        assert db.get(AutoDirectorRun, other_run_id).pause_reason == "AUTHOR_TAKEOVER"


def test_control_fence_rejects_replaced_claim_without_flushing_stale_context(control_run):
    _, sessions, project_id, run_id = control_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as stale:
        run = stale.get(AutoDirectorRun, run_id)
        stale.commit()
        with sessions() as current:
            saved = current.get(AutoDirectorRun, run_id)
            saved.worker_claim_token = "synthetic-new-owner"
            saved.context = {"author_control_return_required": True}
            current.commit()
        run.context = {"stale": "must-not-be-flushed"}
        with pytest.raises(LostRunClaim):
            worker._assert_run_control(stale, project_id, run_id, "synthetic-worker-token")
        stale.rollback()
    with sessions() as db:
        saved = db.get(AutoDirectorRun, run_id)
        assert saved.worker_claim_token == "synthetic-new-owner"
        assert saved.context == {"author_control_return_required": True}


def test_control_fence_preserves_valid_run_and_does_not_refresh_lease(control_run):
    _, sessions, project_id, run_id = control_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.worker_lease_until = utc_now()
        db.commit()
        before = (run.updated_at, run.worker_lease_until, run.status, run.context)
        worker._assert_run_control(db, project_id, run_id, "synthetic-worker-token")
        db.commit()
        db.refresh(run)
        assert (run.updated_at, run.worker_lease_until, run.status, run.context) == before


def _autonomous_run(sessions, project_id, status, *, parent_run_id=None, scene_budget=1):
    with sessions() as db:
        run = AutonomousWorldRun(
            project_id=project_id,
            status=status,
            active=True,
            scene_budget=scene_budget,
            start_world_fingerprint="synthetic-world-start",
            current_world_fingerprint="synthetic-world-current",
            start_history_fingerprint="synthetic-history-start",
            current_history_fingerprint="synthetic-history-current",
            autonomous_run_fingerprint="synthetic-run-fingerprint",
            config={"auto_director_run_id": parent_run_id} if parent_run_id else {},
            stop_reason="SYNTHETIC_PAUSED" if status == AutonomousRunStatus.PAUSED else None,
        )
        db.add(run)
        db.commit()
        return run.id


def _persist_author_takeover(sessions, project_id, parent_run_id):
    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        assert parent.project_id == project_id
        parent.status = AutoDirectorRunStatus.PAUSED
        parent.current_stage = AutoDirectorStage.PAUSED
        parent.pause_reason = "AUTHOR_TAKEOVER"
        parent.worker_claim_token = None
        parent.worker_lease_until = None
        parent.context = {
            **(parent.context or {}),
            "author_control_return_required": True,
        }
        db.commit()


def _open_chapter_branch(sessions, project_id, parent_run_id):
    with sessions() as db:
        branch = ChapterWorldBranch(
            project_id=project_id,
            run_id=parent_run_id,
            chapter_number=1,
            status=ChapterWorldBranchStatus.OPEN,
            base_world_fingerprint="synthetic-branch-base-world",
            base_history_fingerprint="synthetic-branch-base-history",
            current_fingerprint="synthetic-branch-current",
        )
        db.add(branch)
        db.commit()
        return branch.id


def test_autonomy_checks_project_control_before_locking_child_run(control_run):
    _, sessions, project_id, _ = control_run
    autonomous_run_id = _autonomous_run(sessions, project_id, AutonomousRunStatus.PAUSED)
    events = []

    def before_cursor_execute(_connection, _cursor, statement, _parameters, _context, _executemany):
        normalized = statement.lower()
        if "from autonomous_world_runs" in normalized and "select autonomous_world_runs.id," in normalized and "autonomous_world_runs.id =" in normalized:
            events.append("autonomous-run-select")

    engine = sessions.kw["bind"]
    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    service = AutonomousWorldLoopService()
    try:
        with sessions() as db:
            db.info["author_progression_guard"] = lambda _session: events.append("control-guard")
            with pytest.raises(ValueError, match="SYNTHETIC_PAUSED"):
                service.advance(db, autonomous_run_id, max_scenes=1)
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)

    assert events.index("control-guard") < events.index("autonomous-run-select")


def test_standalone_service_locks_project_before_child_run(control_run):
    _, sessions, project_id, _ = control_run
    autonomous_run_id = _autonomous_run(sessions, project_id, AutonomousRunStatus.PAUSED)
    lock_order = []

    def record_lock(execution):
        statement = execution.statement
        if getattr(statement, "_for_update_arg", None) is None:
            return
        sql = str(statement).lower()
        if "projects.id" in sql:
            lock_order.append("project")
        elif "autonomous_world_runs.id" in sql:
            lock_order.append("child")

    event.listen(sessions, "do_orm_execute", record_lock)
    try:
        with sessions() as db:
            with pytest.raises(ValueError, match="SYNTHETIC_PAUSED"):
                AutonomousWorldLoopService().advance(db, autonomous_run_id, max_scenes=1)
            db.rollback()
    finally:
        event.remove(sessions, "do_orm_execute", record_lock)

    assert lock_order.index("project") < lock_order.index("child")


def test_standalone_service_relocks_project_before_child_after_each_scene_commit(control_run, monkeypatch):
    _, sessions, project_id, _ = control_run
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.RUNNING, scene_budget=2,
    )
    service = AutonomousWorldLoopService()
    lock_order = []

    def record_lock(execution):
        statement = execution.statement
        if getattr(statement, "_for_update_arg", None) is None:
            return
        sql = str(statement).lower()
        if "projects.id" in sql:
            lock_order.append("project")
        elif "autonomous_world_runs.id" in sql:
            lock_order.append("child")

    def commit_synthetic_scene(db, run, request_key, request_offset, **_kwargs):
        run.committed_scene_count += 1
        step = AutonomousWorldStep(
            project_id=project_id,
            run_id=run.id,
            ordinal=request_offset + 1,
            status=AutonomousStepStatus.COMMITTED,
            request_key=request_key,
            request_offset=request_offset,
            stage="synthetic",
            scene_sequence_before=request_offset,
            world_fingerprint_before="synthetic-world",
        )
        db.add(step)
        db.flush()
        return step

    monkeypatch.setattr(service, "advance_one_scene", commit_synthetic_scene)
    monkeypatch.setattr(service, "_refresh_run_fingerprint", lambda *_args, **_kwargs: None)
    event.listen(sessions, "do_orm_execute", record_lock)
    try:
        with sessions() as db:
            result = service.advance(db, autonomous_run_id, max_scenes=2)
            assert result["run"]["status"] == "COMPLETED"
    finally:
        event.remove(sessions, "do_orm_execute", record_lock)

    child_lock_positions = [index for index, item in enumerate(lock_order) if item == "child"]
    assert len(child_lock_positions) >= 4
    assert all(lock_order[index - 1] == "project" for index in child_lock_positions)


@pytest.mark.parametrize("error", [LostRunClaim(), OperationalError("synthetic lock", {}, RuntimeError("busy"))])
def test_lost_claim_or_database_lock_is_not_recorded_as_a_scene_failure(control_run, monkeypatch, error):
    _, sessions, project_id, _ = control_run
    autonomous_run_id = _autonomous_run(sessions, project_id, AutonomousRunStatus.RUNNING)
    service = AutonomousWorldLoopService()

    def lost_claim(*_args, **_kwargs):
        raise error

    monkeypatch.setattr(service, "advance_one_scene", lost_claim)
    with sessions() as db:
        db.info["author_progression_guard"] = lambda _session: None
        db.info["author_commit_fence"] = lambda _session: None
        with pytest.raises(type(error)):
            service.advance(db, autonomous_run_id, max_scenes=1)
        db.rollback()

    with sessions() as db:
        run = db.get(AutonomousWorldRun, autonomous_run_id)
        assert run.status == AutonomousRunStatus.RUNNING
        assert run.stop_reason is None
        assert run.last_error_code is None


@pytest.mark.parametrize("failed_path", ["new_scene", "continue_scene"])
def test_scene_failure_recovery_restores_project_lock_before_child_lock(control_run, monkeypatch, failed_path):
    _, sessions, project_id, auto_director_run_id = control_run
    autonomous_run_id = _autonomous_run(sessions, project_id, AutonomousRunStatus.RUNNING)
    if failed_path == "continue_scene":
        with sessions() as db:
            db.add(AutonomousWorldStep(
                project_id=project_id,
                run_id=autonomous_run_id,
                ordinal=1,
                status=AutonomousStepStatus.PAUSED,
                request_key="default",
                request_offset=0,
                stage="synthetic",
                scene_sequence_before=0,
                world_fingerprint_before="synthetic-world",
            ))
            db.commit()

    events = []

    def before_cursor_execute(_connection, _cursor, statement, _parameters, _context, _executemany):
        normalized = statement.lower()
        if "from autonomous_world_runs" in normalized and "select autonomous_world_runs.id," in normalized and "autonomous_world_runs.id =" in normalized:
            events.append("child-run-select")

    engine = sessions.kw["bind"]
    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    service = AutonomousWorldLoopService()

    def progression_guard(_session):
        events.append("control-guard")

    def fail_scene(*_args, **_kwargs):
        raise RuntimeError("synthetic scene failure")

    if failed_path == "new_scene":
        monkeypatch.setattr(service, "advance_one_scene", fail_scene)
    else:
        monkeypatch.setattr(service, "continue_step", fail_scene)
    try:
        with sessions() as db:
            db.info["author_progression_guard"] = progression_guard
            db.info["author_commit_fence"] = lambda _session: None
            with pytest.raises(ValueError, match="AUTONOMY_SCENE_FAILED"):
                service.advance(db, autonomous_run_id, max_scenes=1)
            db.rollback()
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)

    child_select_positions = [index for index, event_name in enumerate(events) if event_name == "child-run-select"]
    assert child_select_positions
    assert all(events[index - 1] == "control-guard" for index in child_select_positions)
    with sessions() as db:
        assert db.get(AutoDirectorRun, auto_director_run_id).worker_claim_token == "synthetic-worker-token"
        assert db.get(AutonomousWorldRun, autonomous_run_id).status == AutonomousRunStatus.PAUSED


@pytest.mark.parametrize("action", ["advance", "resume", "pause", "cancel"])
def test_public_autonomy_actions_reject_auto_director_owned_child(control_run, action):
    client, sessions, project_id, parent_run_id = control_run
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.RUNNING, parent_run_id=parent_run_id,
    )
    endpoint = f"/projects/{project_id}/autonomy/runs/{autonomous_run_id}/{action}"
    response = client.post(endpoint, json={"max_scenes": 1} if action in {"advance", "pause"} else None)

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "AUTONOMY_RUN_CONTROLLED_BY_AUTO_DIRECTOR"
    with sessions() as db:
        child = db.get(AutonomousWorldRun, autonomous_run_id)
        assert child.status == AutonomousRunStatus.RUNNING
        assert child.committed_scene_count == 0
        assert db.get(AutoDirectorRun, parent_run_id).worker_claim_token == "synthetic-worker-token"


def test_autonomy_service_rejects_worker_owned_child_without_worker_guard(control_run):
    _, sessions, project_id, parent_run_id = control_run
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.RUNNING, parent_run_id=parent_run_id,
    )
    with sessions() as db:
        with pytest.raises(ValueError, match="AUTONOMY_RUN_CONTROLLED_BY_AUTO_DIRECTOR"):
            AutonomousWorldLoopService().advance(db, autonomous_run_id, max_scenes=1)
        db.rollback()
        with pytest.raises(ValueError, match="AUTONOMY_RUN_CONTROLLED_BY_AUTO_DIRECTOR"):
            AutonomousWorldLoopService().resume(db, autonomous_run_id)


def test_public_autonomy_advance_fails_closed_during_parent_author_takeover(control_run):
    client, sessions, project_id, parent_run_id = control_run
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.RUNNING, parent_run_id=parent_run_id,
    )
    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        parent.status = AutoDirectorRunStatus.PAUSED
        parent.current_stage = AutoDirectorStage.PAUSED
        parent.pause_reason = "AUTHOR_TAKEOVER"
        parent.worker_claim_token = None
        parent.worker_lease_until = None
        parent.context = {"author_control_return_required": True}
        db.commit()

    response = client.post(
        f"/projects/{project_id}/autonomy/runs/{autonomous_run_id}/advance",
        json={"max_scenes": 1},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    with sessions() as db:
        child = db.get(AutonomousWorldRun, autonomous_run_id)
        assert child.status == AutonomousRunStatus.RUNNING
        assert child.committed_scene_count == 0


def test_public_autonomy_creation_cannot_spoof_parent_run_link_or_cross_takeover(control_run):
    client, sessions, project_id, parent_run_id = control_run
    response = client.post(
        f"/projects/{project_id}/autonomy/runs",
        json={"scene_budget": 1, "config": {"auto_director_run_id": parent_run_id}},
    )

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "AUTONOMY_PARENT_LINK_RESERVED"
    with sessions() as db:
        assert db.query(AutonomousWorldRun).count() == 0


def test_standalone_run_stops_after_committed_scene_when_director_is_taken_over(control_run, monkeypatch):
    _, sessions, project_id, parent_run_id = control_run
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.RUNNING, scene_budget=2,
    )
    service = AutonomousWorldLoopService()
    guard_calls = 0
    scene_calls = 0
    provider_calls = 0
    stale_parent_pause_reason = None

    def progression_guard(db):
        nonlocal guard_calls
        guard_calls += 1
        if guard_calls == 3:
            _persist_author_takeover(sessions, project_id, parent_run_id)
            assert cached_parent.pause_reason == stale_parent_pause_reason
        service._lock_project_for_progression(db, project_id)

    def commit_synthetic_scene(db, run, request_key, request_offset, **_kwargs):
        nonlocal scene_calls, provider_calls
        scene_calls += 1
        provider_calls += 1
        run.committed_scene_count += 1
        step = AutonomousWorldStep(
            project_id=project_id,
            run_id=run.id,
            ordinal=request_offset + 1,
            status=AutonomousStepStatus.COMMITTED,
            request_key=request_key,
            request_offset=request_offset,
            stage="synthetic",
            scene_sequence_before=request_offset,
            world_fingerprint_before="synthetic-world",
        )
        db.add(step)
        db.flush()
        return step

    monkeypatch.setattr(service, "advance_one_scene", commit_synthetic_scene)
    with sessions() as db:
        cached_parent = db.get(AutoDirectorRun, parent_run_id)
        stale_parent_pause_reason = cached_parent.pause_reason
        db.info["author_progression_guard"] = progression_guard

        with pytest.raises(ValueError, match="AUTHOR_CONTROL_RETURN_REQUIRED"):
            service.advance(db, autonomous_run_id, max_scenes=2)
        db.rollback()

    assert guard_calls == 3
    assert scene_calls == 1
    assert provider_calls == 1
    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        child = db.get(AutonomousWorldRun, autonomous_run_id)
        steps = db.query(AutonomousWorldStep).filter_by(run_id=autonomous_run_id).all()
        assert parent.status == AutoDirectorRunStatus.PAUSED
        assert parent.pause_reason == "AUTHOR_TAKEOVER"
        assert parent.context["author_control_return_required"] is True
        assert child.status == AutonomousRunStatus.RUNNING
        assert child.committed_scene_count == 1
        assert len(steps) == 1
        assert steps[0].status == AutonomousStepStatus.COMMITTED


def test_persisted_takeover_after_scene_rollback_blocks_failure_recovery(control_run, monkeypatch):
    _, sessions, project_id, parent_run_id = control_run
    autonomous_run_id = _autonomous_run(sessions, project_id, AutonomousRunStatus.RUNNING)
    service = AutonomousWorldLoopService()
    guard_calls = 0
    def progression_guard(db):
        nonlocal guard_calls
        guard_calls += 1
        if guard_calls == 3:
            stale_parent = db.get(AutoDirectorRun, parent_run_id)
            stale_pause_reason = stale_parent.pause_reason
            db.execute(
                update(AutoDirectorRun)
                .where(AutoDirectorRun.id == parent_run_id)
                .values(
                    status=AutoDirectorRunStatus.PAUSED,
                    current_stage=AutoDirectorStage.PAUSED,
                    pause_reason="AUTHOR_TAKEOVER",
                    worker_claim_token=None,
                    worker_lease_until=None,
                    context={"author_control_return_required": True},
                )
                .execution_options(synchronize_session=False)
            )
            db.commit()
            assert stale_parent.pause_reason == stale_pause_reason
        service._lock_project_for_progression(db, project_id)

    def fail_with_uncommitted_step(db, _run, request_key, request_offset, **_kwargs):
        partial_step = AutonomousWorldStep(
            project_id=project_id,
            run_id=autonomous_run_id,
            ordinal=request_offset + 1,
            status=AutonomousStepStatus.FAILED,
            request_key=request_key,
            request_offset=request_offset,
            stage="synthetic",
            scene_sequence_before=request_offset,
            world_fingerprint_before="synthetic-world",
        )
        db.add(partial_step)
        db.flush()
        raise RuntimeError("synthetic scene failure requiring rollback")

    monkeypatch.setattr(service, "advance_one_scene", fail_with_uncommitted_step)
    with sessions() as db:
        db.get(AutoDirectorRun, parent_run_id)
        db.info["author_progression_guard"] = progression_guard

        with pytest.raises(ValueError, match="AUTHOR_CONTROL_RETURN_REQUIRED"):
            service.advance(db, autonomous_run_id, max_scenes=1)
        db.rollback()

    assert guard_calls == 3
    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        child = db.get(AutonomousWorldRun, autonomous_run_id)
        steps = db.query(AutonomousWorldStep).filter_by(run_id=autonomous_run_id).all()
        assert parent.pause_reason == "AUTHOR_TAKEOVER"
        assert parent.context["author_control_return_required"] is True
        assert child.status == AutonomousRunStatus.RUNNING
        assert child.stop_reason is None
        assert child.last_error_code is None
        assert child.last_error_detail == {}
        assert child.committed_scene_count == 0
        assert steps == []


@pytest.mark.parametrize("route_alias", ["autonomy/runs", "autonomous-runs"])
@pytest.mark.parametrize("branch_id", ["synthetic-branch-id", None])
def test_public_autonomy_creation_rejects_reserved_chapter_branch(control_run, route_alias, branch_id):
    client, sessions, project_id, _ = control_run

    response = client.post(
        f"/projects/{project_id}/{route_alias}",
        json={"scene_budget": 1, "config": {"chapter_world_branch_id": branch_id}},
    )

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "AUTONOMY_CHAPTER_BRANCH_RESERVED"
    with sessions() as db:
        assert db.query(AutonomousWorldRun).count() == 0


def test_standalone_terminal_run_cannot_activate_parent_chapter_branch(control_run):
    _, sessions, project_id, parent_run_id = control_run
    branch_id = _open_chapter_branch(sessions, project_id, parent_run_id)
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.COMPLETED,
    )
    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        parent.status = AutoDirectorRunStatus.PAUSED
        parent.current_stage = AutoDirectorStage.PAUSED
        parent.pause_reason = "USER_PAUSED"
        parent.worker_claim_token = None
        parent.worker_lease_until = None

        run = db.get(AutonomousWorldRun, autonomous_run_id)
        run.active = False
        run.config = {"chapter_world_branch_id": branch_id}
        original_state = (run.status, run.active, run.stop_reason, run.committed_scene_count, run.config)
        db.commit()

    with sessions() as db:
        with pytest.raises(ValueError, match="CHAPTER_WORLD_BRANCH_SCOPE_MISMATCH"):
            AutonomousWorldLoopService().resume(db, autonomous_run_id)
        assert ChapterWorldBranchService.active(db) is None
        db.rollback()

    with sessions() as db:
        parent = db.get(AutoDirectorRun, parent_run_id)
        run = db.get(AutonomousWorldRun, autonomous_run_id)
        branch = db.get(ChapterWorldBranch, branch_id)
        assert parent.status == AutoDirectorRunStatus.PAUSED
        assert parent.pause_reason == "USER_PAUSED"
        assert (run.status, run.active, run.stop_reason, run.committed_scene_count, run.config) == original_state
        assert branch.status == ChapterWorldBranchStatus.OPEN
        assert db.query(AutonomousWorldRun).filter_by(project_id=project_id, active=True).count() == 0


def test_matching_director_branch_still_activates_for_managed_run(control_run):
    _, sessions, project_id, parent_run_id = control_run
    branch_id = _open_chapter_branch(sessions, project_id, parent_run_id)
    autonomous_run_id = _autonomous_run(
        sessions, project_id, AutonomousRunStatus.PAUSED, parent_run_id=parent_run_id,
    )
    service = AutonomousWorldLoopService()

    with sessions() as db:
        run = db.get(AutonomousWorldRun, autonomous_run_id)
        run.config = {
            **run.config,
            "chapter_world_branch_id": branch_id,
        }
        db.info["author_progression_guard"] = lambda _session: None

        activated = service._activate_chapter_branch(db, run)

        assert activated.id == branch_id
        assert ChapterWorldBranchService.active(db).id == branch_id
