"""Control the author volume worker without touching the author's database."""
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ["AI_PROVIDER"] = "disabled"
os.environ["AI_API_KEY"] = ""
os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
os.environ["AI_EMBEDDING_API_KEY"] = ""

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.settings import Settings
Settings.model_config["env_file"] = None

import app.api as api_module
import app.main as main_module
from app.routes import author_guided_volume as author_volume_routes
from app.auto_director_worker import AutoDirectorWorker
from app.db import Base
from app.main import app
from app.models import (
    AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage,
    AutoDirectorStep, AutoDirectorStepStatus, Chapter, ChapterPlanningWindow,
    ChapterWindowStatus, ChapterWorldBranch, ChapterWorldBranchStatus,
    Project, VolumeContract, VolumeContractStatus, WriterDraftStatus, WriterPOVMode,
    ChapterWriterDraft, new_id,
)


@pytest.fixture
def control_api(monkeypatch, tmp_path):
    monkeypatch.setattr(main_module.auto_director_worker, "start", lambda: None)
    monkeypatch.setattr(main_module.auto_director_worker, "stop", lambda: None)
    engine = create_engine(f"sqlite:///{tmp_path / 'control.sqlite'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as db:
        project = Project(name="隔离卷控件测试", story_seed="仅使用 fake 测试数据")
        db.add(project)
        db.flush()
        volumes = []
        for number in (1, 2):
            volume = VolumeContract(
                project_id=project.id, volume_number=number,
                status=VolumeContractStatus.ACTIVE,
                title=f"测试卷 {number}", fingerprint=f"volume-{number}",
            )
            db.add(volume)
            db.flush()
            window = ChapterPlanningWindow(
                project_id=project.id, volume_id=volume.id,
                start_chapter_number=1, end_chapter_number=5,
                status=ChapterWindowStatus.ACTIVE,
                plan_fingerprint=f"window-{number}",
            )
            db.add(window)
            db.flush()
            volumes.append((volume, window))
        db.commit()
        project_id = project.id
        (first_volume, first_window), (second_volume, second_window) = volumes
        volume_ids = (first_volume.id, second_volume.id)
        window_ids = (first_window.id, second_window.id)
    monkeypatch.setattr(api_module, "SessionLocal", session_factory)
    yield {
        "client": TestClient(app), "Session": session_factory,
        "project_id": project_id, "volume_ids": volume_ids,
        "window_ids": window_ids,
    }
    engine.dispose()


def add_run(context, *, volume_index=0, status=AutoDirectorRunStatus.RUNNING,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION, max_retries=2,
            failed_attempt=None):
    with context["Session"]() as db:
        project_id = context["project_id"]
        volume_id = context["volume_ids"][volume_index]
        window_id = context["window_ids"][volume_index]
        run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=f"control-{volume_index}-{status.value}-{stage.value}",
            run_mode="AUTHOR_GUIDED_VOLUME", status=status, current_stage=stage,
            settings={"max_retries": max_retries},
            context={"volume_id": volume_id, "window_id": window_id, "execute_window": True},
        )
        db.add(run)
        db.flush()
        if failed_attempt is not None:
            step = AutoDirectorStep(
                run_id=run.id, stage=AutoDirectorStage.CHAPTER_WINDOW_PLANNING,
                status=AutoDirectorStepStatus.FAILED, attempt=failed_attempt,
                input_fingerprint=f"failed-{failed_attempt}", error_code="PLAN_PROVIDER_FAILED",
            )
            db.add(step)
            db.flush()
            run.context = {**run.context, "failed_step_id": step.id}
        db.commit()
        return run.id


def add_over_limit_parse_failure(context, *, attempt=3, max_retries=2,
                                 pause_reason="MODEL_OUTPUT_INVALID",
                                 branch_scene_ids=None, worker_claim=False,
                                 prior_override=False, error_code="MODEL_OUTPUT_INVALID",
                                 checkpoint_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
                                 run_status=AutoDirectorRunStatus.FAILED,
                                 run_stage=AutoDirectorStage.FAILED,
                                 missing_branch=False, draft_status=None):
    with context["Session"]() as db:
        project_id = context["project_id"]
        volume_id = context["volume_ids"][0]
        window_id = context["window_ids"][0]
        run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=f"retry-override-{attempt}-{error_code}-{pause_reason}",
            run_mode="AUTHOR_GUIDED_VOLUME",
            status=run_status,
            current_stage=run_stage,
            pause_reason=pause_reason,
            settings={"max_retries": max_retries},
            context={"volume_id": volume_id, "window_id": window_id, "current_chapter_number": 8},
            worker_claim_token="claimed" if worker_claim else None,
        )
        db.add(run)
        db.flush()
        chapter_id = new_id()
        branch = ChapterWorldBranch(
            id=new_id(), project_id=project_id, run_id=run.id,
            chapter_id=chapter_id, chapter_number=8,
            status=ChapterWorldBranchStatus.OPEN,
            base_world_fingerprint="base-world", base_history_fingerprint="base-history",
            current_fingerprint="base-world", state_overrides={}, staged_cognition={},
            state_changes=[], scene_ids=list(branch_scene_ids or []), performance_ids=[],
        )
        chapter = Chapter(
            id=chapter_id, project_id=project_id, world_branch_id=branch.id,
            pending_world_branch_id=branch.id, number=8, active=True,
            content=None, current_writer_draft_id=None,
        )
        db.add_all([branch, chapter])
        if draft_status is not None:
            db.add(ChapterWriterDraft(
                project_id=project_id,
                chapter_id=chapter_id,
                version=1,
                status=draft_status,
                request_fingerprint="synthetic-request",
                chapter_structure_fingerprint="synthetic-structure",
                chapter_source_fingerprint="synthetic-source",
                writer_context_fingerprint="synthetic-writer-context",
                source_structure_status="LEGACY",
                source_scene_ids=[],
                source_manifest={},
                writing_bible_fingerprint="synthetic-bible",
                pov_mode=WriterPOVMode.THIRD_PERSON_LIMITED,
                content="synthetic draft body",
            ))
        step = AutoDirectorStep(
            run_id=run.id,
            stage=checkpoint_stage,
            status=AutoDirectorStepStatus.FAILED,
            attempt=attempt,
            input_fingerprint=f"failed-window-{attempt}",
            error_code=error_code,
            token_usage={},
        )
        db.add(step)
        db.flush()
        context_value = {**run.context, "chapter_world_branch_id": branch.id, "failed_step_id": step.id, "failed_stage": checkpoint_stage.value}
        if missing_branch:
            context_value.pop("chapter_world_branch_id")
        if prior_override:
            context_value["one_shot_retry_overrides"] = [{"checkpoint_id": step.id}]
        run.context = context_value
        db.commit()
        return run.id, step.id


def test_pause_volume_stops_worker_and_only_reschedules_the_run_window(control_api):
    run_id = add_run(control_api)
    url = f"/projects/{control_api['project_id']}/volumes/{control_api['volume_ids'][0]}/pause"
    response = control_api["client"].post(url, json={"reason": "检查章节走向"})
    assert response.status_code == 200, response.text
    assert response.json()["paused"] is True
    assert response.json()["run"]["id"] == run_id

    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.current_stage == AutoDirectorStage.PAUSED
        assert run.context["stop_requested"] is True
        assert run.context["resume_stage"] == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
        paused_window = db.get(ChapterPlanningWindow, control_api["window_ids"][0])
        unrelated_window = db.get(ChapterPlanningWindow, control_api["window_ids"][1])
        assert paused_window.status == ChapterWindowStatus.PLANNING
        assert paused_window.author_note == "检查章节走向"
        assert unrelated_window.status == ChapterWindowStatus.ACTIVE

    # The background worker selects RUNNING rows only, so a subsequent poll
    # cannot advance a paused checkpoint.
    assert AutoDirectorWorker(control_api["Session"], poll_seconds=0).run_once() is False


@pytest.mark.parametrize("action", ["continue", "extend"])
def test_exhausted_volume_checkpoint_blocks_without_changing_volume_or_window(control_api, action):
    run_id = add_run(
        control_api, status=AutoDirectorRunStatus.FAILED,
        stage=AutoDirectorStage.FAILED, max_retries=2, failed_attempt=3,
    )
    volume_id = control_api["volume_ids"][0]
    window_id = control_api["window_ids"][0]
    with control_api["Session"]() as db:
        before_volume = db.get(VolumeContract, volume_id).status
        before_window = db.get(ChapterPlanningWindow, window_id).status

    response = control_api["client"].post(
        f"/projects/{control_api['project_id']}/volumes/{volume_id}/{action}",
        json={"window_size": 8},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "MAX_RETRIES_REACHED"

    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.BLOCKED
        assert run.current_stage == AutoDirectorStage.BLOCKED
        assert run.pause_reason == "MAX_RETRIES_REACHED"
        assert db.get(VolumeContract, volume_id).status == before_volume
        assert db.get(ChapterPlanningWindow, window_id).status == before_window
        assert db.get(AutoDirectorStep, run.context["failed_step_id"]).attempt == 3


def test_author_pause_resumes_without_spending_a_retry_and_clears_stop_flag(control_api):
    run_id = add_run(
        control_api, status=AutoDirectorRunStatus.PAUSED,
        stage=AutoDirectorStage.PAUSED,
    )
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.context = {**run.context, "resume_stage": AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value, "stop_requested": True}
        run.pause_reason = "AUTHOR_PAUSED"
        run.settings = {**run.settings, "max_retries": 0}
        db.commit()

    response = control_api["client"].post(
        f"/projects/{control_api['project_id']}/volumes/{control_api['volume_ids'][0]}/continue",
        json={},
    )
    assert response.status_code == 200, response.text
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.RUNNING
        assert run.current_stage == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION
        assert run.context["stop_requested"] is False
        assert run.pause_reason is None


def test_volume_controls_do_not_retry_a_run_owned_by_another_volume(control_api):
    run_id = add_run(
        control_api, volume_index=0, status=AutoDirectorRunStatus.FAILED,
        stage=AutoDirectorStage.FAILED, max_retries=0, failed_attempt=1,
    )
    response = control_api["client"].post(
        f"/projects/{control_api['project_id']}/volumes/{control_api['volume_ids'][1]}/continue",
        json={},
    )
    assert response.status_code == 200, response.text
    with control_api["Session"]() as db:
        assert db.get(AutoDirectorRun, run_id).status == AutoDirectorRunStatus.FAILED


def test_author_can_authorize_exactly_one_structured_output_retry_overage(control_api):
    run_id, checkpoint_id = add_over_limit_parse_failure(control_api)
    url = f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry"
    response = control_api["client"].post(
        url, json={"authorization": "MODEL_OUTPUT_INVALID"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "RUNNING"
    assert response.json()["current_stage"] == "CHAPTER_WINDOW_EXECUTION"
    audit = response.json()["context"]["one_shot_retry_overrides"]
    assert len(audit) == 1
    assert audit[0]["checkpoint_id"] == checkpoint_id
    assert audit[0]["checkpoint_attempt"] == 3
    assert audit[0]["configured_max_retries"] == 2
    assert audit[0]["reason"] == "MODEL_OUTPUT_INVALID"
    assert audit[0]["state_before_retry"]["branch_scene_count"] == 0

    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.settings["max_retries"] == 2
        assert len(run.context["one_shot_retry_overrides"]) == 1
        assert run.status == AutoDirectorRunStatus.RUNNING
        assert db.get(AutoDirectorStep, checkpoint_id).attempt == 3


def test_one_shot_retry_overage_cannot_be_reused(control_api):
    run_id, _ = add_over_limit_parse_failure(control_api)
    url = f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry"
    authorized = control_api["client"].post(
        url, json={"authorization": "MODEL_OUTPUT_INVALID"},
    )
    assert authorized.status_code == 200

    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.status = AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.FAILED
        run.pause_reason = "MODEL_OUTPUT_INVALID"
        db.commit()

    repeated = control_api["client"].post(
        url, json={"authorization": "MODEL_OUTPUT_INVALID"},
    )
    assert repeated.status_code == 409
    assert repeated.json()["detail"]["code"] == "ONE_SHOT_RETRY_OVERRIDE_NOT_ALLOWED"
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.FAILED
        assert len(run.context["one_shot_retry_overrides"]) == 1


@pytest.mark.parametrize("action", ["retry", "resume"])
def test_generic_retry_paths_cannot_raise_author_guided_retry_limit(control_api, action):
    run_id, _ = add_over_limit_parse_failure(control_api)
    url = f"/projects/{control_api['project_id']}/auto-director/runs/{run_id}/{action}"

    response = control_api["client"].post(url, json={"max_retries": 10})

    assert response.status_code == 409, response.text
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.settings["max_retries"] == 2
        assert run.status == AutoDirectorRunStatus.FAILED
        assert run.pause_reason == "MODEL_OUTPUT_INVALID"
        assert not (run.context or {}).get("one_shot_retry_overrides")


@pytest.mark.parametrize(
    "overrides",
    [
        {"error_code": "COST_BUDGET_EXCEEDED", "pause_reason": "COST_BUDGET_EXCEEDED"},
        {"attempt": 4},
        {"branch_scene_ids": ["staged-scene"]},
        {"worker_claim": True},
        {"draft_status": WriterDraftStatus.VALIDATED},
        {"checkpoint_stage": AutoDirectorStage.CHAPTER_EXECUTION},
        {"run_status": AutoDirectorRunStatus.PAUSED, "run_stage": AutoDirectorStage.PAUSED},
        {"missing_branch": True},
    ],
    ids=[
        "wrong-error", "more-than-one-overage", "nonempty-branch", "active-worker-claim",
        "validated-draft-exists",
        "wrong-checkpoint-stage", "wrong-run-status", "missing-chapter-branch",
    ],
)
def test_one_shot_retry_overage_rejects_unsafe_checkpoints(control_api, overrides):
    run_id, _ = add_over_limit_parse_failure(control_api, **overrides)
    url = f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry"
    response = control_api["client"].post(
        url, json={"authorization": "MODEL_OUTPUT_INVALID"},
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "ONE_SHOT_RETRY_OVERRIDE_NOT_ALLOWED"
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == overrides.get("run_status", AutoDirectorRunStatus.FAILED)
        assert not (run.context or {}).get("one_shot_retry_overrides")


def test_retry_overage_without_explicit_authorization_remains_blocked(control_api):
    run_id, _ = add_over_limit_parse_failure(control_api)
    response = control_api["client"].post(
        f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry",
    )
    assert response.status_code == 200
    assert response.json()["status"] == "BLOCKED"
    assert response.json()["pause_reason"] == "MAX_RETRIES_REACHED"
    assert not response.json()["context"].get("one_shot_retry_overrides")


def test_one_shot_retry_overage_rejects_a_second_explicit_authorization(control_api):
    run_id, _ = add_over_limit_parse_failure(control_api, prior_override=True)
    response = control_api["client"].post(
        f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry",
        json={"authorization": "MODEL_OUTPUT_INVALID"},
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "ONE_SHOT_RETRY_OVERRIDE_NOT_ALLOWED"
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.FAILED
        assert len(run.context["one_shot_retry_overrides"]) == 1


def test_concurrent_one_shot_retry_authorizations_are_consumed_once(control_api, monkeypatch):
    run_id, checkpoint_id = add_over_limit_parse_failure(control_api)
    url = f"/projects/{control_api['project_id']}/author-guided-volume/runs/{run_id}/retry"
    barrier = Barrier(2)
    original_authorize = author_volume_routes._authorize_one_shot_retry_overage

    def authorize_after_both_requests_read(*args, **kwargs):
        audit = original_authorize(*args, **kwargs)
        barrier.wait(timeout=10)
        return audit

    monkeypatch.setattr(
        author_volume_routes,
        "_authorize_one_shot_retry_overage",
        authorize_after_both_requests_read,
    )

    def send_authorization(_):
        client = TestClient(app)
        try:
            return client.post(url, json={"authorization": "MODEL_OUTPUT_INVALID"})
        finally:
            client.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(send_authorization, range(2)))

    assert sorted(response.status_code for response in responses) == [200, 409]
    conflict = next(response for response in responses if response.status_code == 409)
    assert conflict.json()["detail"]["code"] == "ONE_SHOT_RETRY_OVERRIDE_STALE"
    with control_api["Session"]() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.RUNNING
        assert run.context["one_shot_retry_overrides"][0]["checkpoint_id"] == checkpoint_id
        assert len(run.context["one_shot_retry_overrides"]) == 1
        assert db.get(AutoDirectorStep, checkpoint_id).attempt == 3
