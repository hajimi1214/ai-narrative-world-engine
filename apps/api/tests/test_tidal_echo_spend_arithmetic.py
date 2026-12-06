"""Synthetic checks for retry accounting and preflight reservation release."""

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from app.ai.errors import MODEL_RATE_LIMITED, ModelProviderError
from app.ai.provider import ModelResult, classify_usage
import app.tidal_echo_connection as connection


PROJECT_ID = "synthetic-project"
MODEL_ID = "synthetic-model"
BASE_URL = "https://synthetic.example/v1"
USAGE = {"prompt_tokens": 120, "completion_tokens": 80, "total_tokens": 200}


@pytest.fixture
def spend_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "synthetic-spend"
    workspace.mkdir()
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps({"schema_version": 1, "project_id": PROJECT_ID, "attempts": []}),
        encoding="utf-8",
    )
    connection.configure_additional_spend_limit(
        workspace,
        project_id=PROJECT_ID,
        additional_limit_cny=20,
        model_id=MODEL_ID,
        base_url=BASE_URL,
        price_schedule={
            "source_url": "https://synthetic.example/prices",
            "as_of": datetime.now(timezone.utc).isoformat(),
            "version": 1,
            "model_id": MODEL_ID,
            "currency": "CNY",
            "billing_unit": 1_000_000,
            "peak_input_price_cny_per_million": 2,
            "peak_output_price_cny_per_million": 8,
        },
    )
    return workspace


@pytest.mark.parametrize("attempts", [1, 2, 3])
@pytest.mark.parametrize("streaming", [False, True])
def test_retry_last_response_usage_is_not_multiplied_into_confirmed_spend(
    spend_workspace: Path, monkeypatch, attempts: int, streaming: bool,
):
    cost_calls = []
    original_cost = connection._usage_cost_micros

    def observed_cost(usage, provider_calls, control):
        cost_calls.append(provider_calls)
        return original_cost(usage, provider_calls, control)

    monkeypatch.setattr(connection, "_usage_cost_micros", observed_cost)

    class RetryResultProvider:
        name = "openai_compatible"
        max_retries = attempts - 1
        base_url = BASE_URL
        generation_options = {"max_tokens": 128}

        def generate(self, messages, model):
            return ModelResult(
                content="synthetic response",
                latency_ms=1,
                request_id="synthetic-final-attempt",
                provider=self.name,
                model=model,
                usage=USAGE,
                attempts=attempts,
            )

        def generate_stream(self, messages, model, on_delta):
            result = self.generate(messages, model)
            on_delta(result.content)
            return result

    recorder = connection.TidalEchoProviderRecorder(
        RetryResultProvider(), spend_workspace, PROJECT_ID,
    )
    messages = [{"role": "user", "content": "synthetic prompt"}]
    if streaming:
        recorder.generate_stream(messages, MODEL_ID, lambda _delta: None)
    else:
        recorder.generate(messages, MODEL_ID)

    saved = json.loads((spend_workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call = saved["capability_calls"][0]
    control = saved["additional_spend_control"]
    assert call["provider_calls"] == attempts
    assert call["usage"]["total_tokens"] == USAGE["total_tokens"]
    assert control["additional_limit_micros"] == 20_000_000
    if attempts == 1:
        assert cost_calls == [1]
        assert call["usage"]["usage_status"] == "CONFIRMED"
        assert call["estimated_cost_micros"] == 880
        assert control["estimated_spend_micros"] == 880
        assert control["reserved_spend_micros"] == 0
    else:
        assert cost_calls == []
        assert call["usage"]["usage_status"] == "UNKNOWN"
        assert call["usage"]["unknown_usage_calls"] == attempts - 1
        assert call["estimated_cost_micros"] is None
        assert control["estimated_spend_micros"] == 0
        assert control["reserved_spend_micros"] == call["cost_reservation_micros"]
        assert control["status"] == "USAGE_UNKNOWN"


@pytest.mark.parametrize("existing_unknown", [False, True])
@pytest.mark.parametrize("streaming", [False, True])
def test_zero_accounted_calls_releases_only_its_own_reservation(
    spend_workspace: Path, existing_unknown: bool, streaming: bool,
):
    unknown_reserve = 0
    if existing_unknown:
        unknown_call = connection.start_capability_call(
            spend_workspace,
            project_id=PROJECT_ID,
            capability_id="synthetic-unknown",
            provider="openai_compatible",
            base_url=BASE_URL,
            model=MODEL_ID,
            provider_retry_limit=0,
            prompt_fingerprint="synthetic-unknown-prompt",
            estimated_input_tokens=50,
            max_output_tokens=128,
        )
        connection.finish_capability_call(
            spend_workspace,
            project_id=PROJECT_ID,
            call_id=unknown_call["call_id"],
            status="FAILED",
            provider_calls=1,
            usage=classify_usage({}, 1),
            elapsed_ms=1,
            request_id=None,
        )
        connection.authorize_usage_unknown_continuation(
            spend_workspace,
            project_id=PROJECT_ID,
            authorization_reference="synthetic existing-limit continuation",
        )
        unknown_reserve = unknown_call["cost_reservation_micros"]

    class PreflightBlockedProvider:
        name = "openai_compatible"
        max_retries = 2
        base_url = BASE_URL
        generation_options = {"max_tokens": 128}

        def generate(self, messages, model):
            raise ModelProviderError(MODEL_RATE_LIMITED, accounted_calls=0, usage=USAGE)

        def generate_stream(self, messages, model, on_delta):
            return self.generate(messages, model)

    recorder = connection.TidalEchoProviderRecorder(
        PreflightBlockedProvider(), spend_workspace, PROJECT_ID,
    )
    messages = [{"role": "user", "content": "synthetic preflight prompt"}]
    with pytest.raises(ModelProviderError) as blocked:
        if streaming:
            recorder.generate_stream(messages, MODEL_ID, lambda _delta: None)
        else:
            recorder.generate(messages, MODEL_ID)
    assert blocked.value.accounted_calls == 0

    saved = json.loads((spend_workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    call = saved["capability_calls"][-1]
    control = saved["additional_spend_control"]
    assert call["cost_reservation_micros"] > 0
    assert call["provider_calls"] == 0
    assert call["usage"] == classify_usage({}, 0)
    assert call["estimated_cost_status"] == "NOT_SENT"
    assert call["estimated_cost_micros"] == 0
    assert control["estimated_spend_micros"] == 0
    assert control["reserved_spend_micros"] == unknown_reserve
    assert control["status"] == ("USAGE_UNKNOWN" if existing_unknown else "ACTIVE")
    assert control["additional_limit_micros"] == 20_000_000


def test_zero_accounted_connection_attempt_releases_its_reservation(spend_workspace: Path):
    attempt = connection.reserve_connection_attempt(
        spend_workspace,
        project_id=PROJECT_ID,
        provider="openai_compatible",
        base_url=BASE_URL,
        model=MODEL_ID,
        credential_fingerprint="synthetic-credential-fingerprint",
        estimated_input_tokens=50,
        max_output_tokens=64,
    )
    assert attempt["cost_reservation_micros"] > 0
    finished = connection.finish_connection_attempt(
        spend_workspace,
        project_id=PROJECT_ID,
        attempt_number=attempt["attempt_number"],
        status="FAILED",
        provider_calls=0,
        usage=classify_usage(USAGE, 0),
        elapsed_ms=1,
        request_id=None,
        error_code=MODEL_RATE_LIMITED,
    )
    saved = json.loads((spend_workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    assert finished["estimated_cost_micros"] == 0
    assert finished["estimated_cost_status"] == "NOT_SENT"
    assert saved["additional_spend_control"]["estimated_spend_micros"] == 0
    assert saved["additional_spend_control"]["reserved_spend_micros"] == 0
    assert saved["additional_spend_control"]["status"] == "ACTIVE"
