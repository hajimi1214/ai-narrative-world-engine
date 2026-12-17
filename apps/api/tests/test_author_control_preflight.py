import builtins
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.ai.factory as provider_factory
import app.api as api_module
import app.routes.author_guided_volume as author_route
import app.routes.auto_director as auto_route
from app.ai.openai_compatible import OpenAICompatibleProvider
from app.db import Base
from app.embeddings import CredentialVault
from app.main import app
from app.model_router import ProviderCredentialResolver
from app.models import AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, Project
from app.routes.common import require_project_automation_control_returned


CONTROL_REQUIRED = "AUTHOR_CONTROL_RETURN_REQUIRED"
CONFIRMATION = "RETURN_CONTROL_TO_AUTOMATION"
RETURNED_AT = "2026-12-17T00:00:00Z"
SOURCE_MODES = ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"]
TAKEOVER_MARKERS = ["pause_reason", "persistent_flag_with_legacy_pause"]
PRIVATE_MARKER = "SYNTHETIC_CONTEXT_MUST_NOT_BE_DISCLOSED"
PREVIEW = {"eligible": True, "reason_code": "READY_FOR_SINGLE_REQUEST"}


def _seed_run(session_factory, project_id, run_mode):
    with session_factory() as db:
        run = AutoDirectorRun(
            project_id=project_id,
            run_mode=run_mode,
            idempotency_key=f"synthetic-control-preflight-{uuid4().hex}",
            status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.PAUSED,
            pause_reason="USER_PAUSED",
            context={"synthetic_private_marker": PRIVATE_MARKER},
            settings={"synthetic_private_marker": PRIVATE_MARKER},
        )
        db.add(run)
        db.commit()
        return run.id


def _takeover(preflight_api, run_id, marker, *, returned=False, return_fields=None):
    with preflight_api.session_factory() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.pause_reason = "AUTHOR_TAKEOVER" if marker == "pause_reason" else "AUTHOR_PAUSED"
        context = {"synthetic_private_marker": PRIVATE_MARKER}
        if marker != "pause_reason":
            context["author_control_return_required"] = True
        if returned:
            context.update({
                "author_control_return_required": False,
                "author_control_returned_at": RETURNED_AT,
                "author_control_return_confirmation": CONFIRMATION,
            })
        context.update(return_fields or {})
        run.context = context
        db.commit()


@pytest.fixture(params=["resume", "world"])
def preflight_api(monkeypatch, tmp_path, request):
    monkeypatch.setenv("AI_PROVIDER", "disabled")
    monkeypatch.setenv("AI_EMBEDDING_PROVIDER", "disabled")
    monkeypatch.setenv("AI_API_KEY", "")
    monkeypatch.setenv("AI_EMBEDDING_API_KEY", "")
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", "")
    monkeypatch.setenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", "1")
    workspace = tmp_path / "synthetic-preflight-no-disk-data"
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    request_sessions = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with session_factory() as db:
        project = Project(name="Synthetic preflight project", story_seed=PRIVATE_MARKER)
        other_project = Project(name="Synthetic unrelated project", story_seed=PRIVATE_MARKER)
        db.add_all([project, other_project])
        db.commit()
        project_id, other_project_id = project.id, other_project.id
    run_mode = "FULL_AUTO" if request.param == "resume" else "AUTHOR_GUIDED_VOLUME"
    run_id = _seed_run(session_factory, project_id, run_mode)
    forbidden = {
        name: Mock(name=name, side_effect=AssertionError(f"Synthetic preflight must not access {name}"))
        for name in (
            "sensitive_file", "ledger", "credential", "provider", "world_context",
            "commit", "flush", "row_lock", "write_statement", "credential_query",
        )
    }
    summary = Mock(name="workspace_summary", side_effect=AssertionError("Summary access before control return"))
    preview = Mock(name="original_preflight", side_effect=AssertionError("Preview before control return"))
    gate = Mock(wraps=require_project_automation_control_returned)
    original_open = builtins.open
    original_io_open = io.open
    original_read_text = Path.read_text

    def reject_sensitive_file(path):
        if not isinstance(path, (str, bytes, Path)):
            return
        file_path = Path(path.decode() if isinstance(path, bytes) else path)
        name = file_path.name.lower()
        if name in {".env", "workspace-summary.json"} or (
            any(part in name for part in ("ledger", "credential"))
            and file_path.suffix.lower() not in {".py", ".pyc"}
        ):
            forbidden["sensitive_file"]()

    def guarded_open(path, *args, **kwargs):
        reject_sensitive_file(path)
        return original_open(path, *args, **kwargs)

    def guarded_io_open(path, *args, **kwargs):
        reject_sensitive_file(path)
        return original_io_open(path, *args, **kwargs)

    def read_text(path, *args, **kwargs):
        if path == workspace / "workspace-summary.json":
            return summary()
        return original_read_text(path, *args, **kwargs)

    def guard_statement(execution):
        statement = execution.statement
        if getattr(statement, "_for_update_arg", None) is not None:
            forbidden["row_lock"]()
        if not execution.is_select:
            forbidden["write_statement"]()
        if "project_provider_credentials" in str(statement).lower():
            forbidden["credential_query"]()

    event.listen(request_sessions, "do_orm_execute", guard_statement)
    event.listen(request_sessions, "before_commit", forbidden["commit"])
    event.listen(request_sessions, "before_flush", forbidden["flush"])
    monkeypatch.setattr(api_module, "SessionLocal", request_sessions)
    monkeypatch.setattr(builtins, "open", guarded_open)
    monkeypatch.setattr(io, "open", guarded_io_open)
    monkeypatch.setattr(Path, "read_text", read_text)
    monkeypatch.setattr(api_module, "get_model_provider", forbidden["provider"])
    monkeypatch.setattr(provider_factory, "get_model_provider", forbidden["provider"])
    monkeypatch.setattr(OpenAICompatibleProvider, "__init__", forbidden["provider"])
    monkeypatch.setattr(ProviderCredentialResolver, "generation_key", forbidden["credential"])
    monkeypatch.setattr(CredentialVault, "decrypt", forbidden["credential"])
    monkeypatch.setattr(author_route, "WorldResolutionContextBuilder", forbidden["world_context"])
    monkeypatch.setattr(author_route, "_world_resolution_preflight_ledger", forbidden["ledger"])
    monkeypatch.setattr(author_route, "read_additional_spend_summary", forbidden["ledger"])
    monkeypatch.setattr(author_route, "preview_capability_reservation", forbidden["ledger"])
    if request.param == "resume":
        route = auto_route
        suffix = "auto-director/runs/{run_id}/resume-preflight"
        monkeypatch.setattr(auto_route, "preview_capability_reservation", preview)
        monkeypatch.setattr(author_route, "_world_resolution_cost_preflight", forbidden["ledger"])
    else:
        route = author_route
        suffix = "author-guided-volume/runs/{run_id}/resolve-world-information/preflight"
        monkeypatch.setattr(author_route, "_world_resolution_cost_preflight", preview)
        monkeypatch.setattr(auto_route, "preview_capability_reservation", forbidden["ledger"])
    monkeypatch.setattr(route, "require_project_automation_control_returned", gate)
    client = TestClient(app)
    try:
        yield SimpleNamespace(
            client=client, session_factory=session_factory, project_id=project_id,
            other_project_id=other_project_id, run_id=run_id, run_mode=run_mode,
            entrypoint=request.param, suffix=suffix, workspace=workspace, summary=summary,
            preview=preview, gate=gate,
        )
        for sentinel in forbidden.values():
            sentinel.assert_not_called()
    finally:
        client.close()
        event.remove(request_sessions, "do_orm_execute", guard_statement)
        event.remove(request_sessions, "before_commit", forbidden["commit"])
        event.remove(request_sessions, "before_flush", forbidden["flush"])
        engine.dispose()


def _snapshot(preflight_api):
    with preflight_api.session_factory() as db:
        return {
            model.__tablename__: [
                {column.name: getattr(record, column.name) for column in model.__table__.columns}
                for record in db.scalars(select(model).order_by(model.id)).all()
            ]
            for model in (Project, AutoDirectorRun)
        }


def _get_preflight(preflight_api, *, project_id=None, run_id=None):
    before = _snapshot(preflight_api)
    selected_project = preflight_api.project_id if project_id is None else project_id
    selected_run = preflight_api.run_id if run_id is None else run_id
    suffix = preflight_api.suffix.format(run_id=selected_run)
    response = preflight_api.client.get(f"/projects/{selected_project}/{suffix}")
    assert _snapshot(preflight_api) == before, "GET preflight changed persisted synthetic state"
    assert PRIVATE_MARKER not in response.text, "GET preflight exposed synthetic private context"
    assert selected_project not in response.text and selected_run not in response.text
    return response


def _assert_control_required(preflight_api, response):
    assert response.status_code == 200, response.text
    body = response.json()
    if preflight_api.entrypoint == "resume":
        assert body["status_allows_resume_attempt"] is False
        assert body["resume_block_reason"] == CONTROL_REQUIRED
        assert body["side_effects"].startswith("NONE")
        body = body["spend_preflight"]
    else:
        assert body["version"] == author_route.WORLD_RESOLUTION_COST_PREFLIGHT_VERSION
        assert body["estimated_input_tokens"] is None
        assert body["provider"] is None and body["model"] is None
    assert (body["eligible"], body["reason_code"]) == (False, CONTROL_REQUIRED)
    preflight_api.summary.assert_not_called()
    preflight_api.preview.assert_not_called()
    preflight_api.gate.assert_called_once_with(ANY, preflight_api.project_id, for_update=False)


def _allow_preview(preflight_api):
    preflight_api.summary.side_effect = None
    preflight_api.summary.return_value = json.dumps({"project_id": preflight_api.project_id})
    preflight_api.preview.side_effect = None
    preflight_api.preview.return_value = dict(PREVIEW)


def _assert_original_preflight(preflight_api, response):
    assert response.status_code == 200, response.text
    if preflight_api.entrypoint == "resume":
        body = response.json()
        assert body["status_allows_resume_attempt"] is True
        assert body["resume_block_reason"] is None
        assert body["spend_preflight"] == PREVIEW
        preflight_api.summary.assert_called_once_with()
        preflight_api.preview.assert_called_once_with(
            preflight_api.workspace, project_id=preflight_api.project_id,
            provider=None, base_url=None, model=None, provider_retry_limit=None,
            estimated_input_tokens=None, max_output_tokens=None,
        )
    else:
        assert response.json() == PREVIEW
        preflight_api.summary.assert_not_called()
        preflight_api.preview.assert_called_once()
        assert preflight_api.preview.call_args.args[1] == preflight_api.project_id
        assert preflight_api.preview.call_args.args[2].id == preflight_api.run_id
    preflight_api.gate.assert_called_once_with(ANY, preflight_api.project_id, for_update=False)


@pytest.mark.parametrize("marker", TAKEOVER_MARKERS)
def test_preflight_returns_ineligible_for_unreturned_target_takeover(preflight_api, marker):
    _takeover(preflight_api, preflight_api.run_id, marker)

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


@pytest.mark.parametrize("source_mode", SOURCE_MODES)
@pytest.mark.parametrize("marker", TAKEOVER_MARKERS)
def test_preflight_checks_other_same_project_runs_in_both_modes(preflight_api, source_mode, marker):
    source_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, source_mode)
    _takeover(preflight_api, source_id, marker)
    _allow_preview(preflight_api)

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


@pytest.mark.parametrize("source_mode", SOURCE_MODES)
@pytest.mark.parametrize("marker", TAKEOVER_MARKERS)
def test_preflight_does_not_block_for_another_project_takeover(preflight_api, source_mode, marker):
    source_id = _seed_run(preflight_api.session_factory, preflight_api.other_project_id, source_mode)
    _takeover(preflight_api, source_id, marker)
    _allow_preview(preflight_api)

    response = _get_preflight(preflight_api)

    _assert_original_preflight(preflight_api, response)


@pytest.mark.parametrize("source_mode", SOURCE_MODES)
@pytest.mark.parametrize("marker", TAKEOVER_MARKERS)
def test_preflight_reaches_original_preview_after_same_project_control_return(
    preflight_api, source_mode, marker,
):
    source_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, source_mode)
    _takeover(preflight_api, source_id, marker, returned=True)
    _allow_preview(preflight_api)

    response = _get_preflight(preflight_api)

    _assert_original_preflight(preflight_api, response)


@pytest.mark.parametrize("marker", TAKEOVER_MARKERS)
def test_preflight_reaches_original_preview_after_target_control_return(preflight_api, marker):
    _takeover(preflight_api, preflight_api.run_id, marker, returned=True)
    _allow_preview(preflight_api)

    response = _get_preflight(preflight_api)

    _assert_original_preflight(preflight_api, response)


@pytest.mark.parametrize("returned_at", [None, "", "  ", 0, True])
def test_preflight_rejects_empty_or_non_string_return_timestamp(preflight_api, returned_at):
    _takeover(preflight_api, preflight_api.run_id, "pause_reason", return_fields={
        "author_control_return_required": False,
        "author_control_returned_at": returned_at,
        "author_control_return_confirmation": CONFIRMATION,
    })

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


@pytest.mark.parametrize("confirmation", [None, "", "NOT_CONFIRMED"])
def test_preflight_rejects_missing_or_wrong_return_confirmation(preflight_api, confirmation):
    _takeover(preflight_api, preflight_api.run_id, "pause_reason", return_fields={
        "author_control_return_required": False,
        "author_control_returned_at": RETURNED_AT,
        "author_control_return_confirmation": confirmation,
    })

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


def test_project_control_gate_rejects_takeover_after_identity_map_load(preflight_api):
    with preflight_api.session_factory() as stale_session:
        cached_run = stale_session.get(AutoDirectorRun, preflight_api.run_id)
        assert cached_run.pause_reason == "USER_PAUSED"
        stale_session.commit()

        _takeover(preflight_api, preflight_api.run_id, "pause_reason")
        assert cached_run.pause_reason == "USER_PAUSED"

        with pytest.raises(HTTPException) as exc_info:
            require_project_automation_control_returned(
                stale_session, preflight_api.project_id, for_update=False,
            )

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["code"] == CONTROL_REQUIRED


@pytest.mark.parametrize("source_mode", SOURCE_MODES)
def test_preflight_persistent_required_flag_overrides_old_return_evidence(preflight_api, source_mode):
    source_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, source_mode)
    _takeover(preflight_api, source_id, "persistent_flag_with_legacy_pause", return_fields={
        "author_control_returned_at": RETURNED_AT,
        "author_control_return_confirmation": CONFIRMATION,
    })

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


@pytest.mark.parametrize("returned_source_mode", SOURCE_MODES)
def test_preflight_requires_all_same_project_takeovers_to_be_returned(preflight_api, returned_source_mode):
    other_mode = next(mode for mode in SOURCE_MODES if mode != returned_source_mode)
    returned_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, returned_source_mode)
    _takeover(preflight_api, returned_id, "pause_reason", returned=True)
    pending_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, other_mode)
    _takeover(preflight_api, pending_id, "persistent_flag_with_legacy_pause")
    _allow_preview(preflight_api)

    response = _get_preflight(preflight_api)

    _assert_control_required(preflight_api, response)


@pytest.mark.parametrize("invalid_target", ["missing_project", "missing_run", "foreign_run"])
def test_preflight_invalid_project_or_run_stays_404_without_disclosure(preflight_api, invalid_target):
    _takeover(preflight_api, preflight_api.run_id, "pause_reason")
    project_id, run_id = preflight_api.project_id, preflight_api.run_id
    if invalid_target == "missing_project":
        project_id = str(uuid4())
        expected_detail = "Project not found"
    else:
        if invalid_target == "missing_run":
            run_id = str(uuid4())
        else:
            run_id = _seed_run(preflight_api.session_factory, preflight_api.other_project_id, preflight_api.run_mode)
        expected_detail = "Auto director run not found" if preflight_api.entrypoint == "resume" else "Author-guided run not found"

    response = _get_preflight(preflight_api, project_id=project_id, run_id=run_id)

    assert (response.status_code, response.json()) == (404, {"detail": expected_detail})
    preflight_api.gate.assert_not_called()
    preflight_api.preview.assert_not_called()
    preflight_api.summary.assert_not_called()


@pytest.mark.parametrize("preflight_api", ["world"], indirect=True)
def test_world_preflight_rejects_full_auto_target_without_disclosure(preflight_api):
    run_id = _seed_run(preflight_api.session_factory, preflight_api.project_id, "FULL_AUTO")
    _takeover(preflight_api, run_id, "pause_reason")

    response = _get_preflight(preflight_api, run_id=run_id)

    assert (response.status_code, response.json()) == (404, {"detail": "Author-guided run not found"})
    preflight_api.gate.assert_not_called()
    preflight_api.preview.assert_not_called()
    preflight_api.summary.assert_not_called()
