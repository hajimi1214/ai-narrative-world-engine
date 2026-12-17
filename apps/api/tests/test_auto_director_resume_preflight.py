import json
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api_module
import app.routes.auto_director as auto_director_route
from app.db import Base
from app.main import app
from app.models import AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, Project
from app.tidal_echo_connection import configure_additional_spend_limit


MODEL_ID = "synthetic-model"
BASE_URL = "https://provider.invalid/v1"


def _api(monkeypatch, *, run_status=AutoDirectorRunStatus.FAILED, active_lease=False):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as db:
        project = Project(name="Synthetic resume preflight project", story_seed="Synthetic seed")
        db.add(project)
        db.flush()
        run = AutoDirectorRun(
            project_id=project.id,
            idempotency_key="synthetic-resume-preflight",
            status=run_status,
            current_stage=AutoDirectorStage.CHAPTER_EXECUTION,
            worker_claim_token="synthetic-claim" if active_lease else None,
            worker_lease_until=(datetime.now(timezone.utc) + timedelta(minutes=2)) if active_lease else None,
            settings={"synthetic": "private"},
            context={"prompt": "private synthetic prompt"},
        )
        db.add(run)
        db.commit()
        project_id, run_id = project.id, run.id
    monkeypatch.setattr(api_module, "SessionLocal", session_factory)
    return TestClient(app), session_factory, project_id, run_id


def _priced_workspace(tmp_path, project_id):
    workspace = tmp_path / "synthetic-tidal-echo"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}), encoding="utf-8",
    )
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps({
            "schema_version": 1,
            "project_id": project_id,
            "historical_calls": [],
            "attempts": [],
            "capability_calls": [],
        }),
        encoding="utf-8",
    )
    configure_additional_spend_limit(
        workspace,
        project_id=project_id,
        additional_limit_cny=20,
        model_id=MODEL_ID,
        base_url=BASE_URL,
        previously_reported_spend_cny=0,
        price_schedule={
            "source_url": "https://provider.invalid/prices",
            "as_of": datetime.now(timezone.utc).isoformat(),
            "version": 1,
            "model_id": MODEL_ID,
            "currency": "CNY",
            "billing_unit": 1_000_000,
            "peak_input_price_cny_per_million": 2,
            "peak_output_price_cny_per_million": 8,
            "peak_cache_read_price_cny_per_million": 0.04,
        },
    )
    return workspace


def test_resume_preflight_without_request_estimate_is_read_only_and_not_exact(
    tmp_path, monkeypatch,
):
    client, session_factory, project_id, run_id = _api(monkeypatch)
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)

    response = client.get(
        f"/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight",
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run_status"] == "FAILED"
    assert body["status_allows_resume_attempt"] is True
    assert body["worker_lease_active"] is False
    assert body["spend_preflight"]["exact_reservation_available"] is False
    assert body["spend_preflight"]["reason_code"] == "SPEND_CONTROL_UNAVAILABLE"
    assert body["side_effects"].startswith("NONE")
    assert "private synthetic prompt" not in response.text
    assert project_id not in response.text and run_id not in response.text
    with session_factory() as db:
        saved = db.get(AutoDirectorRun, run_id)
        assert saved.status == AutoDirectorRunStatus.FAILED
        assert saved.worker_claim_token is None


def test_resume_preflight_reports_one_request_preview_without_changing_run_or_ledger(
    tmp_path, monkeypatch,
):
    client, session_factory, project_id, run_id = _api(monkeypatch)
    workspace = _priced_workspace(tmp_path, project_id)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))

    response = client.get(
        f"/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight",
        params={
            "provider": "openai_compatible",
            "base_url": BASE_URL,
            "model": MODEL_ID,
            "provider_retry_limit": 0,
            "estimated_input_tokens": 100,
            "max_output_tokens": 5_000,
        },
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["spend_preflight"]["eligible"] is True
    assert body["spend_preflight"]["exact_reservation_available"] is True
    assert body["spend_preflight"]["reason_code"] == "READY_FOR_SINGLE_REQUEST"
    assert "single-request" in body["limitation"]
    assert ledger_path.read_bytes() == before
    with session_factory() as db:
        assert db.get(AutoDirectorRun, run_id).status == AutoDirectorRunStatus.FAILED


def test_resume_preflight_flags_active_lease_and_non_resumable_run(
    tmp_path, monkeypatch,
):
    client, session_factory, project_id, run_id = _api(
        monkeypatch,
        run_status=AutoDirectorRunStatus.RUNNING,
        active_lease=True,
    )
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)

    response = client.get(
        f"/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight",
    )

    assert response.status_code == 200
    body = response.json()
    assert body["run_status"] == "RUNNING"
    assert body["status_allows_resume_attempt"] is False
    assert body["worker_lease_active"] is True
    with session_factory() as db:
        saved = db.get(AutoDirectorRun, run_id)
        assert saved.status == AutoDirectorRunStatus.RUNNING
        assert saved.worker_claim_token == "synthetic-claim"

    completed_client, completed_factory, completed_project, completed_run = _api(
        monkeypatch,
        run_status=AutoDirectorRunStatus.COMPLETED,
    )
    completed_response = completed_client.get(
        f"/projects/{completed_project}/auto-director/runs/{completed_run}/resume-preflight",
    )
    assert completed_response.status_code == 200
    assert completed_response.json()["status_allows_resume_attempt"] is False
    with completed_factory() as db:
        assert db.get(AutoDirectorRun, completed_run).status == AutoDirectorRunStatus.COMPLETED


@pytest.mark.parametrize("pause_reason", ["AUTHOR_TAKEOVER", "USER_PAUSED"])
def test_resume_preflight_blocks_unreturned_takeover_without_previewing_spend(
    tmp_path, monkeypatch, pause_reason,
):
    client, session_factory, project_id, run_id = _api(monkeypatch, run_status=AutoDirectorRunStatus.PAUSED)
    workspace = tmp_path / "synthetic-takeover-preflight-workspace"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}), encoding="utf-8",
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    preview_calls = []

    def preview_spend(*args, **kwargs):
        preview_calls.append((args, kwargs))
        raise AssertionError("takeover-pending preflight must not inspect spend state")

    monkeypatch.setattr(auto_director_route, "preview_capability_reservation", preview_spend)
    with session_factory() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.pause_reason = pause_reason
        run.context = {"author_control_return_required": True, "prompt": "private synthetic prompt"}
        db.commit()

    response = client.get(
        f"/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight",
        params={
            "provider": "openai_compatible", "base_url": BASE_URL, "model": MODEL_ID,
            "provider_retry_limit": 0, "estimated_input_tokens": 100, "max_output_tokens": 5_000,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["run_status"] == "PAUSED"
    assert body["status_allows_resume_attempt"] is False
    assert body["resume_block_reason"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    assert body["spend_preflight"]["eligible"] is False
    assert body["spend_preflight"]["reason_code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    assert body["side_effects"].startswith("NONE")
    assert "private synthetic prompt" not in response.text
    assert preview_calls == []
    with session_factory() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.pause_reason == pause_reason
        assert run.context["author_control_return_required"] is True


def test_resume_preflight_uses_normal_preview_after_explicit_control_return(
    tmp_path, monkeypatch,
):
    client, session_factory, project_id, run_id = _api(monkeypatch, run_status=AutoDirectorRunStatus.PAUSED)
    workspace = tmp_path / "synthetic-returned-preflight-workspace"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}), encoding="utf-8",
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    preview_calls = []

    def preview_spend(*args, **kwargs):
        preview_calls.append((args, kwargs))
        return {"eligible": True, "exact_reservation_available": True, "reason_code": "READY_FOR_SINGLE_REQUEST"}

    monkeypatch.setattr(auto_director_route, "preview_capability_reservation", preview_spend)
    with session_factory() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.pause_reason = "AUTHOR_TAKEOVER"
        run.context = {
            "author_control_return_required": False,
            "author_control_returned_at": "2026-12-17T00:00:00Z",
            "author_control_return_confirmation": "RETURN_CONTROL_TO_AUTOMATION",
        }
        db.commit()

    response = client.get(
        f"/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight",
        params={
            "provider": "openai_compatible", "base_url": BASE_URL, "model": MODEL_ID,
            "provider_retry_limit": 0, "estimated_input_tokens": 100, "max_output_tokens": 5_000,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status_allows_resume_attempt"] is True
    assert body["resume_block_reason"] is None
    assert body["spend_preflight"]["eligible"] is True
    assert body["spend_preflight"]["reason_code"] == "READY_FOR_SINGLE_REQUEST"
    assert len(preview_calls) == 1
    assert preview_calls[0][1]["project_id"] == project_id
    with session_factory() as db:
        assert db.get(AutoDirectorRun, run_id).status == AutoDirectorRunStatus.PAUSED
