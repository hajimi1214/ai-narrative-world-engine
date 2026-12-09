"""Contract tests for the read-only Tidal Echo Recorder spend summary.

Every workspace and database in this module is a synthetic temporary fixture.
No provider, author workspace, or real ledger is opened.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path

import pytest

from app.tidal_echo_connection import read_additional_spend_summary


PROJECT_ID = "synthetic-tidal-project"
LOCK_NAME = ".provider-call-ledger.lock"
LEDGER_NAME = "provider-call-ledger.json"


def _control(*, status: str = "ACTIVE", limit: int = 5_000_000, estimated: int = 2_000_000, reserved: int = 300_000) -> dict:
    return {
        "status": status,
        "additional_limit_micros": limit,
        "estimated_spend_micros": estimated,
        "reserved_spend_micros": reserved,
        "previous_spend_reconciled": False,
        "provider_account_limit_changed": False,
        "authorization_id": "PRIVATE_AUTHORIZATION_ID",
        "authorization_reference": "PRIVATE_AUTHORIZATION_REFERENCE",
        "base_url": "https://private-provider.invalid/v1",
        "model_id": "PRIVATE_MODEL",
        "cost_basis": "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE",
        "price_schedule": {
            "as_of": datetime.now(timezone.utc).isoformat(),
            "model_id": "PRIVATE_MODEL",
            "source_url": "https://private-provider.invalid/prices",
            "currency": "CNY",
            "billing_unit": 1_000_000,
            "peak_input_price_cny_per_million": 2,
            "peak_output_price_cny_per_million": 8,
        },
    }


def _call(*, status: str, unknown_calls: int, marker: str) -> dict:
    return {
        "call_id": f"PRIVATE_CALL_ID_{marker}",
        "status": status,
        "request_id": f"PRIVATE_REQUEST_ID_{marker}",
        "model": "PRIVATE_MODEL",
        "base_url": "https://private-provider.invalid/v1",
        "prompt": f"PRIVATE_PROMPT_{marker}",
        "content": f"PRIVATE_PROSE_{marker}",
        "provider_cost_status": "UNKNOWN",
        "actual_billed_cost_micros": None,
        "usage": {"usage_status": "UNKNOWN", "unknown_usage_calls": unknown_calls},
    }


def _workspace(tmp_path: Path, *, project_id: str = PROJECT_ID, control: dict | None = None) -> tuple[Path, Path, Path]:
    workspace = tmp_path / "synthetic-workspace"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}), encoding="utf-8",
    )
    lock_path = workspace / LOCK_NAME
    lock_path.write_bytes(b"SYNTHETIC-LOCK-CONTENT")
    ledger_path = workspace / LEDGER_NAME
    ledger = {
        "schema_version": 1,
        "project_id": project_id,
        "attempts": [_call(status="FAILED", unknown_calls=1, marker="attempt")],
        "capability_calls": [_call(status="IN_FLIGHT", unknown_calls=2, marker="capability")],
        "additional_spend_control": control if control is not None else _control(),
        "raw_ledger_private_field": "PRIVATE_RAW_LEDGER_FIELD",
    }
    ledger_path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")
    return workspace, ledger_path, lock_path


def _replace_calls(workspace: Path, *, attempts: list[dict], capability_calls: list[dict]) -> tuple[bytes, bytes]:
    ledger_path = workspace / LEDGER_NAME
    lock_path = workspace / LOCK_NAME
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    ledger["attempts"] = attempts
    ledger["capability_calls"] = capability_calls
    ledger_path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")
    return ledger_path.read_bytes(), lock_path.read_bytes()


def _assert_no_sensitive_values(payload: object) -> None:
    encoded = json.dumps(payload, ensure_ascii=False)
    for secret in (
        "PRIVATE_AUTHORIZATION_ID",
        "PRIVATE_AUTHORIZATION_REFERENCE",
        "PRIVATE_MODEL",
        "private-provider.invalid",
        "PRIVATE_CALL_ID",
        "PRIVATE_REQUEST_ID",
        "PRIVATE_PROMPT",
        "PRIVATE_PROSE",
        "PRIVATE_RAW_LEDGER_FIELD",
    ):
        assert secret not in encoded
    assert '"attempts"' not in encoded
    assert '"capability_calls"' not in encoded


def test_active_summary_calculates_limit_estimate_reserve_and_remaining_without_writing(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_before = ledger_path.read_bytes()
    lock_before = lock_path.read_bytes()

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is True
    assert summary["control_status"] == "ACTIVE"
    assert summary["currency"] == "CNY"
    assert summary["limit_cny"] == 5.0
    assert summary["estimated_spend_cny"] == 2.0
    assert summary["reserved_spend_cny"] == 0.3
    assert summary["remaining_cny"] == 2.7
    assert summary["unknown_usage_reservation_held"] is False
    assert summary["unknown_usage_calls"] == 3
    assert summary["in_flight_call_count"] == 1
    assert summary["provider_billed_cost_status"] == "UNKNOWN"
    assert summary["previous_spend_reconciled"] is False
    assert summary["provider_account_limit_changed"] is False
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before
    _assert_no_sensitive_values(summary)


def test_unknown_usage_keeps_reserved_amount_inside_remaining_budget(tmp_path: Path):
    unknown_control = _control(status="USAGE_UNKNOWN", limit=5_000_000, estimated=2_000_000, reserved=1_250_000)
    unknown_control["usage_unknown_continuation_authorization"] = {
        "scope": "PRIVATE_AUTHORIZATION_SCOPE",
        "authorization_reference": "PRIVATE_UNKNOWN_AUTHORIZATION_REFERENCE",
    }
    workspace, ledger_path, lock_path = _workspace(tmp_path, control=unknown_control)
    ledger_before = ledger_path.read_bytes()
    lock_before = lock_path.read_bytes()

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["control_status"] == "USAGE_UNKNOWN"
    assert summary["estimated_spend_cny"] == 2.0
    assert summary["reserved_spend_cny"] == 1.25
    assert summary["remaining_cny"] == 1.75
    assert summary["unknown_usage_reservation_held"] is True
    assert summary["unknown_usage_calls"] == 3
    assert summary["provider_billed_cost_status"] == "UNKNOWN"
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before
    _assert_no_sensitive_values(summary)


def test_token_usage_summary_aggregates_confirmed_reported_counters_without_writing(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_before, lock_before = _replace_calls(
        workspace,
        attempts=[
            {
                "status": "SUCCEEDED",
                "provider_calls": 1,
                "usage": {
                    "usage_status": "CONFIRMED",
                    "unknown_usage_calls": 0,
                    "prompt_tokens": 11,
                    "completion_tokens": 4,
                    "total_tokens": 15,
                    "request_id": "PRIVATE_TOKEN_USAGE_REQUEST_ID",
                    "prompt": "PRIVATE_TOKEN_USAGE_PROMPT",
                },
                "call_id": "PRIVATE_TOKEN_USAGE_CALL_ID",
            },
            {
                "status": "FAILED",
                "provider_calls": 1,
                "usage": {
                    "usage_status": "CONFIRMED",
                    "unknown_usage_calls": 0,
                    "prompt_tokens": 9,
                    "completion_tokens": 2,
                    "total_tokens": 11,
                    "response_text": "PRIVATE_TOKEN_USAGE_RESPONSE",
                },
            },
        ],
        capability_calls=[
            {
                "status": "SUCCEEDED",
                "provider_calls": 1,
                "usage": {
                    "usage_status": "CONFIRMED",
                    "unknown_usage_calls": 0,
                    "prompt_tokens": 3,
                    "completion_tokens": 0,
                    "total_tokens": 3,
                },
            },
        ],
    )

    summary = read_additional_spend_summary(workspace, PROJECT_ID)
    token_usage = summary["token_usage_summary"]

    assert token_usage == {
        "prompt_tokens": 23,
        "completion_tokens": 6,
        "total_tokens": 29,
        "usage_records": 3,
        "unknown_usage_calls": 0,
        "completeness": "CONFIRMED",
        "scope": "recorder_reported_known_recorded_subtotal_only",
        "semantics": "仅累计 Recorder 已记录的提供商回报 token 字段；完整性为 UNKNOWN 时，数值是部分记录小计，不代表完整总量。",
    }
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before
    _assert_no_sensitive_values(summary)
    encoded = json.dumps(summary, ensure_ascii=False)
    for secret in (
        "PRIVATE_TOKEN_USAGE_REQUEST_ID",
        "PRIVATE_TOKEN_USAGE_PROMPT",
        "PRIVATE_TOKEN_USAGE_RESPONSE",
        "PRIVATE_TOKEN_USAGE_CALL_ID",
    ):
        assert secret not in encoded


def test_unknown_usage_returns_only_the_partial_recorded_token_subtotal(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_before, lock_before = _replace_calls(
        workspace,
        attempts=[
            {
                "status": "SUCCEEDED",
                "usage": {
                    "usage_status": "CONFIRMED",
                    "unknown_usage_calls": 0,
                    "prompt_tokens": 20,
                    "completion_tokens": 5,
                    "total_tokens": 25,
                },
            },
            {
                "status": "FAILED",
                "usage": {
                    "usage_status": "UNKNOWN",
                    "unknown_usage_calls": 1,
                    "prompt_tokens": 7,
                },
                "request_id": "PRIVATE_UNKNOWN_TOKEN_REQUEST_ID",
            },
        ],
        capability_calls=[],
    )

    summary = read_additional_spend_summary(workspace, PROJECT_ID)
    token_usage = summary["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 27
    assert token_usage["completion_tokens"] == 5
    assert token_usage["total_tokens"] == 25
    assert token_usage["usage_records"] == 2
    assert token_usage["unknown_usage_calls"] == 1
    assert token_usage["completeness"] == "UNKNOWN"
    assert token_usage["scope"] == "recorder_reported_known_recorded_subtotal_only"
    assert "部分记录小计，不代表完整总量" in token_usage["semantics"]
    assert "PRIVATE_UNKNOWN_TOKEN_REQUEST_ID" not in json.dumps(summary)
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before


def test_in_flight_call_makes_token_usage_completeness_unknown(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_before, lock_before = _replace_calls(
        workspace,
        attempts=[
            {
                "status": "SUCCEEDED",
                "usage": {
                    "usage_status": "CONFIRMED",
                    "unknown_usage_calls": 0,
                    "prompt_tokens": 8,
                    "completion_tokens": 3,
                    "total_tokens": 11,
                },
            },
        ],
        capability_calls=[
            {"status": "IN_FLIGHT", "usage": None, "call_id": "PRIVATE_IN_FLIGHT_CALL_ID"},
        ],
    )

    summary = read_additional_spend_summary(workspace, PROJECT_ID)
    token_usage = summary["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 8
    assert token_usage["completion_tokens"] == 3
    assert token_usage["total_tokens"] == 11
    assert token_usage["usage_records"] == 1
    assert token_usage["unknown_usage_calls"] == 0
    assert token_usage["completeness"] == "UNKNOWN"
    assert summary["in_flight_call_count"] == 1
    assert "PRIVATE_IN_FLIGHT_CALL_ID" not in json.dumps(summary)
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before


def test_token_usage_summary_without_records_is_not_recorded(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_before, lock_before = _replace_calls(workspace, attempts=[], capability_calls=[])

    summary = read_additional_spend_summary(workspace, PROJECT_ID)
    token_usage = summary["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 0
    assert token_usage["completion_tokens"] == 0
    assert token_usage["total_tokens"] == 0
    assert token_usage["usage_records"] == 0
    assert token_usage["unknown_usage_calls"] == 0
    assert token_usage["completeness"] == "NOT_RECORDED"
    assert ledger_path.read_bytes() == ledger_before
    assert lock_path.read_bytes() == lock_before


@pytest.mark.parametrize(
    ("call", "expected_completeness"),
    [
        ({"status": "SUCCEEDED", "provider_calls": 1, "usage": None}, "UNKNOWN"),
        ({"status": "FAILED", "provider_calls": 1, "usage": {}}, "UNKNOWN"),
        ({
            "status": "FAILED",
            "provider_calls": 1,
            "usage": {"usage_status": "UNKNOWN", "prompt_tokens": 4},
        }, "UNKNOWN"),
        ({
            "status": "SUCCEEDED",
            "provider_calls": 1,
            "usage": {"usage_status": "CONFIRMED", "unknown_usage_calls": 0},
        }, "UNKNOWN"),
    ],
)
def test_missing_or_ambiguous_terminal_usage_never_claims_confirmed(
    tmp_path: Path, call: dict, expected_completeness: str,
):
    workspace, _, _ = _workspace(tmp_path)
    _replace_calls(workspace, attempts=[call], capability_calls=[])

    token_usage = read_additional_spend_summary(workspace, PROJECT_ID)["token_usage_summary"]

    assert token_usage["completeness"] == expected_completeness


def test_explicit_not_sent_zero_call_does_not_create_unknown_usage(tmp_path: Path):
    workspace, _, _ = _workspace(tmp_path)
    _replace_calls(
        workspace,
        attempts=[{
            "status": "FAILED",
            "provider_calls": 0,
            "usage": {"usage_status": "NOT_SENT"},
        }],
        capability_calls=[],
    )

    token_usage = read_additional_spend_summary(workspace, PROJECT_ID)["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 0
    assert token_usage["completion_tokens"] == 0
    assert token_usage["total_tokens"] == 0
    assert token_usage["usage_records"] == 0
    assert token_usage["unknown_usage_calls"] == 0
    assert token_usage["completeness"] == "NOT_RECORDED"


@pytest.mark.parametrize(
    ("call", "expected_total"),
    [
        ({
            "status": "SUCCEEDED",
            "provider_calls": 1,
            "usage": {
                "usage_status": "CONFIRMED",
                "unknown_usage_calls": 0,
                "prompt_tokens": 5,
                "completion_tokens": -1,
                "total_tokens": "5",
            },
        }, 0),
        ({
            "provider_calls": 1,
            "usage": {
                "usage_status": "CONFIRMED",
                "unknown_usage_calls": 0,
                "prompt_tokens": 5,
                "completion_tokens": 0,
                "total_tokens": 5,
            },
        }, 5),
    ],
)
def test_invalid_token_fields_or_missing_call_status_make_completeness_unknown(
    tmp_path: Path, call: dict, expected_total: int,
):
    workspace, _, _ = _workspace(tmp_path)
    _replace_calls(workspace, attempts=[call], capability_calls=[])

    token_usage = read_additional_spend_summary(workspace, PROJECT_ID)["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 5
    assert token_usage["completion_tokens"] == 0
    assert token_usage["total_tokens"] == expected_total
    assert token_usage["completeness"] == "UNKNOWN"


def test_malformed_recorder_rows_are_not_filtered_out_of_completeness(tmp_path: Path):
    workspace, ledger_path, _ = _workspace(tmp_path)
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    ledger["attempts"] = [{
        "status": "SUCCEEDED",
        "provider_calls": 1,
        "usage": {
            "usage_status": "CONFIRMED",
            "unknown_usage_calls": 0,
            "prompt_tokens": 5,
            "completion_tokens": 2,
            "total_tokens": 7,
        },
    }, None]
    ledger["capability_calls"] = []
    ledger_path.write_text(json.dumps(ledger), encoding="utf-8")

    token_usage = read_additional_spend_summary(workspace, PROJECT_ID)["token_usage_summary"]

    assert token_usage["prompt_tokens"] == 5
    assert token_usage["completeness"] == "UNKNOWN"


def test_not_sent_with_non_integer_provider_count_is_unknown(tmp_path: Path):
    workspace, _, _ = _workspace(tmp_path)
    _replace_calls(
        workspace,
        attempts=[{
            "status": "FAILED",
            "provider_calls": False,
            "usage": {"usage_status": "NOT_SENT"},
        }],
        capability_calls=[],
    )

    token_usage = read_additional_spend_summary(workspace, PROJECT_ID)["token_usage_summary"]

    assert token_usage["completeness"] == "UNKNOWN"


def test_missing_spend_control_reports_unconfigured_without_claiming_costs(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path, control=None)
    ledger_data = json.loads(ledger_path.read_text(encoding="utf-8"))
    ledger_data.pop("additional_spend_control")
    ledger_path.write_text(json.dumps(ledger_data), encoding="utf-8")
    before = (ledger_path.read_bytes(), lock_path.read_bytes())

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is False
    assert summary["control_status"] == "UNCONFIGURED"
    assert summary["limit_cny"] is None
    assert summary["estimated_spend_cny"] is None
    assert summary["reserved_spend_cny"] is None
    assert summary["remaining_cny"] is None
    assert summary["provider_billed_cost_status"] == "UNKNOWN"
    assert (ledger_path.read_bytes(), lock_path.read_bytes()) == before


def test_workspace_project_mismatch_is_rejected(tmp_path: Path):
    workspace, _, _ = _workspace(tmp_path, project_id="different-synthetic-project")

    with pytest.raises(ValueError, match="TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH"):
        read_additional_spend_summary(workspace, PROJECT_ID)


def test_ledger_project_mismatch_is_rejected_even_when_workspace_summary_matches(tmp_path: Path):
    workspace, ledger_path, _ = _workspace(tmp_path)
    ledger_data = json.loads(ledger_path.read_text(encoding="utf-8"))
    ledger_data["project_id"] = "different-synthetic-ledger-project"
    ledger_path.write_text(json.dumps(ledger_data), encoding="utf-8")

    with pytest.raises(ValueError, match="TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH"):
        read_additional_spend_summary(workspace, PROJECT_ID)


def test_unknown_control_status_fails_closed(tmp_path: Path):
    workspace, _, _ = _workspace(tmp_path, control=_control(status="PRIVATE_UNKNOWN_STATUS"))

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is False
    assert summary["control_status"] in {"UNAVAILABLE", "UNSUPPORTED"}
    assert summary["limit_cny"] is None
    assert summary["estimated_spend_cny"] is None
    assert summary["reserved_spend_cny"] is None
    assert summary["remaining_cny"] is None
    assert "PRIVATE_UNKNOWN_STATUS" not in json.dumps(summary)


def test_cost_basis_is_restricted_to_a_finite_known_value_set(tmp_path: Path):
    allowed = "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE"
    workspace, ledger_path, _ = _workspace(tmp_path)

    known = read_additional_spend_summary(workspace, PROJECT_ID)
    assert known["cost_basis"] == allowed

    ledger_data = json.loads(ledger_path.read_text(encoding="utf-8"))
    ledger_data["additional_spend_control"]["cost_basis"] = "PRIVATE_UNRECOGNIZED_COST_BASIS"
    ledger_path.write_text(json.dumps(ledger_data), encoding="utf-8")
    unknown = read_additional_spend_summary(workspace, PROJECT_ID)

    assert unknown["cost_basis"] is None
    assert "PRIVATE_UNRECOGNIZED_COST_BASIS" not in json.dumps(unknown)


@pytest.mark.parametrize("missing_name", [LOCK_NAME, LEDGER_NAME])
def test_missing_lock_or_ledger_fails_closed_without_creating_files(tmp_path: Path, missing_name: str):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    missing_path = workspace / missing_name
    missing_path.unlink()
    before_paths = {path.name for path in workspace.iterdir()}

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is False
    assert summary["reason_code"]
    assert missing_path.exists() is False
    assert {path.name for path in workspace.iterdir()} == before_paths
    if ledger_path.exists():
        assert ledger_path.read_bytes()
    if lock_path.exists():
        assert lock_path.read_bytes() == b"SYNTHETIC-LOCK-CONTENT"


def test_corrupt_ledger_fails_closed_without_echoing_parse_error_or_rewriting_files(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    ledger_path.write_bytes(b"{not-json: PRIVATE_RAW_LEDGER_FIELD")
    before = (ledger_path.read_bytes(), lock_path.read_bytes())

    summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is False
    assert summary["reason_code"]
    assert "PRIVATE_RAW_LEDGER_FIELD" not in json.dumps(summary)
    assert (ledger_path.read_bytes(), lock_path.read_bytes()) == before


@contextmanager
def _exclusive_lock_for_test(path: Path):
    """Hold the existing synthetic lock using the OS primitive used by Recorder."""
    descriptor = os.open(path, os.O_RDWR)
    if os.name == "nt":
        import msvcrt

        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        unlock = lambda: (os.lseek(descriptor, 0, os.SEEK_SET), msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1))
    else:
        import fcntl

        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        unlock = lambda: fcntl.flock(descriptor, fcntl.LOCK_UN)
    try:
        yield
    finally:
        unlock()
        os.close(descriptor)


def test_locked_ledger_fails_closed_without_modifying_lock_or_ledger(tmp_path: Path):
    workspace, ledger_path, lock_path = _workspace(tmp_path)
    before = (ledger_path.read_bytes(), lock_path.read_bytes())

    with _exclusive_lock_for_test(lock_path):
        summary = read_additional_spend_summary(workspace, PROJECT_ID)

    assert summary["available"] is False
    assert summary["reason_code"]
    assert (ledger_path.read_bytes(), lock_path.read_bytes()) == before


def test_api_without_workspace_configuration_returns_stable_unavailable_and_requires_project(monkeypatch, tmp_path: Path):
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    import app.api as api_module
    import app.main as main_module
    from app.db import Base
    from app.main import app
    from app.models import Project

    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)
    monkeypatch.setattr(main_module.auto_director_worker, "start", lambda: None)
    monkeypatch.setattr(main_module.auto_director_worker, "stop", lambda: None)
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine, expire_on_commit=False)
    with sessions() as db:
        project = Project(name="Synthetic spend summary API fixture", story_seed="Synthetic only")
        db.add(project)
        db.commit()
        project_id = project.id
    monkeypatch.setattr(api_module, "SessionLocal", sessions)

    try:
        with TestClient(app) as client:
            response = client.get(f"/projects/{project_id}/model-config/spend-summary")
            missing_project = client.get("/projects/nonexistent-synthetic-project/model-config/spend-summary")
    finally:
        engine.dispose()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["available"] is False
    assert payload["reason_code"]
    assert payload["provider_billed_cost_status"] == "UNKNOWN"
    assert missing_project.status_code == 404
