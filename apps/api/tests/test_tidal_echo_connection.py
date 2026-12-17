import json
from pathlib import Path
from datetime import datetime, timedelta, timezone
import subprocess
import sys
import time

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError
from app.ai.provider import ModelResult
from app.embeddings import CredentialVault
import app.api as api_module
from app.main import app
from app.models import Character, CharacterMemory, MemoryRetrievalMode, Project, ProjectModelConfig, ProjectProviderCredential, ProviderCredentialPurpose
from app.tidal_echo_connection import (
    authorize_usage_unknown_continuation,
    configure_additional_spend_limit,
    increase_additional_spend_limit,
    update_additional_spend_price_schedule,
    connection_attempt_status,
    finish_capability_call,
    finish_connection_attempt,
    reconcile_aggregate_account_total,
    reserve_connection_attempt,
    reconcile_unknown_capability_cost,
    start_capability_call,
    finish_capability_call,
    TidalEchoProviderRecorder,
    TidalEchoEmbeddingProviderRecorder,
    wrap_tidal_echo_embedding_provider,
)


MODEL_ID = "deepseek-v4.1-flash-1017"
BASE_URL = "https://tokenrhythm.studio/v1"


def ledger(
    workspace: Path,
    *,
    additional_limit_cny: float | None = None,
    base_url: str = BASE_URL,
) -> None:
    workspace.mkdir()
    record = {
        "schema_version": 1,
        "project_id": "tidal-project",
        "historical_calls": [{
            "status": "FAILED",
            "upstream_status": 401,
            "usage_status": "UNKNOWN",
            "provider_cost_status": "UNKNOWN",
        }],
        "attempts": [],
    }
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps(record, ensure_ascii=False),
        encoding="utf-8",
    )
    if additional_limit_cny is not None:
        configure_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            additional_limit_cny=additional_limit_cny,
            model_id=MODEL_ID,
            base_url=base_url,
            previously_reported_spend_cny=23.0,
            price_schedule={
                "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
                "as_of": datetime.now(timezone.utc).isoformat(),
                "version": 3,
                "model_id": MODEL_ID,
                "currency": "CNY",
                "billing_unit": 1_000_000,
                "peak_input_price_cny_per_million": 2,
                "peak_output_price_cny_per_million": 8,
                "peak_cache_read_price_cny_per_million": 0.04,
            },
        )


def test_price_schedule_refresh_preserves_unknown_spend_and_historical_estimates(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    before = json.loads(ledger_path.read_text(encoding="utf-8"))
    control = before["additional_spend_control"]
    control["status"] = "USAGE_UNKNOWN"
    control["estimated_spend_micros"] = 19_417_538
    control["reserved_spend_micros"] = 564_982
    control["usage_unknown_continuation_authorization"] = {
        "additional_limit_micros": control["additional_limit_micros"],
        "scope": "KEEP_UNKNOWN_USAGE_RESERVED_AND_ALLOW_REQUESTS_ONLY_WITHIN_EXISTING_LIMIT",
    }
    before["capability_calls"] = [{
        "status": "FAILED",
        "estimated_cost_micros": 1234,
        "provider_cost_status": "UNKNOWN",
        "usage": {"unknown_usage_calls": 1},
    }]
    ledger_path.write_text(json.dumps(before, ensure_ascii=False), encoding="utf-8")
    before = json.loads(ledger_path.read_text(encoding="utf-8"))

    schedule = {
        "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
        "as_of": datetime.now(timezone.utc).isoformat(),
        "version": 3,
        "model_id": MODEL_ID,
        "currency": "CNY",
        "billing_unit": 1_000_000,
        "peak_input_price_cny_per_million": 2,
        "peak_output_price_cny_per_million": 8,
        "peak_cache_read_price_cny_per_million": 0.04,
    }
    updated_snapshot = update_additional_spend_price_schedule(
        workspace,
        project_id="tidal-project",
        price_schedule=schedule,
    )

    after = json.loads(ledger_path.read_text(encoding="utf-8"))
    prior_control = before["additional_spend_control"]
    updated_control = after["additional_spend_control"]
    assert updated_snapshot["as_of"] == schedule["as_of"]
    assert updated_snapshot["peak_input_price_cny_per_million"] == 2
    assert updated_snapshot["peak_output_price_cny_per_million"] == 8
    assert updated_control["status"] == "USAGE_UNKNOWN"
    assert updated_control["additional_limit_micros"] == prior_control["additional_limit_micros"] == 20_000_000
    assert updated_control["estimated_spend_micros"] == prior_control["estimated_spend_micros"] == 19_417_538
    assert updated_control["reserved_spend_micros"] == prior_control["reserved_spend_micros"] == 564_982
    assert updated_control["usage_unknown_continuation_authorization"] == prior_control[
        "usage_unknown_continuation_authorization"
    ]
    assert after["capability_calls"] == before["capability_calls"]

    before_without_snapshot_metadata = json.loads(json.dumps(before))
    after_without_snapshot_metadata = json.loads(json.dumps(after))
    before_without_snapshot_metadata.pop("updated_at", None)
    after_without_snapshot_metadata.pop("updated_at", None)
    before_without_snapshot_metadata["additional_spend_control"].pop("price_schedule", None)
    after_without_snapshot_metadata["additional_spend_control"].pop("price_schedule", None)
    assert after_without_snapshot_metadata == before_without_snapshot_metadata


@pytest.mark.parametrize("collection", ["attempts", "capability_calls"])
def test_price_schedule_refresh_rejects_in_flight_calls_without_writing(tmp_path: Path, collection: str):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record[collection] = [{"status": "IN_FLIGHT"}]
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_PRICE_SCHEDULE_HAS_IN_FLIGHT_CALL"):
        update_additional_spend_price_schedule(
            workspace,
            project_id="tidal-project",
            price_schedule={
                "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
                "as_of": datetime.now(timezone.utc).isoformat(),
                "version": 3,
                "model_id": MODEL_ID,
                "currency": "CNY",
                "billing_unit": 1_000_000,
                "peak_input_price_cny_per_million": 2,
                "peak_output_price_cny_per_million": 8,
                "peak_cache_read_price_cny_per_million": 0.04,
            },
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    [
        ("currency", "USD", "MODEL_MISMATCH"),
        ("model_id", "another-model", "MODEL_MISMATCH"),
        ("billing_unit", "1000000", "UNIT_INVALID"),
        ("billing_unit", 1_000_000.0, "UNIT_INVALID"),
        ("billing_unit", True, "UNIT_INVALID"),
        ("source_url", "http://tokenrhythm.studio/prices", "SOURCE_INVALID"),
        ("source_url", "https://another-provider.example/prices", "SOURCE_MISMATCH"),
        ("version", 0, "VERSION_INVALID"),
        ("version", True, "VERSION_INVALID"),
        ("peak_input_price_cny_per_million", True, "INVALID"),
        ("peak_input_price_cny_per_million", 1.5, "INVALID"),
        ("peak_input_price_cny_per_million", float("nan"), "INVALID"),
        ("peak_input_price_cny_per_million", float("inf"), "INVALID"),
        ("peak_output_price_cny_per_million", 0, "INVALID"),
        ("peak_output_price_cny_per_million", -1, "INVALID"),
        ("peak_output_price_cny_per_million", "8", "INVALID"),
        ("peak_cache_read_price_cny_per_million", -0.01, "INVALID"),
        ("peak_cache_read_price_cny_per_million", float("nan"), "INVALID"),
        ("peak_cache_read_price_cny_per_million", float("inf"), "INVALID"),
        ("peak_cache_read_price_cny_per_million", None, "INVALID"),
        ("as_of", None, "DATE_INVALID"),
        ("as_of", "invalid-date", "DATE_INVALID"),
        ("as_of", "2026-01-01T00:00:00", "DATE_INVALID"),
    ],
)
def test_price_schedule_refresh_rejects_invalid_fields_without_writing(
    tmp_path: Path, field: str, value, reason: str
):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()
    record = json.loads(before)
    schedule = {**record["additional_spend_control"]["price_schedule"], "model_id": MODEL_ID}
    schedule[field] = value

    with pytest.raises(ValueError, match=f"TIDAL_ECHO_PRICE_SCHEDULE_{reason}$"):
        update_additional_spend_price_schedule(
            workspace, project_id="tidal-project", price_schedule=schedule
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize(
    ("offset", "reason"),
    [(timedelta(days=-8), "STALE"), (timedelta(days=1), "DATE_INVALID")],
)
def test_price_schedule_refresh_rejects_stale_or_future_dates_without_writing(
    tmp_path: Path, offset: timedelta, reason: str
):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()
    record = json.loads(before)
    schedule = {**record["additional_spend_control"]["price_schedule"], "model_id": MODEL_ID}
    schedule["as_of"] = (datetime.now(timezone.utc) + offset).isoformat()

    with pytest.raises(ValueError, match=f"TIDAL_ECHO_PRICE_SCHEDULE_{reason}$"):
        update_additional_spend_price_schedule(
            workspace, project_id="tidal-project", price_schedule=schedule
        )

    assert ledger_path.read_bytes() == before


def test_price_schedule_refresh_does_not_create_spend_control(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()
    schedule = {
        "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
        "as_of": datetime.now(timezone.utc).isoformat(),
        "version": 3,
        "model_id": MODEL_ID,
        "currency": "CNY",
        "billing_unit": 1_000_000,
        "peak_input_price_cny_per_million": 2,
        "peak_output_price_cny_per_million": 8,
        "peak_cache_read_price_cny_per_million": 0.04,
    }

    with pytest.raises(ValueError, match="TIDAL_ECHO_SPEND_CONTROL_NOT_CONFIGURED"):
        update_additional_spend_price_schedule(
            workspace, project_id="tidal-project", price_schedule=schedule
        )

    assert ledger_path.read_bytes() == before


def test_concurrent_process_spend_reservations_cannot_exceed_shared_limit(tmp_path: Path):
    workspace = tmp_path / "tidal-echo-concurrent"
    ledger(workspace, additional_limit_cny=0.000018)
    api_root = Path(__file__).resolve().parents[1]
    start_gate = tmp_path / "release-workers"
    worker_script = """
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, sys.argv[1])
from app.ai.errors import ModelProviderError
from app.tidal_echo_connection import reserve_connection_attempt, start_capability_call

workspace = Path(sys.argv[2])
start_gate = Path(sys.argv[3])
ready_file = Path(sys.argv[4])
request_kind = sys.argv[5]
request_id = sys.argv[6]
ready_file.touch()
deadline = time.monotonic() + 10
while not start_gate.exists() and time.monotonic() < deadline:
    time.sleep(0.005)
if not start_gate.exists():
    print(json.dumps({"status": "START_GATE_TIMEOUT"}))
    raise SystemExit(2)

while True:
    try:
        if request_kind == "capability":
            call = start_capability_call(
                workspace,
                project_id="tidal-project",
                capability_id=request_id,
                provider="openai_compatible",
                base_url="https://tokenrhythm.studio/v1",
                model="deepseek-v4.1-flash-1017",
                provider_retry_limit=0,
                prompt_fingerprint=request_id,
                estimated_input_tokens=1,
                max_output_tokens=1,
            )
        else:
            call = reserve_connection_attempt(
                workspace,
                project_id="tidal-project",
                provider="openai_compatible",
                base_url="https://tokenrhythm.studio/v1",
                model="deepseek-v4.1-flash-1017",
                credential_fingerprint="synthetic-credential",
                estimated_input_tokens=1,
                max_output_tokens=1,
            )
        print(json.dumps({"status": "RESERVED", "reserve": call["cost_reservation_micros"]}))
        break
    except ValueError as exc:
        reason = str(exc)
        if reason in {"EXPERIMENT_LEDGER_LOCKED", "TIDAL_ECHO_CONNECTION_ALREADY_RUNNING", "TIDAL_ECHO_CAPABILITY_CALL_ALREADY_RUNNING"} and time.monotonic() < deadline:
            time.sleep(0.005)
            continue
        print(json.dumps({"status": "BLOCKED", "reason": reason}))
        break
    except ModelProviderError as exc:
        print(json.dumps({"status": "BLOCKED", "code": exc.code, "reason": str(exc)}))
        break
"""

    worker_specs = [
        ("capability", "parallel-capability"),
        ("connection", "parallel-connection"),
    ]
    workers = []
    results = []
    try:
        workers = [
            subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    worker_script,
                    str(api_root),
                    str(workspace),
                    str(start_gate),
                    str(tmp_path / f"ready-{request_kind}"),
                    request_kind,
                    request_id,
                ],
                cwd=api_root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for request_kind, request_id in worker_specs
        ]
        ready_files = [tmp_path / f"ready-{request_kind}" for request_kind, _ in worker_specs]
        ready_deadline = time.monotonic() + 15
        while not all(path.exists() for path in ready_files) and time.monotonic() < ready_deadline:
            time.sleep(0.005)
        assert all(path.exists() for path in ready_files), "Spend-reservation workers did not reach the barrier."
        start_gate.touch()

        for worker in workers:
            stdout, stderr = worker.communicate(timeout=20)
            assert worker.returncode == 0, stderr
            results.append(json.loads(stdout.strip().splitlines()[-1]))
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.kill()
                worker.wait(timeout=5)

    assert sorted(item["status"] for item in results) == ["BLOCKED", "RESERVED"]
    blocked = next(item for item in results if item["status"] == "BLOCKED")
    assert (
        blocked["reason"] == "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED"
        or blocked.get("code") == COST_BUDGET_EXCEEDED
    )

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    control = saved["additional_spend_control"]
    in_flight = [
        call
        for collection in ("capability_calls", "attempts")
        for call in saved.get(collection, [])
        if call["status"] == "IN_FLIGHT"
    ]
    assert len(in_flight) == 1
    assert control["reserved_spend_micros"] == in_flight[0]["cost_reservation_micros"]
    assert control["estimated_spend_micros"] + control["reserved_spend_micros"] <= control["additional_limit_micros"]


def test_tidal_echo_provider_ledger_cannot_be_disabled_by_environment_flag(tmp_path: Path, monkeypatch):
    from app.ai.factory import get_model_provider
    from app.settings import Settings

    workspace = tmp_path / "tidal-echo"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": "tidal-project"}),
        encoding="utf-8",
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setenv("TIDAL_ECHO_PROVIDER_LEDGER_DISABLED", "1")
    monkeypatch.delenv("LITERARY_EXPERIMENT_ROOT", raising=False)

    provider = get_model_provider(
        Settings(
            _env_file=None,
            ai_provider="openai_compatible",
            ai_api_key="synthetic-key",
            ai_max_output_tokens=64,
        ),
        base_url=BASE_URL,
        api_key="synthetic-key",
    )

    assert isinstance(provider, TidalEchoProviderRecorder)


def test_tidal_echo_connection_ledger_records_failure_and_requires_configuration_change(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=1.0, base_url="https://newapi.moeraku.com/v1")
    route = {
        "project_id": "tidal-project",
        "provider": "openai_compatible",
        "base_url": "https://newapi.moeraku.com/v1",
        "model": "deepseek-v4.1-flash-1017",
        "credential_fingerprint": "synthetic-fingerprint-v1",
    }

    attempt = reserve_connection_attempt(workspace, **route, estimated_input_tokens=20)
    assert attempt["status"] == "IN_FLIGHT"
    status = connection_attempt_status(workspace, **route)
    assert status["attempt_count"] == 1
    assert status["can_test_current_configuration"] is False

    finished = finish_connection_attempt(
        workspace,
        project_id=route["project_id"],
        attempt_number=attempt["attempt_number"],
        status="FAILED",
        provider_calls=1,
        usage={"usage_status": "UNKNOWN", "unknown_usage_calls": 1},
        elapsed_ms=82,
        request_id="safe-request-id",
        upstream_status=401,
        error_code="MODEL_AUTH_FAILED",
        provider_error_code="invalid_api_key",
        provider_error_type="authentication_error",
        provider_error_message="Invalid API key",
    )
    assert finished["provider_cost_status"] == "UNKNOWN"

    status = connection_attempt_status(workspace, **route)
    assert status["status"] == "FAILED"
    assert status["error_code"] == "MODEL_AUTH_FAILED"
    assert status["provider_error_message"] == "Invalid API key"
    assert status["elapsed_ms"] == 82
    assert status["usage_status"] == "UNKNOWN"
    assert status["provider_cost_status"] == "UNKNOWN"
    assert "credential_fingerprint" not in status

    reconciled = reconcile_unknown_capability_cost(
        workspace,
        project_id=route["project_id"],
        call_id=f"connection-attempt-{attempt['attempt_number']}",
        billed_cost_cny=0.001,
        billing_reference="synthetic connection-test invoice row",
    )
    assert reconciled["status"] == "ACTIVE"

    with pytest.raises(ValueError, match="TIDAL_ECHO_CONNECTION_CONFIGURATION_ALREADY_TESTED"):
        reserve_connection_attempt(workspace, **route, estimated_input_tokens=20)

    changed_route = {**route, "credential_fingerprint": "synthetic-fingerprint-v2"}
    next_attempt = reserve_connection_attempt(
        workspace, **changed_route, estimated_input_tokens=20,
    )
    assert next_attempt["attempt_number"] == 2

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert len(saved["historical_calls"]) == 1
    assert [item["status"] for item in saved["attempts"]] == ["FAILED", "IN_FLIGHT"]
    assert "synthetic-fingerprint-v1" not in json.dumps(status)


def test_unexpected_provider_exception_finishes_capability_ledger_as_unknown(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class UnexpectedProvider:
        name = "openai_compatible"
        max_retries = 1
        base_url = BASE_URL
        generation_options = {"max_tokens": None}

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            self.calls += 1
            raise ValueError("Invalid port: ':1'")

    recorder = TidalEchoProviderRecorder(
        UnexpectedProvider(),
        workspace,
        "tidal-project",
    )
    with pytest.raises(ValueError, match="Invalid port"):
        recorder.generate([{"role": "user", "content": "synthetic prompt"}], MODEL_ID)

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call = saved["capability_calls"][0]
    assert call["status"] == "FAILED"
    assert call["failure_code"] == "UNEXPECTED_PROVIDER_EXCEPTION"
    assert call["provider_error_type"] == "ValueError"
    assert call["provider_exception_frames"]
    assert all(set(frame) == {"file", "function", "line"} for frame in call["provider_exception_frames"])
    assert call["usage"]["usage_status"] == "UNKNOWN"
    assert call["usage"]["unknown_usage_calls"] == 1
    assert call["provider_cost_status"] == "UNKNOWN"
    assert call["max_output_tokens"] == 32768
    assert saved["additional_spend_control"]["status"] == "USAGE_UNKNOWN"
    with pytest.raises(ModelProviderError) as blocked:
        recorder.generate([{"role": "user", "content": "synthetic prompt"}], MODEL_ID)
    assert blocked.value.code == COST_BUDGET_EXCEEDED
    assert recorder.provider.calls == 1

    before_authorization = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    unknown_reserve = before_authorization["additional_spend_control"]["reserved_spend_micros"]
    authorized = authorize_usage_unknown_continuation(
        workspace,
        project_id="tidal-project",
        authorization_reference="owner instruction, 2026-12-02",
    )
    assert authorized["status"] == "USAGE_UNKNOWN"
    assert authorized["reserved_spend_micros"] == unknown_reserve
    assert authorized["usage_unknown_continuation_authorization"]["additional_limit_micros"] == authorized["additional_limit_micros"]

    class ConfirmedProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            self.calls += 1
            return ModelResult(
                content="synthetic confirmed response",
                latency_ms=1,
                request_id="synthetic-authorized-request",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            )

    confirmed_provider = ConfirmedProvider()
    continued = TidalEchoProviderRecorder(confirmed_provider, workspace, "tidal-project")
    continued.generate([{"role": "user", "content": "synthetic authorized prompt"}], MODEL_ID)
    assert confirmed_provider.calls == 1

    authorized_ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    authorized_control = authorized_ledger["additional_spend_control"]
    assert authorized_control["status"] == "USAGE_UNKNOWN"
    assert authorized_control["usage_unknown_continuation_authorization"]["authorization_reference"] == "owner instruction, 2026-12-02"
    assert authorized_control["reserved_spend_micros"] == unknown_reserve
    assert authorized_control["estimated_spend_micros"] > before_authorization["additional_spend_control"]["estimated_spend_micros"]
    assert sum(int((item.get("usage") or {}).get("unknown_usage_calls") or 0) for item in authorized_ledger["capability_calls"]) == 1

    reconciled = reconcile_unknown_capability_cost(
        workspace,
        project_id="tidal-project",
        call_id=call["call_id"],
        billed_cost_cny=0.01,
        billing_reference="synthetic provider statement row",
    )
    assert reconciled["status"] == "ACTIVE"
    assert reconciled["estimated_spend_micros"] == 10_022
    reconciled_ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert reconciled_ledger["capability_calls"][0]["actual_billed_cost_cny"] == 0.01
    assert reconciled_ledger["additional_spend_control"]["reserved_spend_micros"] == 0
    assert "synthetic prompt" not in json.dumps(saved)


def test_usage_unknown_continuation_authorization_cannot_exceed_existing_limit(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=0.05)

    class UnknownProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            raise ValueError("synthetic transport outcome unknown")

    with pytest.raises(ValueError, match="synthetic transport outcome unknown"):
        TidalEchoProviderRecorder(UnknownProvider(), workspace, "tidal-project").generate(
            [{"role": "user", "content": "synthetic unknown prompt"}], MODEL_ID
        )

    ledger_path = workspace / "provider-call-ledger.json"
    saved = json.loads(ledger_path.read_text(encoding="utf-8"))
    saved["additional_spend_control"]["estimated_spend_micros"] = 49_900
    ledger_path.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")

    with pytest.raises(ValueError, match="TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED"):
        authorize_usage_unknown_continuation(
            workspace,
            project_id="tidal-project",
            authorization_reference="owner instruction, 2026-12-02",
        )


def test_authorized_limit_increase_preserves_unknown_usage_and_records_amendment(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    control = record["additional_spend_control"]
    control.update({
        "status": "USAGE_UNKNOWN",
        "estimated_spend_micros": 19_423_672,
        "reserved_spend_micros": 571_594,
        "usage_unknown_continuation_authorization": {
            "authorized_at": "2026-12-02T00:00:00+00:00",
            "authorization_reference": "synthetic continuation authorization at CNY 20",
            "additional_limit_micros": 20_000_000,
            "scope": "KEEP_UNKNOWN_USAGE_RESERVED_AND_ALLOW_REQUESTS_ONLY_WITHIN_EXISTING_LIMIT",
        },
    })
    record["capability_calls"] = [{
        "call_id": "synthetic-unknown-call",
        "status": "FAILED",
        "spend_authorization_id": control["authorization_id"],
        "usage": {"unknown_usage_calls": 1},
        "cost_reservation_micros": 571_594,
    }]
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")

    before = json.loads(ledger_path.read_text(encoding="utf-8"))
    before_control = before["additional_spend_control"]
    before_calls = before["capability_calls"]
    updated = increase_additional_spend_limit(
        workspace,
        project_id="tidal-project",
        expected_current_limit_cny=20,
        additional_limit_cny=30,
        authorization_reference="synthetic owner authorization: raise local cap from CNY 20 to CNY 30",
    )
    after = json.loads(ledger_path.read_text(encoding="utf-8"))
    after_control = after["additional_spend_control"]

    assert updated["additional_limit_micros"] == 30_000_000
    assert updated["additional_limit_cny"] == 30.0
    assert after_control["status"] == "USAGE_UNKNOWN"
    assert after_control["estimated_spend_micros"] == before_control["estimated_spend_micros"] == 19_423_672
    assert after_control["reserved_spend_micros"] == before_control["reserved_spend_micros"] == 571_594
    assert after_control["estimated_spend_micros"] + after_control["reserved_spend_micros"] == 19_995_266
    assert after_control["additional_limit_micros"] - after_control["estimated_spend_micros"] - after_control["reserved_spend_micros"] == 10_004_734
    assert after_control["authorization_id"] == before_control["authorization_id"]
    assert after_control["authorized_at"] == before_control["authorized_at"]
    assert after_control["usage_unknown_continuation_authorization"]["authorized_at"] == before_control["usage_unknown_continuation_authorization"]["authorized_at"]
    assert after_control["usage_unknown_continuation_authorization"]["authorization_reference"] == before_control["usage_unknown_continuation_authorization"]["authorization_reference"]
    assert after_control["usage_unknown_continuation_authorization"]["additional_limit_micros"] == 30_000_000
    assert after_control["usage_unknown_continuation_authorization"]["last_limit_amendment_id"] == after_control["limit_amendments"][0]["amendment_id"]
    assert after_control["provider_account_limit_changed"] is False
    assert after_control["limit_amendments"] == [{
        "amendment_id": after_control["limit_amendments"][0]["amendment_id"],
        "authorized_at": after_control["limit_amendments"][0]["authorized_at"],
        "authorization_reference": "synthetic owner authorization: raise local cap from CNY 20 to CNY 30",
        "previous_limit_micros": 20_000_000,
        "new_limit_micros": 30_000_000,
        "increment_micros": 10_000_000,
        "scope": "LOCAL_GATE_ONLY_NO_PROVIDER_ACCOUNT_CHANGE",
    }]
    assert after["capability_calls"] == before_calls
    assert before["additional_spend_control"]["additional_limit_micros"] == 20_000_000

    resumed_reservation = start_capability_call(
        workspace,
        project_id="tidal-project",
        capability_id="synthetic-authorized-resume",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        provider_retry_limit=0,
        prompt_fingerprint="synthetic-resume-fingerprint",
        estimated_input_tokens=1,
        max_output_tokens=32,
    )
    assert resumed_reservation["status"] == "IN_FLIGHT"


def test_authorized_limit_increase_from_active_state_is_audited(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record["additional_spend_control"]["estimated_spend_micros"] = 125_000
    record["additional_spend_control"]["reserved_spend_micros"] = 12_500
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")

    result = increase_additional_spend_limit(
        workspace,
        project_id="tidal-project",
        expected_current_limit_cny=20,
        additional_limit_cny=30,
        authorization_reference="synthetic explicit local cap amendment",
    )

    saved = json.loads(ledger_path.read_text(encoding="utf-8"))
    control = saved["additional_spend_control"]
    assert result["status"] == control["status"] == "ACTIVE"
    assert control["additional_limit_micros"] == 30_000_000
    assert control["estimated_spend_micros"] == 125_000
    assert control["reserved_spend_micros"] == 12_500
    assert control["limit_amendments"][0]["previous_limit_micros"] == 20_000_000
    assert control["limit_amendments"][0]["new_limit_micros"] == 30_000_000


def test_concurrent_limit_increases_use_compare_and_swap(tmp_path: Path):
    workspace = tmp_path / "tidal-echo-concurrent-increase"
    ledger(workspace, additional_limit_cny=20.0)
    api_root = Path(__file__).resolve().parents[1]
    start_gate = tmp_path / "release-limit-increase-workers"
    worker_script = """
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, sys.argv[1])
from app.tidal_echo_connection import increase_additional_spend_limit

workspace = Path(sys.argv[2])
start_gate = Path(sys.argv[3])
ready_file = Path(sys.argv[4])
ready_file.touch()
deadline = time.monotonic() + 10
while not start_gate.exists() and time.monotonic() < deadline:
    time.sleep(0.005)
if not start_gate.exists():
    print(json.dumps({"status": "START_GATE_TIMEOUT"}))
    raise SystemExit(2)

while True:
    try:
        result = increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic concurrent owner authorization",
        )
        print(json.dumps({"status": "SUCCEEDED", "limit": result["additional_limit_micros"]}))
        break
    except ValueError as exc:
        reason = str(exc)
        if reason == "EXPERIMENT_LEDGER_LOCKED" and time.monotonic() < deadline:
            time.sleep(0.005)
            continue
        print(json.dumps({"status": "REJECTED", "reason": reason}))
        break
"""
    worker_names = ["increase-a", "increase-b"]
    workers = []
    results = []
    try:
        workers = [
            subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    worker_script,
                    str(api_root),
                    str(workspace),
                    str(start_gate),
                    str(tmp_path / f"ready-{worker_name}"),
                ],
                cwd=api_root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for worker_name in worker_names
        ]
        ready_files = [tmp_path / f"ready-{worker_name}" for worker_name in worker_names]
        ready_deadline = time.monotonic() + 15
        while not all(path.exists() for path in ready_files) and time.monotonic() < ready_deadline:
            time.sleep(0.005)
        assert all(path.exists() for path in ready_files), "Limit-increase workers did not reach the barrier."
        start_gate.touch()

        for worker in workers:
            stdout, stderr = worker.communicate(timeout=20)
            assert worker.returncode == 0, stderr
            results.append(json.loads(stdout.strip().splitlines()[-1]))
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.kill()
                worker.wait(timeout=5)

    assert sorted(item["status"] for item in results) == ["REJECTED", "SUCCEEDED"]
    rejected = next(item for item in results if item["status"] == "REJECTED")
    assert rejected["reason"] == "TIDAL_ECHO_SPEND_LIMIT_CAS_MISMATCH"

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    control = saved["additional_spend_control"]
    assert control["additional_limit_micros"] == 30_000_000
    assert len(control["limit_amendments"]) == 1
    assert control["limit_amendments"][0]["previous_limit_micros"] == 20_000_000
    assert control["limit_amendments"][0]["new_limit_micros"] == 30_000_000


def test_initial_additional_spend_configuration_remains_capped_at_original_limit(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID"):
        configure_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            additional_limit_cny=30,
            model_id=MODEL_ID,
            base_url=BASE_URL,
            previously_reported_spend_cny=23.0,
            price_schedule={
                "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
                "as_of": datetime.now(timezone.utc).isoformat(),
                "version": 3,
                "model_id": MODEL_ID,
                "currency": "CNY",
                "billing_unit": 1_000_000,
                "peak_input_price_cny_per_million": 2,
                "peak_output_price_cny_per_million": 8,
                "peak_cache_read_price_cny_per_million": 0.04,
            },
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize(
    ("expected_current_limit_cny", "additional_limit_cny", "error"),
    [
        (19, 30, "TIDAL_ECHO_SPEND_LIMIT_CAS_MISMATCH"),
        (20, 20, "TIDAL_ECHO_SPEND_LIMIT_INCREASE_REQUIRED"),
        (20, 19, "TIDAL_ECHO_SPEND_LIMIT_INCREASE_REQUIRED"),
        (20, 30.01, "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID"),
        (20, float("nan"), "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID"),
        (20, float("inf"), "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID"),
        (20, -1, "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID"),
    ],
)
def test_additional_spend_limit_increase_rejects_stale_or_unauthorized_bounds_without_writes(
    tmp_path: Path,
    expected_current_limit_cny: float,
    additional_limit_cny: float,
    error: str,
):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match=error):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=expected_current_limit_cny,
            additional_limit_cny=additional_limit_cny,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


def test_additional_spend_limit_increase_rejects_unaligned_unknown_authorization(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record["additional_spend_control"].update({
        "status": "USAGE_UNKNOWN",
        "usage_unknown_continuation_authorization": {
            "authorized_at": "2026-12-02T00:00:00+00:00",
            "authorization_reference": "synthetic continuation authorization",
            "additional_limit_micros": 19_000_000,
            "scope": "KEEP_UNKNOWN_USAGE_RESERVED_AND_ALLOW_REQUESTS_ONLY_WITHIN_EXISTING_LIMIT",
        },
    })
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_LIMIT_MISMATCH"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


def test_additional_spend_limit_increase_rejects_incomplete_unknown_authorization(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record["additional_spend_control"].update({
        "status": "USAGE_UNKNOWN",
        "usage_unknown_continuation_authorization": {
            "additional_limit_micros": 20_000_000,
        },
    })
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_INCOMPLETE"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize(
    ("case", "error"),
    [
        ("unknown_authorization_wrong_scope", "TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_SCOPE_INVALID"),
        ("provider_account_limit_changed", "TIDAL_ECHO_SPEND_LIMIT_PROVIDER_ACCOUNT_CHANGE_UNSUPPORTED"),
        ("provider_account_limit_flag_missing", "TIDAL_ECHO_SPEND_LIMIT_PROVIDER_ACCOUNT_CHANGE_UNSUPPORTED"),
    ],
)
def test_additional_spend_limit_increase_rejects_inconsistent_authorization_without_writes(
    tmp_path: Path,
    case: str,
    error: str,
):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    control = record["additional_spend_control"]
    if case == "unknown_authorization_wrong_scope":
        control.update({
            "status": "USAGE_UNKNOWN",
            "usage_unknown_continuation_authorization": {
                "authorized_at": "2026-12-02T00:00:00+00:00",
                "authorization_reference": "synthetic continuation authorization",
                "additional_limit_micros": 20_000_000,
                "scope": "ALLOW_UNKNOWN_USAGE_TO_BE_RELEASED",
            },
        })
    elif case == "provider_account_limit_changed":
        control["provider_account_limit_changed"] = True
    else:
        control.pop("provider_account_limit_changed")
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match=error):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize("field", ["authorization_id", "authorized_at"])
def test_additional_spend_limit_increase_rejects_missing_budget_authorization_identity(tmp_path: Path, field: str):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record["additional_spend_control"].pop(field)
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    error = {
        "authorization_id": "TIDAL_ECHO_SPEND_CONTROL_AUTHORIZATION_ID_REQUIRED",
        "authorized_at": "TIDAL_ECHO_SPEND_CONTROL_AUTHORIZED_AT_REQUIRED",
    }[field]
    with pytest.raises(ValueError, match=error):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


def test_additional_spend_limit_increase_rejects_cny_micros_state_mismatch(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    record["additional_spend_control"]["additional_limit_cny"] = 19.0
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_SPEND_LIMIT_STATE_MISMATCH"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


@pytest.mark.parametrize("authorization_reference", ["", "   "])
def test_additional_spend_limit_increase_requires_authorization_reference(tmp_path: Path, authorization_reference: str):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_SPEND_LIMIT_AUTHORIZATION_REFERENCE_REQUIRED"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference=authorization_reference,
        )

    assert ledger_path.read_bytes() == before


def test_additional_spend_limit_increase_rejects_inflight_calls_without_writes(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    start_capability_call(
        workspace,
        project_id="tidal-project",
        capability_id="synthetic-inflight",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        provider_retry_limit=0,
        prompt_fingerprint="synthetic-fingerprint",
        estimated_input_tokens=1,
        max_output_tokens=32,
    )
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_SPEND_CONTROL_HAS_IN_FLIGHT_CALL"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


def test_additional_spend_limit_increase_rejects_inflight_connection_attempts_without_writes(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)
    reserve_connection_attempt(
        workspace,
        project_id="tidal-project",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        credential_fingerprint="synthetic-credential-fingerprint",
        estimated_input_tokens=1,
        max_output_tokens=32,
    )
    ledger_path = workspace / "provider-call-ledger.json"
    before = ledger_path.read_bytes()

    with pytest.raises(ValueError, match="TIDAL_ECHO_SPEND_CONTROL_HAS_IN_FLIGHT_CALL"):
        increase_additional_spend_limit(
            workspace,
            project_id="tidal-project",
            expected_current_limit_cny=20,
            additional_limit_cny=30,
            authorization_reference="synthetic authorization reference",
        )

    assert ledger_path.read_bytes() == before


def test_multiple_unknown_calls_remain_unresolved_until_each_is_reconciled(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class UnknownProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            raise ValueError("synthetic transport outcome unknown")

    recorder = TidalEchoProviderRecorder(UnknownProvider(), workspace, "tidal-project")
    with pytest.raises(ValueError, match="synthetic transport outcome unknown"):
        recorder.generate([{"role": "user", "content": "first synthetic prompt"}], MODEL_ID)
    authorize_usage_unknown_continuation(
        workspace,
        project_id="tidal-project",
        authorization_reference="owner instruction, 2026-12-02",
    )
    with pytest.raises(ValueError, match="synthetic transport outcome unknown"):
        recorder.generate([{"role": "user", "content": "second synthetic prompt"}], MODEL_ID)

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    unknown_calls = [
        call for call in saved["capability_calls"]
        if int(((call.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
    ]
    assert len(unknown_calls) == 2
    latest_call_id = saved["additional_spend_control"]["reconciliation_call_id"]
    assert latest_call_id == unknown_calls[-1]["call_id"]

    partially_reconciled = reconcile_unknown_capability_cost(
        workspace,
        project_id="tidal-project",
        call_id=latest_call_id,
        billed_cost_cny=0.01,
        billing_reference="synthetic second billing row",
    )
    assert partially_reconciled["status"] == "USAGE_UNKNOWN"
    assert partially_reconciled["reconciliation_call_id"] == unknown_calls[0]["call_id"]

    fully_reconciled = reconcile_unknown_capability_cost(
        workspace,
        project_id="tidal-project",
        call_id=unknown_calls[0]["call_id"],
        billed_cost_cny=0.01,
        billing_reference="synthetic first billing row",
    )
    assert fully_reconciled["status"] == "ACTIVE"
    assert fully_reconciled["reserved_spend_micros"] == 0


def test_aggregate_account_total_reconciles_unknown_cost_without_per_call_allocation(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class ConfirmedProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            return ModelResult(
                content="synthetic confirmed response",
                latency_ms=1,
                request_id="synthetic-confirmed-request",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            )

    class UnknownProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            raise ValueError("synthetic transport outcome unknown")

    confirmed = TidalEchoProviderRecorder(ConfirmedProvider(), workspace, "tidal-project")
    confirmed.generate([{"role": "user", "content": "confirmed prompt"}], MODEL_ID)
    unknown = TidalEchoProviderRecorder(UnknownProvider(), workspace, "tidal-project")
    with pytest.raises(ValueError, match="synthetic transport outcome unknown"):
        unknown.generate([{"role": "user", "content": "unknown prompt"}], MODEL_ID)

    before = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    before_control = before["additional_spend_control"]
    unknown_call = before["capability_calls"][-1]
    reserved_before = before_control["reserved_spend_micros"]
    estimated_before = before_control["estimated_spend_micros"]

    reconciled = reconcile_aggregate_account_total(
        workspace,
        project_id="tidal-project",
        previous_account_total_cny=23.0,
        current_account_total_cny=24.5,
        source_reference="User reported aggregate account total, 2026-11-29",
    )

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    recorded_unknown = saved["capability_calls"][-1]
    assert reconciled["status"] == "ACTIVE"
    assert reconciled["aggregate_account_total_cny"] == 24.5
    assert reconciled["estimated_spend_micros"] == max(estimated_before, 1_500_000)
    assert reconciled["reserved_spend_micros"] == 0
    assert reconciled["aggregate_account_reconciliations"][-1]["aggregate_increment_cny"] == 1.5
    assert reconciled["aggregate_account_reconciliations"][-1]["covered_authorized_call_count"] == 2
    assert reconciled["aggregate_account_reconciliations"][-1]["unknown_cost_allocated_per_call"] is False
    assert recorded_unknown["call_id"] == unknown_call["call_id"]
    assert recorded_unknown["aggregate_billing_status"] == "ACCOUNT_TOTAL_COVERED_UNALLOCATED"
    assert recorded_unknown["estimated_cost_micros"] is None
    assert "actual_billed_cost_cny" not in recorded_unknown
    assert reserved_before > 0 and estimated_before > 0


def test_aggregate_account_reconciliation_requires_matching_reported_baseline(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class UnknownProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            raise ValueError("synthetic transport outcome unknown")

    with pytest.raises(ValueError):
        TidalEchoProviderRecorder(UnknownProvider(), workspace, "tidal-project").generate(
            [{"role": "user", "content": "unknown prompt"}], MODEL_ID
        )

    with pytest.raises(ValueError, match="TIDAL_ECHO_AGGREGATE_BASELINE_MISMATCH"):
        reconcile_aggregate_account_total(
            workspace,
            project_id="tidal-project",
            previous_account_total_cny=22.99,
            current_account_total_cny=24.5,
            source_reference="Mismatched reported total",
        )

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["additional_spend_control"]["status"] == "USAGE_UNKNOWN"


def test_active_account_total_records_explicit_call_coverage_without_per_call_costs(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class ConfirmedProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 64}

        def generate(self, messages, model):
            return ModelResult(
                content="synthetic confirmed response",
                latency_ms=1,
                request_id=f"synthetic-confirmed-{len(messages)}",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            )

    recorder = TidalEchoProviderRecorder(ConfirmedProvider(), workspace, "tidal-project")
    for index in range(10):
        recorder.generate([{"role": "user", "content": f"synthetic prompt {index}"}], MODEL_ID)
    before = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call_ids = [item["call_id"] for item in before["capability_calls"]]

    first = reconcile_aggregate_account_total(
        workspace,
        project_id="tidal-project",
        previous_account_total_cny=23.0,
        current_account_total_cny=28.45,
        source_reference="User confirmed prior aggregate total included the first six calls",
        covered_call_ids=call_ids[:6],
    )
    second = reconcile_aggregate_account_total(
        workspace,
        project_id="tidal-project",
        previous_account_total_cny=28.45,
        current_account_total_cny=29.0,
        source_reference="User reported the current aggregate account total after the last four calls",
        covered_call_ids=call_ids[6:],
    )

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    first_reconciliation, second_reconciliation = second["aggregate_account_reconciliations"]
    assert first["aggregate_account_total_cny"] == 28.45
    assert second["aggregate_account_total_cny"] == 29.0
    assert first_reconciliation["covered_call_ids"] == call_ids[:6]
    assert first_reconciliation["aggregate_increment_cny"] == 5.45
    assert second_reconciliation["covered_call_ids"] == call_ids[6:]
    assert second_reconciliation["aggregate_increment_cny"] == 0.55
    assert second_reconciliation["unknown_cost_allocated_per_call"] is False
    assert all(item["provider_cost_status"] == "UNKNOWN" for item in saved["capability_calls"])
    assert all(item["aggregate_billing_status"] == "ACCOUNT_TOTAL_COVERED_UNALLOCATED" for item in saved["capability_calls"])
    assert all("actual_billed_cost_cny" not in item for item in saved["capability_calls"])
    assert second["status"] == "ACTIVE"


def test_tidal_echo_critic_options_lower_request_reservation_and_are_recorded(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class Provider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 32768}

        def configure_generation_options(self, **options):
            self.generation_options.update(options)

        def generate(self, messages, model):
            return ModelResult(
                content="synthetic critic response",
                latency_ms=1,
                request_id="synthetic-critic-request",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 1000, "completion_tokens": 100},
            )

    provider = Provider()
    recorder = TidalEchoProviderRecorder(provider, workspace, "tidal-project")
    recorder.configure_generation_options(
        max_tokens=12288,
        thinking={"type": "disabled"},
    )
    recorder.generate([{"role": "user", "content": "synthetic critic prompt"}], MODEL_ID)

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call = saved["capability_calls"][0]
    assert recorder.max_output_tokens == 12288
    assert provider.generation_options == {
        "max_tokens": 12288,
        "thinking": {"type": "disabled"},
    }
    assert call["max_output_tokens"] == 12288
    assert call["usage"]["usage_status"] == "CONFIRMED"
    assert saved["additional_spend_control"]["reserved_spend_micros"] == 0
    assert saved["additional_spend_control"]["estimated_spend_micros"] == 2800


def test_additional_spend_limit_blocks_a_request_before_provider_call(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=0.05)

    class Provider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": None}

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            self.calls += 1
            return ModelResult(
                content="synthetic response",
                latency_ms=1,
                request_id="synthetic-request-id",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            )

    provider = Provider()
    recorder = TidalEchoProviderRecorder(provider, workspace, "tidal-project")

    with pytest.raises(ModelProviderError) as blocked:
        recorder.generate([{"role": "user", "content": "short prompt"}], MODEL_ID)

    assert blocked.value.code == COST_BUDGET_EXCEEDED
    assert provider.calls == 0
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["capability_calls"] == []
    assert len(saved["additional_spend_control"]["blocked_requests"]) == 1


def test_streaming_request_also_obeys_additional_spend_limit(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=0.00001)

    class StreamingProvider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": None}

        def __init__(self):
            self.calls = 0

        def generate_stream(self, messages, model, on_delta):
            self.calls += 1
            raise AssertionError("provider must not be called after the spend limit is reached")

    provider = StreamingProvider()
    recorder = TidalEchoProviderRecorder(provider, workspace, "tidal-project")

    with pytest.raises(ModelProviderError) as blocked:
        recorder.generate_stream([{"role": "user", "content": "short prompt"}], MODEL_ID, lambda _delta: None)

    assert blocked.value.code == COST_BUDGET_EXCEEDED
    assert provider.calls == 0


def test_known_usage_is_charged_at_peak_rates_and_stays_within_budget(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=20.0)

    class Provider:
        name = "openai_compatible"
        max_retries = 0
        base_url = BASE_URL
        generation_options = {"max_tokens": 1024}

        def generate(self, messages, model):
            return ModelResult(
                content="synthetic response",
                latency_ms=1,
                request_id="synthetic-request-id",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 120, "completion_tokens": 80, "total_tokens": 200},
            )

    provider = Provider()
    recorder = TidalEchoProviderRecorder(provider, workspace, "tidal-project")
    assert recorder.max_output_tokens == 1024
    recorder.generate([{"role": "user", "content": "short prompt"}], MODEL_ID)

    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call = saved["capability_calls"][0]
    control = saved["additional_spend_control"]
    assert call["estimated_cost_micros"] == 880
    assert call["estimated_cost_status"] == "PUBLIC_PEAK_RATE"
    assert control["estimated_spend_micros"] == 880
    assert control["reserved_spend_micros"] == 0
    assert control["status"] == "ACTIVE"


@pytest.mark.parametrize(
    ("control_state", "invalid_value"),
    [
        ("missing", None),
        ("invalid_none", None),
        ("invalid_list", []),
        ("invalid_string", "damaged"),
        ("invalid_number", 0),
    ],
)
def test_connection_attempt_fails_closed_without_dictionary_spend_control(
    tmp_path: Path, control_state: str, invalid_value: object,
):
    workspace = tmp_path / f"tidal-echo-no-control-{control_state}"
    ledger(workspace, additional_limit_cny=1.0)
    ledger_path = workspace / "provider-call-ledger.json"
    record = json.loads(ledger_path.read_text(encoding="utf-8"))
    if control_state == "missing":
        record.pop("additional_spend_control")
    else:
        record["additional_spend_control"] = invalid_value
    ledger_path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    before = ledger_path.read_bytes()

    with pytest.raises(ModelProviderError) as blocked:
        reserve_connection_attempt(
            workspace,
            project_id="tidal-project",
            provider="openai_compatible",
            base_url=BASE_URL,
            model=MODEL_ID,
            credential_fingerprint="synthetic-credential",
            estimated_input_tokens=20,
            max_output_tokens=64,
        )

    assert blocked.value.code == COST_BUDGET_EXCEEDED
    assert blocked.value.accounted_calls == 0
    after = ledger_path.read_bytes()
    assert after == before
    saved = json.loads(after)
    attempts = saved.get("attempts", [])
    assert not any(attempt.get("status") == "IN_FLIGHT" for attempt in attempts)
    if control_state == "missing":
        assert "additional_spend_control" not in saved
    else:
        assert saved["additional_spend_control"] == invalid_value


def test_connection_test_reserves_the_same_additional_spend_budget(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=0.00001)

    with pytest.raises(ModelProviderError) as blocked:
        reserve_connection_attempt(
            workspace,
            project_id="tidal-project",
            provider="openai_compatible",
            base_url=BASE_URL,
            model=MODEL_ID,
            credential_fingerprint="synthetic-credential",
            estimated_input_tokens=20,
            max_output_tokens=64,
        )

    assert blocked.value.code == COST_BUDGET_EXCEEDED
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["attempts"] == []

    workspace = tmp_path / "tidal-echo-roomy"
    ledger(workspace, additional_limit_cny=1.0)
    attempt = reserve_connection_attempt(
        workspace,
        project_id="tidal-project",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        credential_fingerprint="synthetic-credential",
        estimated_input_tokens=20,
        max_output_tokens=64,
    )
    assert attempt["cost_reservation_micros"] > 0

    finished = finish_connection_attempt(
        workspace,
        project_id="tidal-project",
        attempt_number=attempt["attempt_number"],
        status="SUCCEEDED",
        provider_calls=1,
        usage={
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "total_tokens": 120,
            "unknown_usage_calls": 0,
            "usage_status": "CONFIRMED",
        },
        elapsed_ms=1,
        request_id="synthetic-connection-request",
    )
    assert finished["estimated_cost_micros"] == 360
    after = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert after["additional_spend_control"]["estimated_spend_micros"] == 360
    assert after["additional_spend_control"]["reserved_spend_micros"] == 0


def test_unknown_connection_usage_holds_budget_until_billed_cost_reconciliation(tmp_path: Path):
    workspace = tmp_path / "tidal-echo"
    ledger(workspace, additional_limit_cny=1.0)
    attempt = reserve_connection_attempt(
        workspace,
        project_id="tidal-project",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        credential_fingerprint="synthetic-credential",
        estimated_input_tokens=20,
        max_output_tokens=64,
    )
    finish_connection_attempt(
        workspace,
        project_id="tidal-project",
        attempt_number=attempt["attempt_number"],
        status="FAILED",
        provider_calls=1,
        usage={"usage_status": "UNKNOWN", "unknown_usage_calls": 1},
        elapsed_ms=1,
        request_id="synthetic-connection-request",
        error_code="MODEL_TIMEOUT",
    )
    unresolved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert unresolved["additional_spend_control"]["status"] == "USAGE_UNKNOWN"
    assert unresolved["additional_spend_control"]["reserved_spend_micros"] == attempt["cost_reservation_micros"]
    with pytest.raises(ModelProviderError) as blocked:
        reserve_connection_attempt(
            workspace,
            project_id="tidal-project",
            provider="openai_compatible",
            base_url=BASE_URL,
            model=MODEL_ID,
            credential_fingerprint="different-synthetic-credential",
            estimated_input_tokens=20,
            max_output_tokens=64,
        )
    assert blocked.value.code == COST_BUDGET_EXCEEDED

    reconciled = reconcile_unknown_capability_cost(
        workspace,
        project_id="tidal-project",
        call_id=f"connection-attempt-{attempt['attempt_number']}",
        billed_cost_cny=0.001,
        billing_reference="synthetic billing row",
    )
    assert reconciled["status"] == "ACTIVE"
    assert reconciled["estimated_spend_micros"] == 1000


def test_tidal_echo_project_connection_test_records_one_unlimited_output_request(tmp_path: Path, monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    master_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    workspace = tmp_path / "tidal-echo"
    workspace.mkdir()
    with factory() as db:
        project = Project(name="Tidal Echo isolated auth test")
        db.add(project)
        db.flush()
        config = ProjectModelConfig(
            project_id=project.id,
            provider="openai_compatible",
            base_url="https://newapi.moeraku.com/v1",
            single_model_mode=True,
            shared_model="deepseek-v4.1-flash-1017",
            max_retries=0,
            embedding_enabled=False,
        )
        db.add(config)
        db.add(ProjectProviderCredential(
            project_id=project.id,
            purpose=ProviderCredentialPurpose.GENERATION,
            secret_ciphertext=CredentialVault(master_key).encrypt("synthetic-key-for-test"),
            secret_fingerprint="synthetic-fingerprint-for-test",
            secret_hint="....test",
        ))
        db.commit()
        project_id = project.id

    (workspace / "provider-call-ledger.json").write_text(json.dumps({
        "schema_version": 1,
        "project_id": project_id,
        "historical_calls": [{"status": "FAILED", "upstream_status": 401, "provider_cost_status": "UNKNOWN"}],
        "attempts": [],
    }), encoding="utf-8")
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.delenv("LITERARY_EXPERIMENT_ROOT", raising=False)
    monkeypatch.setattr(api_module, "SessionLocal", factory)

    class Provider:
        name = "openai_compatible"

        def generate(self, messages, model):
            return ModelResult(
                content="连接成功。",
                latency_ms=17,
                request_id="tidal-request-id",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
                attempts=1,
                reported_model=model,
            )

    provider_options = {}
    monkeypatch.setattr(
        api_module,
        "get_model_provider",
        lambda *args, **kwargs: provider_options.update(kwargs) or Provider(),
    )

    response = TestClient(app).post(
        f"/projects/{project_id}/model-config/test-generation",
        json={
            "provider": "openai_compatible",
            "base_url": "https://newapi.moeraku.com/v1",
            "model": "deepseek-v4.1-flash-1017",
        },
    )

    assert response.status_code == 200
    assert response.json()["response"] == "连接成功。"
    assert response.json()["model_id_status"] == "MATCHED"
    assert provider_options["max_retries"] == 0
    assert provider_options["max_tokens"] == 64
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert len(saved["historical_calls"]) == 1
    assert len(saved["attempts"]) == 1
    assert saved["attempts"][0]["provider_calls"] == 1
    assert saved["attempts"][0]["usage"]["total_tokens"] == 5
    assert saved["attempts"][0]["provider_cost_status"] == "UNKNOWN"
    assert "synthetic-key-for-test" not in (workspace / "provider-call-ledger.json").read_text(encoding="utf-8")


def test_tidal_echo_connection_test_rejects_conflicting_ledger_roots(tmp_path: Path, monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as db:
        project = Project(name="Tidal Echo ledger conflict fixture")
        db.add(project)
        db.commit()
        project_id = project.id
    monkeypatch.setattr(api_module, "SessionLocal", factory)
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(tmp_path / "tidal-echo"))
    monkeypatch.setenv("LITERARY_EXPERIMENT_ROOT", str(tmp_path / "literary-experiment"))
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", Fernet.generate_key().decode("ascii"))

    provider_factory_calls = []

    def unexpected_provider_factory(*args, **kwargs):
        provider_factory_calls.append(True)
        raise AssertionError("Conflicting ledger roots must fail before provider creation")

    monkeypatch.setattr(api_module, "get_model_provider", unexpected_provider_factory)

    response = TestClient(app).post(
        f"/projects/{project_id}/model-config/test-generation",
        json={
            "provider": "openai_compatible",
            "base_url": BASE_URL,
            "model": MODEL_ID,
            "api_key": "synthetic-key",
        },
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "TIDAL_ECHO_LEDGER_CONFIGURATION_CONFLICT"
    assert provider_factory_calls == []


def test_tidal_echo_project_connection_test_respects_additional_spend_limit(tmp_path: Path, monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    master_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    workspace = tmp_path / "tidal-echo"
    workspace.mkdir()
    with factory() as db:
        project = Project(name="Tidal Echo isolated cost-test fixture")
        db.add(project)
        db.flush()
        db.add(ProjectModelConfig(
            project_id=project.id,
            provider="openai_compatible",
            base_url=BASE_URL,
            single_model_mode=True,
            shared_model=MODEL_ID,
            max_retries=0,
            embedding_enabled=False,
        ))
        db.add(ProjectProviderCredential(
            project_id=project.id,
            purpose=ProviderCredentialPurpose.GENERATION,
            secret_ciphertext=CredentialVault(master_key).encrypt("synthetic-key-for-test"),
            secret_fingerprint="synthetic-fingerprint-for-test",
            secret_hint="....test",
        ))
        db.commit()
        project_id = project.id

    (workspace / "provider-call-ledger.json").write_text(json.dumps({
        "schema_version": 1,
        "project_id": project_id,
        "historical_calls": [],
        "attempts": [],
    }), encoding="utf-8")
    configure_additional_spend_limit(
        workspace,
        project_id=project_id,
        additional_limit_cny=0.00001,
        model_id=MODEL_ID,
        base_url=BASE_URL,
        previously_reported_spend_cny=23,
        price_schedule={
            "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
            "as_of": datetime.now(timezone.utc).isoformat(),
            "version": 3,
            "model_id": MODEL_ID,
            "currency": "CNY",
            "billing_unit": 1_000_000,
            "peak_input_price_cny_per_million": 2,
            "peak_output_price_cny_per_million": 8,
            "peak_cache_read_price_cny_per_million": 0.04,
        },
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.delenv("LITERARY_EXPERIMENT_ROOT", raising=False)
    monkeypatch.setattr(api_module, "SessionLocal", factory)

    class Provider:
        name = "openai_compatible"

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            self.calls += 1
            return ModelResult(
                content="连接成功。",
                latency_ms=1,
                request_id="synthetic-request",
                provider=self.name,
                model=model,
                usage={"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            )

    provider = Provider()
    monkeypatch.setattr(api_module, "get_model_provider", lambda *args, **kwargs: provider)

    response = TestClient(app).post(
        f"/projects/{project_id}/model-config/test-generation",
        json={"provider": "openai_compatible", "base_url": BASE_URL, "model": MODEL_ID},
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == COST_BUDGET_EXCEEDED
    assert provider.calls == 0
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["attempts"] == []


def _tidal_echo_unknown_embedding_fixture(tmp_path: Path, monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    master_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    workspace = tmp_path / "tidal-echo"
    workspace.mkdir()
    with factory() as db:
        project = Project(name="Tidal Echo embedding gate fixture")
        db.add(project)
        db.flush()
        character = Character(project_id=project.id, name="Test character")
        db.add(character)
        db.flush()
        memory = CharacterMemory(
            character_id=character.id,
            content="Synthetic isolated embedding fixture",
            importance=1,
            emotional_weight=0,
            distortion={},
        )
        db.add(memory)
        db.add(ProjectModelConfig(
            project_id=project.id,
            provider="openai_compatible",
            base_url=BASE_URL,
            single_model_mode=True,
            shared_model=MODEL_ID,
            embedding_enabled=True,
            embedding_use_main_connection=True,
            embedding_model=MODEL_ID,
            embedding_dimension=2,
            memory_retrieval_mode=MemoryRetrievalMode.HYBRID_RRF,
            max_retries=0,
        ))
        db.add(ProjectProviderCredential(
            project_id=project.id,
            purpose=ProviderCredentialPurpose.GENERATION,
            secret_ciphertext=CredentialVault(master_key).encrypt("synthetic-key-for-test"),
            secret_fingerprint="synthetic-fingerprint-for-test",
            secret_hint="....test",
        ))
        db.commit()
        project_id = project.id

    (workspace / "workspace-summary.json").write_text(
        json.dumps({"workspace": str(workspace), "project_id": project_id}),
        encoding="utf-8",
    )
    (workspace / "provider-call-ledger.json").write_text(json.dumps({
        "schema_version": 1,
        "project_id": project_id,
        "historical_calls": [],
        "attempts": [],
        "capability_calls": [],
    }), encoding="utf-8")
    configure_additional_spend_limit(
        workspace,
        project_id=project_id,
        additional_limit_cny=20,
        model_id=MODEL_ID,
        base_url=BASE_URL,
        previously_reported_spend_cny=0,
        price_schedule={
            "source_url": "https://tokenrhythm.studio/api/v3/model-price-schedules",
            "as_of": datetime.now(timezone.utc).isoformat(),
            "version": 3,
            "model_id": MODEL_ID,
            "currency": "CNY",
            "billing_unit": 1_000_000,
            "peak_input_price_cny_per_million": 2,
            "peak_output_price_cny_per_million": 8,
            "peak_cache_read_price_cny_per_million": 0.04,
        },
    )
    call = start_capability_call(
        workspace,
        project_id=project_id,
        capability_id="unknown_usage_fixture",
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        provider_retry_limit=0,
        prompt_fingerprint="synthetic-fingerprint",
        estimated_input_tokens=8,
        max_output_tokens=8,
    )
    finish_capability_call(
        workspace,
        project_id=project_id,
        call_id=call["call_id"],
        status="FAILED",
        provider_calls=1,
        usage={"usage_status": "UNKNOWN", "unknown_usage_calls": 1},
        elapsed_ms=1,
        request_id="synthetic-unknown-usage",
        failure_code="MODEL_TIMEOUT",
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.delenv("LITERARY_EXPERIMENT_ROOT", raising=False)
    monkeypatch.setattr(api_module, "SessionLocal", factory)
    return workspace, project_id


class _FakeEmbeddingProvider:
    name = "openai_compatible"
    base_url = BASE_URL

    def __init__(self):
        self.calls = 0

    def embed(self, inputs, model):
        from app.embeddings import EmbeddingResult
        self.calls += 1
        return EmbeddingResult([[1.0, 0.0] for _ in inputs], self.name, model, 2, 1)


def test_tidal_echo_embedding_test_is_blocked_by_unknown_usage(tmp_path: Path, monkeypatch):
    workspace, project_id = _tidal_echo_unknown_embedding_fixture(tmp_path, monkeypatch)
    provider = _FakeEmbeddingProvider()
    monkeypatch.setattr(api_module, "OpenAICompatibleEmbeddingProvider", lambda *_args, **_kwargs: provider)

    response = TestClient(app).post(
        f"/projects/{project_id}/model-config/test-embedding",
        json={"provider": "openai_compatible", "base_url": BASE_URL, "model": MODEL_ID, "dimension": 2, "api_key": "synthetic-key-for-test"},
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == COST_BUDGET_EXCEEDED
    assert provider.calls == 0
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["additional_spend_control"]["status"] == "USAGE_UNKNOWN"
    assert len(saved["capability_calls"]) == 1


@pytest.mark.parametrize("endpoint", ["index-missing", "rebuild"])
def test_tidal_echo_memory_embedding_index_routes_are_blocked_by_unknown_usage(tmp_path: Path, monkeypatch, endpoint):
    workspace, project_id = _tidal_echo_unknown_embedding_fixture(tmp_path, monkeypatch)
    provider = _FakeEmbeddingProvider()
    monkeypatch.setattr("app.embeddings.OpenAICompatibleEmbeddingProvider", lambda *_args, **_kwargs: provider)

    response = TestClient(app).post(f"/projects/{project_id}/memory-embeddings/{endpoint}")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == COST_BUDGET_EXCEEDED
    assert provider.calls == 0
    saved = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert saved["additional_spend_control"]["status"] == "USAGE_UNKNOWN"
    assert len(saved["capability_calls"]) == 1


def test_tidal_echo_embedding_recorder_blocks_before_provider_call(tmp_path: Path, monkeypatch):
    workspace, project_id = _tidal_echo_unknown_embedding_fixture(tmp_path, monkeypatch)
    provider = _FakeEmbeddingProvider()
    recorder = wrap_tidal_echo_embedding_provider(provider, project_id)
    wrapped_again = wrap_tidal_echo_embedding_provider(recorder, project_id)

    with pytest.raises(ModelProviderError) as blocked:
        wrapped_again.embed(["synthetic isolated input"], MODEL_ID)

    assert wrapped_again is recorder
    assert isinstance(recorder, TidalEchoEmbeddingProviderRecorder)
    assert blocked.value.code == COST_BUDGET_EXCEEDED
    assert blocked.value.accounted_calls == 0
    assert provider.calls == 0
