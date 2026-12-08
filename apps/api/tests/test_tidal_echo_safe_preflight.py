import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from app.tidal_echo_connection import (
    configure_additional_spend_limit,
    preview_capability_reservation,
)


MODEL_ID = "synthetic-model"
BASE_URL = "https://provider.invalid/v1"
PROJECT_ID = "synthetic-project"


def _workspace(tmp_path: Path, *, limit_cny: float = 20.0) -> Path:
    workspace = tmp_path / "synthetic-tidal-echo"
    workspace.mkdir()
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps({
            "schema_version": 1,
            "project_id": PROJECT_ID,
            "historical_calls": [],
            "attempts": [],
            "capability_calls": [],
        }),
        encoding="utf-8",
    )
    configure_additional_spend_limit(
        workspace,
        project_id=PROJECT_ID,
        additional_limit_cny=limit_cny,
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


def _request(workspace: Path, **overrides):
    values = {
        "workspace": workspace,
        "project_id": PROJECT_ID,
        "provider": "openai_compatible",
        "base_url": BASE_URL,
        "model": MODEL_ID,
        "provider_retry_limit": 0,
        "estimated_input_tokens": 100,
        "max_output_tokens": 5_000,
    }
    values.update(overrides)
    return preview_capability_reservation(**values)


def test_safe_preflight_is_read_only_and_redacted_with_unknown_reservation_held(tmp_path: Path):
    workspace = _workspace(tmp_path)
    path = workspace / "provider-call-ledger.json"
    ledger = json.loads(path.read_text(encoding="utf-8"))
    control = ledger["additional_spend_control"]
    control.update({
        "status": "USAGE_UNKNOWN",
        "reserved_spend_micros": 571_594,
        "usage_unknown_continuation_authorization": {
            "additional_limit_micros": control["additional_limit_micros"],
            "authorization_reference": "private synthetic authorization reference",
        },
        "authorization_id": "private-synthetic-authorization-id",
        "model_id": MODEL_ID,
        "base_url": BASE_URL,
    })
    ledger["attempts"] = [{"status": "FAILED", "prompt": "private synthetic prompt"}]
    path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")
    before = path.read_bytes()

    result = _request(workspace)

    assert result["eligible"] is True
    assert result["exact_reservation_available"] is True
    assert result["reason_code"] == "READY_FOR_SINGLE_REQUEST"
    assert result["unknown_usage_reservation_held"] is True
    assert result["reserved_cny"] == pytest.approx(0.571594)
    assert result["request_reserve_cny"] is not None
    assert path.read_bytes() == before
    serialized = json.dumps(result)
    for secret in (
        "private synthetic authorization reference",
        "private-synthetic-authorization-id",
        "private synthetic prompt",
        MODEL_ID,
        BASE_URL,
        PROJECT_ID,
    ):
        assert secret not in serialized
    assert not ({"authorization_id", "provider-call-ledger.json", "prompt", "model", "base_url"} & set(result))


def test_safe_preflight_requires_single_request_estimate(tmp_path: Path):
    result = preview_capability_reservation(_workspace(tmp_path), project_id=PROJECT_ID)

    assert result["eligible"] is False
    assert result["exact_reservation_available"] is False
    assert result["reason_code"] == "SINGLE_REQUEST_PARAMETERS_REQUIRED"


def test_safe_preflight_rejects_stale_price_schedule(tmp_path: Path):
    workspace = _workspace(tmp_path)
    path = workspace / "provider-call-ledger.json"
    ledger = json.loads(path.read_text(encoding="utf-8"))
    ledger["additional_spend_control"]["price_schedule"]["as_of"] = (
        datetime.now(timezone.utc) - timedelta(days=8)
    ).isoformat()
    path.write_text(json.dumps(ledger), encoding="utf-8")

    result = _request(workspace)

    assert result["eligible"] is False
    assert result["price_schedule_fresh"] is False
    assert result["reason_code"] == "PRICE_SCHEDULE_STALE"


@pytest.mark.parametrize(
    ("overrides", "expected_reason"),
    [
        ({"model": "other-model"}, "MODEL_ROUTE_MISMATCH"),
        ({"base_url": "https://other.invalid/v1"}, "MODEL_ROUTE_MISMATCH"),
        ({"max_output_tokens": 32_769}, "OUTPUT_CAP_EXCEEDED"),
    ],
)
def test_safe_preflight_rejects_model_route_or_output_mismatch(
    tmp_path: Path, overrides: dict, expected_reason: str,
):
    result = _request(_workspace(tmp_path), **overrides)

    assert result["eligible"] is False
    assert result["reason_code"] == expected_reason


def test_safe_preflight_rejects_request_over_remaining_budget(tmp_path: Path):
    workspace = _workspace(tmp_path, limit_cny=0.01)
    path = workspace / "provider-call-ledger.json"
    ledger = json.loads(path.read_text(encoding="utf-8"))
    ledger["additional_spend_control"]["estimated_spend_micros"] = 9_999
    path.write_text(json.dumps(ledger), encoding="utf-8")

    result = _request(workspace)

    assert result["eligible"] is False
    assert result["reason_code"] == "ADDITIONAL_LIMIT_REACHED"


@pytest.mark.parametrize("collection", ["attempts", "capability_calls"])
def test_safe_preflight_rejects_in_flight_call_in_either_collection(
    tmp_path: Path, collection: str,
):
    workspace = _workspace(tmp_path)
    path = workspace / "provider-call-ledger.json"
    ledger = json.loads(path.read_text(encoding="utf-8"))
    ledger[collection] = [{"status": "IN_FLIGHT", "sensitive": "must not escape"}]
    path.write_text(json.dumps(ledger), encoding="utf-8")

    result = _request(workspace)

    assert result["eligible"] is False
    assert result["in_flight_call"] is True
    assert result["reason_code"] == "CALL_ALREADY_IN_FLIGHT"
    assert "must not escape" not in json.dumps(result)


@pytest.mark.parametrize(
    ("field", "value"),
    [("currency", "USD"), ("billing_unit", 1), ("peak_input_price_cny_per_million", float("inf"))],
)
def test_safe_preflight_rejects_invalid_price_schedule(tmp_path: Path, field: str, value):
    workspace = _workspace(tmp_path)
    path = workspace / "provider-call-ledger.json"
    ledger = json.loads(path.read_text(encoding="utf-8"))
    ledger["additional_spend_control"]["price_schedule"][field] = value
    path.write_text(json.dumps(ledger), encoding="utf-8")

    result = _request(workspace)

    assert result["eligible"] is False
    assert result["reason_code"] == "PRICE_SCHEDULE_STALE"


def test_safe_preflight_fails_closed_on_non_object_ledger(tmp_path: Path):
    workspace = _workspace(tmp_path)
    path = workspace / "provider-call-ledger.json"
    path.write_text("[]", encoding="utf-8")

    result = _request(workspace)

    assert result["eligible"] is False
    assert result["reason_code"] == "SPEND_CONTROL_UNAVAILABLE"


def test_safe_preflight_does_not_create_missing_lock(tmp_path: Path):
    workspace = _workspace(tmp_path)
    lock = workspace / ".provider-call-ledger.lock"
    lock.unlink()

    result = _request(workspace)

    assert result["eligible"] is False
    assert not lock.exists()
