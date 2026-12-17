from datetime import datetime, timedelta

import pytest
from sqlalchemy import select

from app.ai.errors import (
    MODEL_AUTH_FAILED,
    COST_BUDGET_EXCEEDED,
    MODEL_PROVIDER_NOT_CONFIGURED,
    MODEL_RATE_LIMITED,
    MODEL_TIMEOUT,
    MODEL_UPSTREAM_ERROR,
    ModelProviderError,
)
from app.auto_director import _UsageTrackingProvider
from app.author_recovery import LostRunClaim, recovery_payload, utc_now
from app.auto_director_worker import AutoDirectorWorker
from app.models import AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep, AutoDirectorStepStatus, Project
from test_author_guided_volume import _setup


@pytest.fixture
def active_run(monkeypatch):
    client, sessions, project_id = _setup(monkeypatch)
    created = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": "recovery-worker", "continuous_chapter_progression": True},
    )
    assert created.status_code == 201, created.text
    return client, sessions, project_id, created.json()["id"]


def test_only_one_worker_claims_and_stale_lease_can_be_recovered(active_run):
    client, sessions, project_id, run_id = active_run
    first, second = AutoDirectorWorker(sessions), AutoDirectorWorker(sessions)
    with sessions() as db:
        db.get(AutoDirectorRun, run_id).settings = {"target_words_per_chapter": 1500}
        db.commit()
    stale_claim = first._claim()
    assert stale_claim and second._claim() is None

    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.worker_claim_token == stale_claim[1]
        run.worker_lease_until = utc_now() - timedelta(seconds=1)
        db.commit()

    new_claim = second._claim()
    assert new_claim and new_claim[0] == run_id and new_claim[1] != stale_claim[1]
    with sessions() as db:
        assert recovery_payload(db.get(AutoDirectorRun, run_id))["reserved_tokens"] == 3000
        with pytest.raises(LostRunClaim):
            first._fence(db, *stale_claim)

    paused = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/pause", json={"reason": "AUTHOR_PAUSED"})
    assert paused.status_code == 200, paused.text
    with sessions() as db:
        assert db.get(AutoDirectorRun, run_id).worker_claim_token is None
        with pytest.raises(LostRunClaim):
            second._fence(db, *new_claim)


def test_worker_does_not_claim_another_run_while_project_takeover_is_unreturned(active_run):
    _, sessions, project_id, takeover_run_id = active_run
    with sessions() as db:
        takeover = db.get(AutoDirectorRun, takeover_run_id)
        takeover.status = AutoDirectorRunStatus.PAUSED
        takeover.current_stage = AutoDirectorStage.PAUSED
        takeover.pause_reason = "AUTHOR_TAKEOVER"
        takeover.context = {"author_control_return_required": True}
        other = AutoDirectorRun(
            project_id=project_id,
            idempotency_key="worker-project-takeover-other-run",
            run_mode="FULL_AUTO",
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.FRAMING,
            context={},
        )
        db.add(other)
        db.commit()
        other_run_id = other.id

    worker = AutoDirectorWorker(sessions)
    assert worker._claim() is None
    with sessions() as db:
        assert db.get(AutoDirectorRun, other_run_id).worker_claim_token is None
        assert db.get(AutoDirectorRun, takeover_run_id).pause_reason == "AUTHOR_TAKEOVER"
        takeover = db.get(AutoDirectorRun, takeover_run_id)
        takeover.context = {
            "author_control_return_required": False,
            "author_control_returned_at": "2026-12-17T00:00:00Z",
            "author_control_return_confirmation": "RETURN_CONTROL_TO_AUTOMATION",
        }
        db.commit()
    returned_claim = worker._claim()
    assert returned_claim and returned_claim[0] == other_run_id
    with sessions() as db:
        other = db.get(AutoDirectorRun, other_run_id)
        other.worker_claim_token = None
        other.worker_lease_until = None
        db.commit()


def test_worker_rechecks_project_takeover_after_claim_before_advancing(active_run, monkeypatch):
    _, sessions, project_id, active_run_id = active_run
    takeover_run = AutoDirectorRun(
        project_id=project_id,
        idempotency_key="worker-takeover-after-claim",
        run_mode="AUTHOR_GUIDED_VOLUME",
        status=AutoDirectorRunStatus.PAUSED,
        current_stage=AutoDirectorStage.PAUSED,
        pause_reason="AUTHOR_PAUSED",
        context={},
    )
    with sessions() as db:
        db.add(takeover_run)
        db.commit()
        takeover_run_id = takeover_run.id

    worker = AutoDirectorWorker(sessions)
    claim = worker._claim()
    assert claim and claim[0] == active_run_id

    with sessions() as db:
        takeover = db.get(AutoDirectorRun, takeover_run_id)
        takeover.pause_reason = "AUTHOR_TAKEOVER"
        takeover.context = {"author_control_return_required": True}
        db.commit()

    monkeypatch.setattr(worker, "_claim", lambda: claim)
    monkeypatch.setattr(worker, "_advance", lambda *_args: pytest.fail("worker must not advance after project takeover"))

    assert worker.run_once() is True
    with sessions() as db:
        assert db.get(AutoDirectorRun, active_run_id).worker_claim_token is None
        assert db.get(AutoDirectorRun, takeover_run_id).pause_reason == "AUTHOR_TAKEOVER"


def test_worker_does_not_starve_other_projects_behind_taken_over_candidates(active_run):
    _, sessions, project_id, takeover_run_id = active_run
    with sessions() as db:
        takeover = db.get(AutoDirectorRun, takeover_run_id)
        takeover.status = AutoDirectorRunStatus.PAUSED
        takeover.current_stage = AutoDirectorStage.PAUSED
        takeover.pause_reason = "AUTHOR_TAKEOVER"
        takeover.context = {"author_control_return_required": True}
        blocked = [
            AutoDirectorRun(
                project_id=project_id,
                idempotency_key=f"blocked-worker-candidate-{index}",
                run_mode="FULL_AUTO",
                status=AutoDirectorRunStatus.RUNNING,
                current_stage=AutoDirectorStage.FRAMING,
                context={},
                updated_at=datetime(2000, 1, 1) + timedelta(seconds=index),
            )
            for index in range(51)
        ]
        other_project = Project(name="Synthetic independent worker project")
        db.add_all([*blocked, other_project])
        db.flush()
        eligible = AutoDirectorRun(
            project_id=other_project.id,
            idempotency_key="eligible-after-blocked-page",
            run_mode="FULL_AUTO",
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.FRAMING,
            context={},
            updated_at=datetime(2001, 1, 1),
        )
        db.add(eligible)
        db.commit()
        eligible_id = eligible.id

    claimed = AutoDirectorWorker(sessions)._claim()

    assert claimed and claimed[0] == eligible_id
    with sessions() as db:
        eligible = db.get(AutoDirectorRun, eligible_id)
        assert eligible.worker_claim_token == claimed[1]
        for candidate in db.scalars(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id)).all():
            if candidate.id != takeover_run_id:
                assert candidate.worker_claim_token is None
        eligible.worker_claim_token = None
        eligible.worker_lease_until = None
        db.commit()


@pytest.mark.parametrize("code,status,expected", [
    (MODEL_RATE_LIMITED, 429, True),
    (MODEL_TIMEOUT, None, True),
    (MODEL_UPSTREAM_ERROR, 503, True),
    (MODEL_UPSTREAM_ERROR, 400, False),
    (MODEL_AUTH_FAILED, 401, False),
])
def test_provider_failure_is_retried_only_when_temporary(active_run, code, status, expected):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {"max_retries": 2, "operational_token_budget": 10000}
        worker._handle_failure(db, run, code=code, stage="QUALITY_REVIEW", upstream_status=status, step_id="review-1")
        if expected:
            assert run.status == AutoDirectorRunStatus.RUNNING
            assert run.recovery_attempts == 1 and run.next_retry_at > utc_now()
            assert recovery_payload(run)["state"] == "WAITING_RETRY"
        elif code == MODEL_AUTH_FAILED:
            assert run.status == AutoDirectorRunStatus.BLOCKED
            assert recovery_payload(run)["state"] == "NEEDS_AUTHOR"
        else:
            assert run.status == AutoDirectorRunStatus.FAILED
            assert recovery_payload(run)["state"] == "NEEDS_AUTHOR"


def test_retry_exhaustion_stops_and_requires_author_action(active_run):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {"max_retries": 1, "operational_token_budget": 10000}
        worker._handle_failure(db, run, code=MODEL_RATE_LIMITED, stage="QUALITY_REVIEW", step_id="review-1")
        assert run.recovery_attempts == 1 and run.next_retry_at
        run.next_retry_at = None
        worker._handle_failure(db, run, code=MODEL_RATE_LIMITED, stage="QUALITY_REVIEW", step_id="review-1")
        assert run.recovery_attempts == 1
        assert run.status == AutoDirectorRunStatus.BLOCKED
        assert run.pause_reason == "AUTO_RETRY_EXHAUSTED"
        assert recovery_payload(run)["state"] == "NEEDS_AUTHOR"


def test_budget_includes_uncertain_usage_reserve_and_stops_at_saved_checkpoint(active_run):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {"operational_token_budget": 110}
        run.total_tokens = 90
        run.context = {"recovery_reserved_tokens": 20}
        run.current_stage = AutoDirectorStage.QUALITY_REVIEW
        run.checkpoint_stage = AutoDirectorStage.CHAPTER_EXECUTION.value
        run.checkpoint_saved_at = datetime.utcnow()
        step = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.QUALITY_REVIEW,
            status=AutoDirectorStepStatus.RUNNING,
            input_fingerprint="budget-pause-active-step",
        )
        db.add(step)
        db.flush()
        worker._handle_failure(db, run, code=MODEL_TIMEOUT, stage="QUALITY_REVIEW", step_id="review-timeout")
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.pause_reason == "TOKEN_BUDGET_EXCEEDED"
        assert run.recovery_usage_uncertain
        state = recovery_payload(run)
        assert state["usage_uncertain"] and state["last_checkpoint"]["stage"] == AutoDirectorStage.CHAPTER_EXECUTION.value
        assert run.current_stage == AutoDirectorStage.PAUSED
        assert step.status == AutoDirectorStepStatus.PAUSED
        assert step.error_code == "TOKEN_BUDGET_EXCEEDED"


def test_provider_cost_limit_pauses_the_run_without_counting_a_provider_call(active_run):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.current_stage = AutoDirectorStage.CHAPTER_EXECUTION
        running_steps = [
            AutoDirectorStep(
                run_id=run.id,
                stage=stage,
                status=AutoDirectorStepStatus.RUNNING,
                input_fingerprint=f"cost-budget-{stage.value}",
                attempt=2,
                calls=1,
                token_usage={"calls": 1, "unknown_usage_calls": 1, "usage_status": "UNKNOWN"},
            )
            for stage in (AutoDirectorStage.CHAPTER_EXECUTION, AutoDirectorStage.QUALITY_REVIEW)
        ]
        other_run = AutoDirectorRun(
            project_id=run.project_id,
            idempotency_key="cost-budget-other-run",
            status=AutoDirectorRunStatus.PAUSED,
        )
        db.add(other_run)
        db.flush()
        committed_step = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.IDEA,
            status=AutoDirectorStepStatus.COMMITTED,
            input_fingerprint="cost-budget-committed",
        )
        other_running_step = AutoDirectorStep(
            run_id=other_run.id,
            stage=AutoDirectorStage.CHAPTER_EXECUTION,
            status=AutoDirectorStepStatus.RUNNING,
            input_fingerprint="cost-budget-other-run-running",
        )
        db.add_all([*running_steps, committed_step, other_running_step])
        db.flush()

        worker._handle_failure(
            db,
            run,
            code=COST_BUDGET_EXCEEDED,
            stage=AutoDirectorStage.CHAPTER_EXECUTION.value,
            accounted_calls=0,
        )

        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.current_stage == AutoDirectorStage.PAUSED
        assert run.pause_reason == COST_BUDGET_EXCEEDED
        assert run.context["resume_stage"] == AutoDirectorStage.CHAPTER_EXECUTION.value
        assert run.total_calls == 0
        assert all(step.status == AutoDirectorStepStatus.PAUSED for step in running_steps)
        assert all(step.error_code == COST_BUDGET_EXCEEDED for step in running_steps)
        assert all(step.completed_at is not None for step in running_steps)
        assert all(step.attempt == 2 and step.calls == 1 for step in running_steps)
        assert all(step.token_usage == {"calls": 1, "unknown_usage_calls": 1, "usage_status": "UNKNOWN"} for step in running_steps)
        assert committed_step.status == AutoDirectorStepStatus.COMMITTED
        assert other_running_step.status == AutoDirectorStepStatus.RUNNING


def test_model_call_budget_preflights_prompt_tokens_before_provider_request(active_run):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {
            "operational_token_budget": 5000,
            "target_words_per_chapter": 10,
            "recovery_unknown_call_reserve_tokens": 64,
        }
        run.total_tokens = 4000
        db.info["auto_pending_total_tokens"] = 100
        class Provider:
            name = "fake"

            def __init__(self):
                self.calls = 0

            def generate(self, messages, model):
                self.calls += 1
                return "ok"

        provider = Provider()

        def guard(messages, model):
            worker._check_model_call_budget(db, run, messages)

        tracked_provider = _UsageTrackingProvider(provider, guard)

        tracked_provider.generate([{"role": "user", "content": "短提示"}], "test-model")
        assert provider.calls == 1

        oversized_prompt = [{"role": "user", "content": "潮" * 1000}]
        with pytest.raises(ModelProviderError) as error:
            tracked_provider.generate(oversized_prompt, "test-model")

        assert error.value.code == "TOKEN_BUDGET_EXCEEDED"
        assert provider.calls == 1


def test_recorded_unknown_usage_is_not_reserved_twice_on_retry(active_run):
    _, sessions, _, run_id = active_run
    worker = AutoDirectorWorker(sessions)
    with sessions() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {"max_retries": 2, "operational_token_budget": 10000, "target_words_per_chapter": 1500}
        run.context = {"recovery_reserved_tokens": 3000}
        step = AutoDirectorStep(
            run_id=run.id, stage=AutoDirectorStage.QUALITY_REVIEW,
            status="FAILED", attempt=1, input_fingerprint="critic-unknown-usage",
            calls=1, total_tokens=0,
            token_usage={"calls": 1, "unknown_usage_calls": 1, "usage_status": "UNKNOWN"},
        )
        db.add(step); db.flush()
        run.context = {**run.context, "failed_step_id": step.id}
        worker._handle_failure(db, run, code=MODEL_TIMEOUT, stage="QUALITY_REVIEW", step_id=step.id, accounted_calls=1)

        assert run.context["recovery_reserved_tokens"] == 3000
        assert run.recovery_usage_uncertain
        assert run.recovery_attempts == 1
