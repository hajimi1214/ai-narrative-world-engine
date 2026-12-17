"""Private ledger for real-model connection checks in the Tidal Echo run."""
from __future__ import annotations

from copy import deepcopy
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import math
import os
import re
from pathlib import Path
import tempfile
import time
import traceback
from typing import Any
from uuid import uuid4
from decimal import Decimal, InvalidOperation

from .literary_experiment_runner import _exclusive_file_lock


MAX_ADDITIONAL_SPEND_CNY = Decimal("20.00")
MAX_AMENDED_ADDITIONAL_SPEND_CNY = Decimal("30.00")
USAGE_UNKNOWN_CONTINUATION_SCOPE = "KEEP_UNKNOWN_USAGE_RESERVED_AND_ALLOW_REQUESTS_ONLY_WITHIN_EXISTING_LIMIT"
DEFAULT_OUTPUT_TOKEN_CAP = 32768
INPUT_TOKEN_ESTIMATE_MARGIN_BASIS_POINTS = 15000


class TidalEchoProviderRecorder:
    """Record every real provider result and failure in the private Tidal Echo ledger."""

    def __init__(self, provider, workspace: Path, project_id: str):
        self.provider = provider
        self.workspace = workspace.resolve()
        self.project_id = project_id
        self.name = getattr(provider, "name", "openai_compatible")
        self.max_retries = getattr(provider, "max_retries", 0)
        self.output_limit_error = None
        try:
            self.max_output_tokens = enforce_tidal_echo_output_limit(provider)
        except ValueError as exc:
            self.max_output_tokens = None
            self.output_limit_error = str(exc)

    def __getattr__(self, name: str):
        return getattr(self.provider, name)

    def configure_generation_options(self, **options: Any) -> None:
        requested_max_tokens = options.get("max_tokens")
        if requested_max_tokens is not None:
            try:
                requested_max_tokens = int(requested_max_tokens)
            except (TypeError, ValueError) as exc:
                raise ValueError("TIDAL_ECHO_OUTPUT_CAP_INVALID") from exc
            if requested_max_tokens <= 0 or requested_max_tokens > DEFAULT_OUTPUT_TOKEN_CAP:
                raise ValueError("TIDAL_ECHO_OUTPUT_CAP_INVALID")
            current_max_tokens = self.max_output_tokens or DEFAULT_OUTPUT_TOKEN_CAP
            self.max_output_tokens = min(current_max_tokens, requested_max_tokens)
            options["max_tokens"] = self.max_output_tokens
        self.provider.configure_generation_options(**options)

    def _reserve(self, messages, model):
        if self.output_limit_error:
            raise ValueError(self.output_limit_error)
        call_id = f"model-call-{uuid4().hex}"
        prompt_fingerprint = hashlib.sha256(
            json.dumps(messages, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        return start_capability_call(
            self.workspace,
            project_id=self.project_id,
            capability_id=call_id,
            provider=self.name,
            base_url=getattr(self.provider, "base_url", None),
            model=model,
            provider_retry_limit=self.max_retries,
            prompt_fingerprint=prompt_fingerprint,
            estimated_input_tokens=_estimate_prompt_tokens(messages),
            max_output_tokens=self.max_output_tokens,
        )

    def generate(self, messages, model):
        from .ai.errors import ModelProviderError
        from .ai.provider import classify_usage

        try:
            call = self._reserve(messages, model)
        except ValueError as exc:
            if str(exc).startswith((
                "TIDAL_ECHO_SPEND_",
                "TIDAL_ECHO_ADDITIONAL_SPEND_",
                "TIDAL_ECHO_OUTPUT_CAP_",
                "TIDAL_ECHO_PRICE_SCHEDULE_",
            )):
                from .ai.errors import COST_BUDGET_EXCEEDED

                raise ModelProviderError(
                    COST_BUDGET_EXCEEDED,
                    str(exc),
                    accounted_calls=0,
                ) from exc
            raise
        started = time.perf_counter()
        try:
            result = self.provider.generate(messages, model)
        except ModelProviderError as exc:
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=exc.accounted_calls,
                usage=classify_usage(exc.usage, exc.accounted_calls),
                elapsed_ms=exc.latency_ms if exc.latency_ms is not None else int((time.perf_counter() - started) * 1000),
                request_id=exc.request_id,
                failure_code=exc.code,
                upstream_status=exc.upstream_status,
                provider_error_code=exc.provider_error_code,
                provider_error_type=exc.provider_error_type,
                provider_error_message=exc.provider_error_message,
            )
            raise
        except Exception as exc:
            # InvalidURL, decoding errors, and other unexpected transport
            # failures are still completed provider attempts. Leaving the
            # reserved call IN_FLIGHT would block the novel worker after the
            # original request had already failed.
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=1,
                usage=classify_usage({}, 1),
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                request_id=None,
                failure_code="UNEXPECTED_PROVIDER_EXCEPTION",
                provider_error_type=type(exc).__name__,
                provider_exception_frames=_safe_exception_frames(exc),
            )
            raise
        finish_capability_call(
            self.workspace,
            project_id=self.project_id,
            call_id=call["call_id"],
            status="SUCCEEDED",
            provider_calls=result.attempts,
            usage=classify_usage(result.usage, result.attempts),
            elapsed_ms=result.latency_ms,
            request_id=result.request_id,
            response_text=result.content,
            reported_model=getattr(result, "reported_model", None),
        )
        return result

    def generate_stream(self, messages, model, on_delta):
        from .ai.errors import ModelProviderError
        from .ai.provider import classify_usage

        try:
            call = self._reserve(messages, model)
        except ValueError as exc:
            if str(exc).startswith((
                "TIDAL_ECHO_SPEND_",
                "TIDAL_ECHO_ADDITIONAL_SPEND_",
                "TIDAL_ECHO_OUTPUT_CAP_",
                "TIDAL_ECHO_PRICE_SCHEDULE_",
            )):
                from .ai.errors import COST_BUDGET_EXCEEDED

                raise ModelProviderError(
                    COST_BUDGET_EXCEEDED,
                    str(exc),
                    accounted_calls=0,
                ) from exc
            raise
        started = time.perf_counter()
        try:
            result = self.provider.generate_stream(messages, model, on_delta)
        except ModelProviderError as exc:
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=exc.accounted_calls,
                usage=classify_usage(exc.usage, exc.accounted_calls),
                elapsed_ms=exc.latency_ms if exc.latency_ms is not None else int((time.perf_counter() - started) * 1000),
                request_id=exc.request_id,
                failure_code=exc.code,
                upstream_status=exc.upstream_status,
                provider_error_code=exc.provider_error_code,
                provider_error_type=exc.provider_error_type,
                provider_error_message=exc.provider_error_message,
            )
            raise
        except Exception as exc:
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=1,
                usage=classify_usage({}, 1),
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                request_id=None,
                failure_code="UNEXPECTED_PROVIDER_EXCEPTION",
                provider_error_type=type(exc).__name__,
                provider_exception_frames=_safe_exception_frames(exc),
            )
            raise
        finish_capability_call(
            self.workspace,
            project_id=self.project_id,
            call_id=call["call_id"],
            status="SUCCEEDED",
            provider_calls=result.attempts,
            usage=classify_usage(result.usage, result.attempts),
            elapsed_ms=result.latency_ms,
            request_id=result.request_id,
            response_text=result.content,
            reported_model=getattr(result, "reported_model", None),
        )
        return result


class TidalEchoEmbeddingProviderRecorder:
    """Record and budget embedding calls through the Tidal Echo ledger."""

    def __init__(self, provider, workspace: Path, project_id: str):
        self.provider = provider
        self.workspace = workspace.resolve()
        self.project_id = project_id
        self.name = getattr(provider, "name", "openai_compatible")
        self.base_url = getattr(provider, "base_url", None)

    def __getattr__(self, name: str):
        return getattr(self.provider, name)

    def embed(self, inputs: list[str], model: str):
        from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError
        from .ai.provider import classify_usage

        messages = [{"role": "user", "content": content} for content in inputs]
        capability_id = f"embedding-{uuid4().hex}"
        prompt_fingerprint = hashlib.sha256(
            json.dumps(messages, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        try:
            call = start_capability_call(
                self.workspace,
                project_id=self.project_id,
                capability_id=capability_id,
                provider=self.name,
                base_url=self.base_url,
                model=model,
                provider_retry_limit=0,
                prompt_fingerprint=prompt_fingerprint,
                estimated_input_tokens=_estimate_prompt_tokens(messages),
                max_output_tokens=1,
            )
        except ValueError as exc:
            raise ModelProviderError(
                COST_BUDGET_EXCEEDED,
                str(exc),
                accounted_calls=0,
            ) from exc

        started = time.perf_counter()
        try:
            result = self.provider.embed(inputs, model)
        except ModelProviderError as exc:
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=exc.accounted_calls,
                usage=classify_usage(exc.usage, exc.accounted_calls),
                elapsed_ms=exc.latency_ms if exc.latency_ms is not None else int((time.perf_counter() - started) * 1000),
                request_id=exc.request_id,
                failure_code=exc.code,
                upstream_status=exc.upstream_status,
                provider_error_code=exc.provider_error_code,
                provider_error_type=exc.provider_error_type,
                provider_error_message=exc.provider_error_message,
            )
            raise
        except Exception as exc:
            finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=1,
                usage=classify_usage({}, 1),
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                request_id=None,
                failure_code="UNEXPECTED_EMBEDDING_PROVIDER_EXCEPTION",
                provider_error_type=type(exc).__name__,
                provider_exception_frames=_safe_exception_frames(exc),
            )
            raise

        finish_capability_call(
            self.workspace,
            project_id=self.project_id,
            call_id=call["call_id"],
            status="SUCCEEDED",
            provider_calls=1,
            usage=classify_usage(getattr(result, "usage", None), 1),
            elapsed_ms=result.latency_ms,
            request_id=result.request_id,
        )
        return result


def assert_tidal_echo_spend_active(project_id: str) -> tuple[Path, str] | None:
    """Fail clearly before embedding work when the Tidal Echo budget is paused."""
    workspace_value = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    if not workspace_value:
        return None
    from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

    workspace = Path(workspace_value).resolve()
    try:
        summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
        if summary.get("project_id") != project_id:
            raise ValueError("TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH")
        path = workspace / "provider-call-ledger.json"
        with _exclusive_file_lock(workspace / ".provider-call-ledger.lock"):
            record = _read(path, project_id)
            if not isinstance(record, dict):
                return result
            control = record.get("additional_spend_control")
            if not isinstance(control, dict) or not _spend_control_allows_requests(control):
                raise ModelProviderError(
                    COST_BUDGET_EXCEEDED,
                    "TIDAL_ECHO_SPEND_RECONCILIATION_REQUIRED",
                    accounted_calls=0,
                )
        return workspace, project_id
    except ModelProviderError:
        raise
    except (OSError, KeyError, json.JSONDecodeError, ValueError) as exc:
        raise ModelProviderError(
            COST_BUDGET_EXCEEDED,
            str(exc) if str(exc).startswith("TIDAL_ECHO_") else "TIDAL_ECHO_SPEND_LEDGER_CONFIG_INVALID",
            accounted_calls=0,
        ) from exc


def wrap_tidal_echo_embedding_provider(provider, project_id: str | None = None):
    """Apply the private ledger gate to embedding providers in the Tidal Echo workspace."""
    workspace_value = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    if not workspace_value:
        return provider
    workspace = Path(workspace_value).resolve()
    try:
        summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
        workspace_project_id = summary["project_id"]
    except (OSError, KeyError, json.JSONDecodeError) as exc:
        from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

        raise ModelProviderError(
            COST_BUDGET_EXCEEDED,
            "TIDAL_ECHO_SPEND_LEDGER_CONFIG_INVALID",
            accounted_calls=0,
        ) from exc
    if isinstance(provider, TidalEchoEmbeddingProviderRecorder):
        if provider.workspace != workspace or provider.project_id != workspace_project_id:
            from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

            raise ModelProviderError(
                COST_BUDGET_EXCEEDED,
                "TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH",
                accounted_calls=0,
            )
        if project_id is not None and project_id != provider.project_id:
            from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

            raise ModelProviderError(
                COST_BUDGET_EXCEEDED,
                "TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH",
                accounted_calls=0,
            )
        return provider
    if project_id is not None and project_id != workspace_project_id:
        from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

        raise ModelProviderError(
            COST_BUDGET_EXCEEDED,
            "TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH",
            accounted_calls=0,
        )
    return TidalEchoEmbeddingProviderRecorder(provider, workspace, project_id or workspace_project_id)

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _safe_exception_frames(exc: BaseException) -> list[dict[str, Any]]:
    return [
        {
            "file": Path(frame.filename).name[:160],
            "function": frame.name[:120],
            "line": int(frame.lineno),
        }
        for frame in traceback.extract_tb(exc.__traceback__)[-8:]
    ]


def _read(path: Path, project_id: str) -> dict[str, Any]:
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("project_id") != project_id:
        raise ValueError("TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH")
    return record


@contextmanager
def _existing_provider_ledger_lock(lock_path: Path):
    """Lock an existing Recorder lock file without creating or modifying it."""
    if not lock_path.is_file():
        raise ValueError("TIDAL_ECHO_SPEND_SUMMARY_LOCK_UNAVAILABLE")
    descriptor = None
    unlock = None
    try:
        descriptor = os.open(lock_path, os.O_RDWR if os.name == "nt" else os.O_RDONLY)
        if os.name == "nt":
            import msvcrt

            # Recorder writes a single lock byte during initialization. A zero-byte
            # file is not safe to initialize from this strictly read-only endpoint.
            if os.fstat(descriptor).st_size < 1:
                raise ValueError("TIDAL_ECHO_SPEND_SUMMARY_LOCK_UNAVAILABLE")
            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            unlock = lambda: msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            unlock = lambda: fcntl.flock(descriptor, fcntl.LOCK_UN)
        yield
    except OSError as exc:
        raise ValueError("TIDAL_ECHO_SPEND_SUMMARY_LOCK_UNAVAILABLE") from exc
    finally:
        if unlock:
            try:
                unlock()
            except OSError:
                pass
        if descriptor is not None:
            os.close(descriptor)


def _unavailable_spend_summary(reason_code: str, *, control_status: str = "UNAVAILABLE") -> dict[str, Any]:
    return {
        "schema_version": "tidal-echo-spend-summary.v1",
        "available": False,
        "reason_code": reason_code,
        "read_at": _now(),
        "currency": "CNY",
        "control_status": control_status,
        "limit_cny": None,
        "estimated_spend_cny": None,
        "reserved_spend_cny": None,
        "remaining_cny": None,
        "unknown_usage_reservation_held": False,
        "unknown_usage_calls": 0,
        "in_flight_call_count": 0,
        "previous_spend_reconciled": False,
        "provider_account_limit_changed": False,
        "price_schedule_as_of": None,
        "price_schedule_fresh": False,
        "cost_basis": None,
        "provider_billed_cost_status": "UNKNOWN",
        "token_usage_summary": _token_usage_summary([], 0, 0, source_available=False),
        "semantics": "本地峰值费率估算与未知用量预留不等同于供应商账单；读取摘要不会授权或预留后续请求。",
    }


def _token_usage_summary(
    calls: list[Any],
    unknown_usage_calls: int,
    in_flight_count: int,
    *,
    source_available: bool = True,
) -> dict[str, Any]:
    """Aggregate only token counters already persisted by the Recorder."""
    totals = {field: 0 for field in ("prompt_tokens", "completion_tokens", "total_tokens")}
    usage_records = 0
    incomplete_usage = False
    for call in calls:
        if not isinstance(call, dict):
            incomplete_usage = True
            continue
        call_status = call.get("status")
        usage = call.get("usage")
        provider_calls = call.get("provider_calls")
        usage_status = usage.get("usage_status") if isinstance(usage, dict) else None

        # A Recorder row with no provider call and an explicit NOT_SENT result
        # is a real zero-call outcome. It contributes no usage and does not
        # make the whole report unknown. Every other missing or ambiguous row
        # represents a request whose usage cannot be proven complete.
        not_sent = usage_status == "NOT_SENT" and type(provider_calls) is int and provider_calls == 0
        if call_status == "IN_FLIGHT":
            incomplete_usage = True
        if not_sent:
            if call_status not in {"SUCCEEDED", "FAILED"}:
                incomplete_usage = True
            continue

        if not isinstance(usage, dict):
            incomplete_usage = True
            continue
        usage_records += 1
        for field in totals:
            value = usage.get(field)
            if type(value) is int and value >= 0:
                totals[field] += value

        unknown_value = usage.get("unknown_usage_calls")
        has_valid_unknown_count = type(unknown_value) is int and unknown_value >= 0
        counters_complete = all(
            type(usage.get(field)) is int and usage[field] >= 0
            for field in totals
        )
        if (
            call_status not in {"SUCCEEDED", "FAILED"}
            or type(provider_calls) is not int
            or provider_calls < 0
            or not has_valid_unknown_count
            or usage_status not in {"CONFIRMED", "UNKNOWN", "NOT_SENT"}
        ):
            incomplete_usage = True
        elif usage_status == "CONFIRMED":
            # classify_usage emits CONFIRMED only for one provider call with
            # all counters present. Keep malformed hand-written/legacy rows
            # from being presented as a complete total.
            if provider_calls != 1 or unknown_value != 0 or not counters_complete:
                incomplete_usage = True
        elif usage_status == "UNKNOWN":
            incomplete_usage = True
        elif provider_calls != 0:
            incomplete_usage = True

    completeness = (
        "UNKNOWN" if not source_available or incomplete_usage or unknown_usage_calls > 0 or in_flight_count > 0
        else "CONFIRMED" if usage_records > 0
        else "NOT_RECORDED"
    )
    return {
        **totals,
        "usage_records": usage_records,
        "unknown_usage_calls": unknown_usage_calls,
        "completeness": completeness,
        "scope": "recorder_reported_known_recorded_subtotal_only",
        "semantics": "仅累计 Recorder 已记录的提供商回报 token 字段；完整性为 UNKNOWN 时，数值是部分记录小计，不代表完整总量。",
    }


def _valid_price_schedule(control: dict[str, Any], schedule: Any) -> tuple[str | None, bool]:
    if not isinstance(schedule, dict):
        return None, False
    as_of = schedule.get("as_of") if isinstance(schedule.get("as_of"), str) else None
    try:
        timestamp = datetime.fromisoformat(str(schedule["as_of"]).replace("Z", "+00:00"))
        age_seconds = (datetime.now(timezone.utc) - timestamp).total_seconds()
        fresh = (
            timestamp.tzinfo is not None
            and 0 <= age_seconds <= 7 * 24 * 60 * 60
            and schedule.get("model_id", control.get("model_id")) == control.get("model_id")
            and schedule.get("currency") == "CNY"
            and type(schedule.get("billing_unit")) is int
            and schedule["billing_unit"] == 1_000_000
            and all(
                type(schedule.get(field)) in {int, float}
                and math.isfinite(schedule[field])
                and schedule[field] > 0
                for field in ("peak_input_price_cny_per_million", "peak_output_price_cny_per_million")
            )
        )
        return as_of, bool(fresh)
    except (KeyError, TypeError, ValueError, OverflowError):
        return as_of, False


def read_additional_spend_summary(workspace: Path | None, project_id: str) -> dict[str, Any]:
    """Return a safe, strictly read-only summary of the Tidal Echo Recorder gate."""
    if workspace is None:
        return _unavailable_spend_summary("WORKSPACE_NOT_CONFIGURED")

    try:
        root = Path(workspace).resolve()
        lock_path = root / ".provider-call-ledger.lock"
        ledger_path = root / "provider-call-ledger.json"
        summary_path = root / "workspace-summary.json"
        with _existing_provider_ledger_lock(lock_path):
            workspace_summary = json.loads(summary_path.read_text(encoding="utf-8"))
            if not isinstance(workspace_summary, dict) or not isinstance(workspace_summary.get("project_id"), str):
                return _unavailable_spend_summary("WORKSPACE_SUMMARY_INVALID")
            if workspace_summary["project_id"] != project_id:
                raise ValueError("TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH")
            ledger = _read(ledger_path, project_id)
            if not isinstance(ledger, dict):
                return _unavailable_spend_summary("LEDGER_INVALID")
            control = ledger.get("additional_spend_control")
            calls = []
            for key in ("attempts", "capability_calls"):
                if key not in ledger:
                    continue
                rows = ledger[key]
                calls.extend(rows if isinstance(rows, list) else [None])
            in_flight_count = sum(
                isinstance(call, dict) and call.get("status") == "IN_FLIGHT"
                for call in calls
            )
            unknown_usage_calls = sum(
                count
                for call in calls
                if isinstance(call, dict)
                and isinstance(call.get("usage"), dict)
                and type(count := call["usage"].get("unknown_usage_calls")) is int
                and count >= 0
            )
            token_usage_summary = _token_usage_summary(calls, unknown_usage_calls, in_flight_count)
            if control is None:
                result = _unavailable_spend_summary(
                    "SPEND_CONTROL_NOT_CONFIGURED", control_status="UNCONFIGURED",
                )
                result.update({
                    "unknown_usage_calls": unknown_usage_calls,
                    "in_flight_call_count": in_flight_count,
                    "token_usage_summary": token_usage_summary,
                })
                return result
            if not isinstance(control, dict):
                result = _unavailable_spend_summary("SPEND_CONTROL_INVALID")
                result["token_usage_summary"] = token_usage_summary
                return result

            micros = [control.get("additional_limit_micros"), control.get("estimated_spend_micros"), control.get("reserved_spend_micros")]
            if any(type(value) is not int or value < 0 for value in micros):
                result = _unavailable_spend_summary("SPEND_CONTROL_INVALID")
                result["token_usage_summary"] = token_usage_summary
                return result
            limit_micros, estimated_micros, reserved_micros = micros
            price_schedule_as_of, price_schedule_fresh = _valid_price_schedule(control, control.get("price_schedule"))
            control_status = control.get("status")
            if control_status not in {"ACTIVE", "USAGE_UNKNOWN"}:
                result = _unavailable_spend_summary(
                    "SPEND_CONTROL_STATUS_UNSUPPORTED",
                    control_status="UNSUPPORTED",
                )
                result["token_usage_summary"] = token_usage_summary
                return result
            return {
                "schema_version": "tidal-echo-spend-summary.v1",
                "available": True,
                "reason_code": None,
                "read_at": _now(),
                "currency": "CNY",
                "control_status": control_status,
                "limit_cny": limit_micros / 1_000_000,
                "estimated_spend_cny": estimated_micros / 1_000_000,
                "reserved_spend_cny": reserved_micros / 1_000_000,
                "remaining_cny": max(0, limit_micros - estimated_micros - reserved_micros) / 1_000_000,
                "unknown_usage_reservation_held": control_status == "USAGE_UNKNOWN" and reserved_micros > 0,
                "unknown_usage_calls": unknown_usage_calls,
                "in_flight_call_count": in_flight_count,
                "previous_spend_reconciled": control.get("previous_spend_reconciled") is True,
                "provider_account_limit_changed": control.get("provider_account_limit_changed") is True,
                "price_schedule_as_of": price_schedule_as_of,
                "price_schedule_fresh": price_schedule_fresh,
                "cost_basis": (
                    "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE"
                    if control.get("cost_basis") == "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE"
                    else None
                ),
                "provider_billed_cost_status": "UNKNOWN",
                "token_usage_summary": token_usage_summary,
                "semantics": "本地峰值费率估算与未知用量预留不等同于供应商账单；读取摘要不会授权或预留后续请求。",
            }
    except ValueError as exc:
        if str(exc) == "TIDAL_ECHO_CONNECTION_PROJECT_MISMATCH":
            raise
        reason_code = str(exc)
        if reason_code not in {
            "TIDAL_ECHO_SPEND_SUMMARY_LOCK_UNAVAILABLE",
            "EXPERIMENT_LEDGER_LOCKED",
        }:
            reason_code = "LEDGER_UNAVAILABLE"
        return _unavailable_spend_summary(reason_code)
    except (OSError, TypeError, AttributeError, json.JSONDecodeError, UnicodeError):
        return _unavailable_spend_summary("LEDGER_UNAVAILABLE")


def _write_atomic(path: Path, record: dict[str, Any]) -> None:
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as output:
            temporary_path = Path(output.name)
            json.dump(record, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush()
        temporary_path.replace(path)
    finally:
        if temporary_path and temporary_path.exists():
            temporary_path.unlink()


def _to_cny_micros(value: float | int | str) -> int:
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError("TIDAL_ECHO_COST_AMOUNT_INVALID") from exc
    if not amount.is_finite() or amount < 0:
        raise ValueError("TIDAL_ECHO_COST_AMOUNT_INVALID")
    return int((amount * 1_000_000).to_integral_value())


def enforce_tidal_echo_output_limit(provider, maximum: int = DEFAULT_OUTPUT_TOKEN_CAP) -> int:
    options = getattr(provider, "generation_options", None)
    if not isinstance(options, dict):
        raise ValueError("TIDAL_ECHO_OUTPUT_CAP_UNAVAILABLE")

    configured = options.get("max_tokens")
    if configured is None:
        output_limit = maximum
    else:
        try:
            output_limit = min(maximum, int(configured))
        except (TypeError, ValueError) as exc:
            raise ValueError("TIDAL_ECHO_OUTPUT_CAP_INVALID") from exc
        if output_limit <= 0:
            raise ValueError("TIDAL_ECHO_OUTPUT_CAP_INVALID")
    options["max_tokens"] = output_limit
    return output_limit


def _estimate_prompt_tokens(messages: Any) -> int:
    from .character_mind import ContextBudgetController

    estimated = ContextBudgetController.estimate_tokens(messages)
    return max(1, int(estimated))


def _request_cost_reserve_micros(
    input_tokens: int,
    output_tokens: int,
    provider_attempts: int,
    control: dict[str, Any],
) -> int:
    if type(input_tokens) is not int or input_tokens < 0:
        raise ValueError("TIDAL_ECHO_INPUT_TOKEN_ESTIMATE_INVALID")
    if type(output_tokens) is not int or output_tokens <= 0:
        raise ValueError("TIDAL_ECHO_OUTPUT_TOKEN_LIMIT_INVALID")
    attempts = max(1, int(provider_attempts))
    margin = int(control["input_estimate_margin_basis_points"])
    padded_input = (input_tokens * margin + 9_999) // 10_000
    schedule = control["price_schedule"]
    input_rate = int(schedule["peak_input_price_cny_per_million"])
    output_rate = int(schedule["peak_output_price_cny_per_million"])
    return (padded_input * input_rate + output_tokens * output_rate) * attempts


def _usage_cost_micros(
    usage: dict[str, Any],
    provider_calls: int,
    control: dict[str, Any],
) -> int:
    prompt_tokens = int(usage.get("prompt_tokens") or 0)
    completion_tokens = int(usage.get("completion_tokens") or 0)
    schedule = control["price_schedule"]
    input_rate = int(schedule["peak_input_price_cny_per_million"])
    output_rate = int(schedule["peak_output_price_cny_per_million"])
    return (prompt_tokens * input_rate + completion_tokens * output_rate) * max(0, provider_calls)


def _spend_control_allows_requests(control: dict[str, Any]) -> bool:
    status = control.get("status")
    if status == "ACTIVE":
        return True
    authorization = control.get("usage_unknown_continuation_authorization")
    if status != "USAGE_UNKNOWN" or not isinstance(authorization, dict):
        return False
    limit_micros = int(control.get("additional_limit_micros") or 0)
    if int(authorization.get("additional_limit_micros") or 0) != limit_micros:
        return False
    projected_spend = int(control.get("estimated_spend_micros") or 0) + int(
        control.get("reserved_spend_micros") or 0
    )
    return limit_micros > 0 and projected_spend < limit_micros


def preview_capability_reservation(
    workspace: Path,
    *,
    project_id: str,
    provider: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    provider_retry_limit: int | None = None,
    estimated_input_tokens: int | None = None,
    max_output_tokens: int | None = None,
) -> dict[str, Any]:
    """Return a redacted, read-only preview of one request's spend reservation."""
    result: dict[str, Any] = {
        "eligible": False,
        "reason_code": "SPEND_CONTROL_UNAVAILABLE",
        "exact_reservation_available": False,
        "spend_control_status": "UNAVAILABLE",
        "price_schedule_fresh": False,
        "unknown_usage_reservation_held": False,
        "in_flight_call": False,
        "limit_cny": None,
        "estimated_cny": None,
        "reserved_cny": None,
        "remaining_cny": None,
        "request_reserve_cny": None,
    }
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    lock_path = root / ".provider-call-ledger.lock"
    try:
        # On Windows the helper initializes an empty lock file; POSIX flock does not.
        if not lock_path.is_file() or (os.name == "nt" and lock_path.stat().st_size == 0):
            return result
        with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
            record = _read(path, project_id)
            control = record.get("additional_spend_control")
            if not isinstance(control, dict):
                return result

            status = control.get("status")
            result["spend_control_status"] = status if status in {"ACTIVE", "USAGE_UNKNOWN"} else "UNSUPPORTED"
            limit_micros = int(control["additional_limit_micros"])
            estimated_micros = int(control["estimated_spend_micros"])
            reserved_micros = int(control["reserved_spend_micros"])
            if min(limit_micros, estimated_micros, reserved_micros) < 0:
                return result
            result.update({
                "limit_cny": limit_micros / 1_000_000,
                "estimated_cny": estimated_micros / 1_000_000,
                "reserved_cny": reserved_micros / 1_000_000,
                "remaining_cny": max(0, limit_micros - estimated_micros - reserved_micros) / 1_000_000,
                "unknown_usage_reservation_held": status == "USAGE_UNKNOWN" and reserved_micros > 0,
            })

            calls = record.get("attempts", [])
            capability_calls = record.get("capability_calls", [])
            if not isinstance(calls, list) or not isinstance(capability_calls, list):
                return result
            in_flight = any(
                isinstance(call, dict) and call.get("status") == "IN_FLIGHT"
                for call in [*calls, *capability_calls]
            )
            result["in_flight_call"] = in_flight

            schedule = control.get("price_schedule")
            if not isinstance(schedule, dict):
                return result
            try:
                schedule_time = datetime.fromisoformat(str(schedule["as_of"]).replace("Z", "+00:00"))
                age_seconds = (datetime.now(timezone.utc) - schedule_time).total_seconds()
                schedule_fresh = (
                    schedule_time.tzinfo is not None
                    and 0 <= age_seconds <= 7 * 24 * 60 * 60
                    and schedule.get("model_id", control.get("model_id")) == control.get("model_id")
                    and schedule.get("currency") == "CNY"
                    and type(schedule.get("billing_unit")) is int
                    and schedule["billing_unit"] == 1_000_000
                    and all(
                        type(schedule.get(field)) in {int, float}
                        and math.isfinite(schedule[field])
                        and schedule[field] > 0
                        for field in ("peak_input_price_cny_per_million", "peak_output_price_cny_per_million")
                    )
                )
            except (KeyError, TypeError, ValueError, OverflowError):
                schedule_fresh = False
            result["price_schedule_fresh"] = schedule_fresh

            if in_flight:
                result["reason_code"] = "CALL_ALREADY_IN_FLIGHT"
                return result
            if not _spend_control_allows_requests(control):
                result["reason_code"] = "SPEND_RECONCILIATION_REQUIRED"
                return result
            if not schedule_fresh:
                result["reason_code"] = "PRICE_SCHEDULE_STALE"
                return result

            request_values = (
                provider, base_url, model, provider_retry_limit,
                estimated_input_tokens, max_output_tokens,
            )
            if any(value is None for value in request_values):
                result["reason_code"] = "SINGLE_REQUEST_PARAMETERS_REQUIRED"
                return result
            if (
                provider != "openai_compatible"
                or not isinstance(base_url, str)
                or not base_url.strip()
                or not isinstance(model, str)
                or not model.strip()
                or type(provider_retry_limit) is not int
                or provider_retry_limit < 0
                or type(estimated_input_tokens) is not int
                or estimated_input_tokens < 0
                or type(max_output_tokens) is not int
                or max_output_tokens <= 0
            ):
                result["reason_code"] = "SINGLE_REQUEST_PARAMETERS_INVALID"
                return result
            if model != control.get("model_id") or base_url.rstrip("/") != control.get("base_url"):
                result["reason_code"] = "MODEL_ROUTE_MISMATCH"
                return result
            if max_output_tokens > int(control["max_output_tokens_per_call"]):
                result["reason_code"] = "OUTPUT_CAP_EXCEEDED"
                return result

            request_reserve_micros = _request_cost_reserve_micros(
                estimated_input_tokens,
                max_output_tokens,
                provider_retry_limit + 1,
                control,
            )
            result["request_reserve_cny"] = request_reserve_micros / 1_000_000
            if estimated_micros + reserved_micros + request_reserve_micros > limit_micros:
                result["reason_code"] = "ADDITIONAL_LIMIT_REACHED"
                return result
            result.update({"eligible": True, "reason_code": "READY_FOR_SINGLE_REQUEST", "exact_reservation_available": True})
            return result
    except (OSError, KeyError, TypeError, ValueError, OverflowError, AttributeError, json.JSONDecodeError):
        return result


def authorize_usage_unknown_continuation(
    workspace: Path,
    *,
    project_id: str,
    authorization_reference: str,
) -> dict[str, Any]:
    """Record the owner's authorization to proceed while retaining unknown usage."""
    if not isinstance(authorization_reference, str) or not authorization_reference.strip():
        raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_REFERENCE_REQUIRED")
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        control = record.get("additional_spend_control")
        if not isinstance(control, dict) or control.get("status") != "USAGE_UNKNOWN":
            raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_NOT_REQUIRED")
        authorization_id = control.get("authorization_id")
        calls = [*record.get("attempts", []), *record.get("capability_calls", [])]
        unknown_calls = [
            call for call in calls
            if call.get("spend_authorization_id") == authorization_id
            and call.get("status") != "IN_FLIGHT"
            and int(((call.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
            and call.get("actual_billed_cost_micros") is None
            and not call.get("aggregate_billing_reconciliation_id")
        ]
        if not unknown_calls or control.get("reconciliation_call_id") not in {
            call.get("call_id") for call in unknown_calls
        }:
            raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_NO_UNKNOWN_CALL")
        if any(
            call.get("status") == "IN_FLIGHT"
            and call.get("spend_authorization_id") == authorization_id
            for call in calls
        ):
            raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_HAS_IN_FLIGHT_CALL")
        if int(control.get("reserved_spend_micros") or 0) <= 0:
            raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_RESERVE_MISSING")
        limit_micros = int(control.get("additional_limit_micros") or 0)
        projected_spend = int(control.get("estimated_spend_micros") or 0) + int(
            control.get("reserved_spend_micros") or 0
        )
        if limit_micros <= 0 or projected_spend >= limit_micros:
            raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED")
        authorization = {
            "authorized_at": _now(),
            "authorization_reference": authorization_reference.strip()[:160],
            "additional_limit_micros": limit_micros,
            "scope": USAGE_UNKNOWN_CONTINUATION_SCOPE,
        }
        control["usage_unknown_continuation_authorization"] = authorization
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(control)


def increase_additional_spend_limit(
    workspace: Path,
    *,
    project_id: str,
    expected_current_limit_cny: float,
    additional_limit_cny: float,
    authorization_reference: str,
) -> dict[str, Any]:
    """Record an explicitly authorized increase to the local spend gate.

    This operation never edits provider-account limits, releases reservations,
    reconciles unknown usage, or changes the immutable budget identifier.
    """
    if not isinstance(authorization_reference, str) or not authorization_reference.strip():
        raise ValueError("TIDAL_ECHO_SPEND_LIMIT_AUTHORIZATION_REFERENCE_REQUIRED")

    try:
        expected_limit_micros = _to_cny_micros(expected_current_limit_cny)
    except ValueError as exc:
        raise ValueError("TIDAL_ECHO_SPEND_LIMIT_EXPECTED_CURRENT_INVALID") from exc
    try:
        new_limit_micros = _to_cny_micros(additional_limit_cny)
    except ValueError as exc:
        raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID") from exc
    maximum_micros = _to_cny_micros(MAX_AMENDED_ADDITIONAL_SPEND_CNY)
    if new_limit_micros <= 0 or new_limit_micros > maximum_micros:
        raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID")
    if new_limit_micros <= expected_limit_micros:
        raise ValueError("TIDAL_ECHO_SPEND_LIMIT_INCREASE_REQUIRED")

    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        control = record.get("additional_spend_control")
        if not isinstance(control, dict):
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_NOT_CONFIGURED")
        if not isinstance(control.get("authorization_id"), str) or not control["authorization_id"].strip():
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_AUTHORIZATION_ID_REQUIRED")
        if not isinstance(control.get("authorized_at"), str) or not control["authorized_at"].strip():
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_AUTHORIZED_AT_REQUIRED")
        if control.get("provider_account_limit_changed") is not False:
            raise ValueError("TIDAL_ECHO_SPEND_LIMIT_PROVIDER_ACCOUNT_CHANGE_UNSUPPORTED")

        current_limit_micros = int(control.get("additional_limit_micros") or 0)
        if _to_cny_micros(control.get("additional_limit_cny", 0)) != current_limit_micros:
            raise ValueError("TIDAL_ECHO_SPEND_LIMIT_STATE_MISMATCH")
        if current_limit_micros != expected_limit_micros:
            raise ValueError("TIDAL_ECHO_SPEND_LIMIT_CAS_MISMATCH")
        if new_limit_micros <= current_limit_micros:
            raise ValueError("TIDAL_ECHO_SPEND_LIMIT_INCREASE_REQUIRED")

        status = control.get("status")
        if status not in {"ACTIVE", "USAGE_UNKNOWN"}:
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_STATUS_UNSUPPORTED")

        calls = [*record.get("attempts", []), *record.get("capability_calls", [])]
        if any(call.get("status") == "IN_FLIGHT" for call in calls if isinstance(call, dict)):
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_HAS_IN_FLIGHT_CALL")

        projected_spend_micros = (
            int(control.get("estimated_spend_micros") or 0)
            + int(control.get("reserved_spend_micros") or 0)
        )
        if projected_spend_micros >= new_limit_micros:
            raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED")

        continuation_authorization = control.get("usage_unknown_continuation_authorization")
        if status == "USAGE_UNKNOWN":
            if not isinstance(continuation_authorization, dict):
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_REQUIRED")
            for field in ("authorized_at", "authorization_reference", "scope"):
                if not isinstance(continuation_authorization.get(field), str) or not continuation_authorization[field].strip():
                    raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_INCOMPLETE")
            if continuation_authorization["scope"] != USAGE_UNKNOWN_CONTINUATION_SCOPE:
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_SCOPE_INVALID")
            if int(continuation_authorization.get("additional_limit_micros") or 0) != current_limit_micros:
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_LIMIT_MISMATCH")
        elif continuation_authorization is not None:
            if not isinstance(continuation_authorization, dict):
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_INVALID")
            for field in ("authorized_at", "authorization_reference", "scope"):
                if not isinstance(continuation_authorization.get(field), str) or not continuation_authorization[field].strip():
                    raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_INCOMPLETE")
            if continuation_authorization["scope"] != USAGE_UNKNOWN_CONTINUATION_SCOPE:
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_SCOPE_INVALID")
            if int(continuation_authorization.get("additional_limit_micros") or 0) != current_limit_micros:
                raise ValueError("TIDAL_ECHO_USAGE_UNKNOWN_AUTHORIZATION_LIMIT_MISMATCH")

        amendments = control.get("limit_amendments", [])
        if not isinstance(amendments, list):
            raise ValueError("TIDAL_ECHO_SPEND_LIMIT_AMENDMENT_HISTORY_INVALID")
        amended_at = _now()
        amendment_id = f"limit-amendment-{uuid4().hex}"
        reference = authorization_reference.strip()[:160]
        amendment = {
            "amendment_id": amendment_id,
            "authorized_at": amended_at,
            "authorization_reference": reference,
            "previous_limit_micros": current_limit_micros,
            "new_limit_micros": new_limit_micros,
            "increment_micros": new_limit_micros - current_limit_micros,
            "scope": "LOCAL_GATE_ONLY_NO_PROVIDER_ACCOUNT_CHANGE",
        }

        control["additional_limit_micros"] = new_limit_micros
        control["additional_limit_cny"] = new_limit_micros / 1_000_000
        control["limit_amendments"] = [*amendments, amendment]
        if isinstance(continuation_authorization, dict):
            continuation_authorization["additional_limit_micros"] = new_limit_micros
            continuation_authorization["last_limit_amendment_id"] = amendment_id
        record["updated_at"] = amended_at
        _write_atomic(path, record)
        return deepcopy(control)


def configure_additional_spend_limit(
    workspace: Path,
    *,
    project_id: str,
    additional_limit_cny: float,
    model_id: str,
    base_url: str,
    price_schedule: dict[str, Any],
    previously_reported_spend_cny: float = 23.0,
) -> dict[str, Any]:
    """Initialize one additional-spend budget without changing provider account settings."""
    limit_micros = _to_cny_micros(additional_limit_cny)
    maximum_micros = _to_cny_micros(MAX_ADDITIONAL_SPEND_CNY)
    if limit_micros <= 0 or limit_micros > maximum_micros:
        raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_INVALID")
    if not isinstance(price_schedule, dict):
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    if price_schedule.get("model_id") != model_id or price_schedule.get("currency") != "CNY":
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_MODEL_MISMATCH")
    if int(price_schedule.get("billing_unit") or 0) != 1_000_000:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_UNIT_INVALID")
    for field in ("peak_input_price_cny_per_million", "peak_output_price_cny_per_million"):
        if type(price_schedule.get(field)) not in {int, float} or price_schedule[field] <= 0:
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    as_of = price_schedule.get("as_of")
    if not isinstance(as_of, str):
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID")
    try:
        rate_timestamp = datetime.fromisoformat(as_of.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID") from exc
    if rate_timestamp.tzinfo is None:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID")
    if (datetime.now(timezone.utc) - rate_timestamp).total_seconds() > 7 * 24 * 60 * 60:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_STALE")

    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        if record.get("additional_spend_control") is not None:
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_ALREADY_CONFIGURED")
        all_calls = [*(record.get("attempts") or []), *(record.get("capability_calls") or [])]
        if any(item.get("status") == "IN_FLIGHT" for item in all_calls if isinstance(item, dict)):
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_HAS_IN_FLIGHT_CALL")

        total_input = 0
        total_output = 0
        total_tokens = 0
        unknown_calls = 0
        for call in all_calls:
            if not isinstance(call, dict):
                continue
            usage = call.get("usage") or {}
            total_input += int(usage.get("prompt_tokens") or 0)
            total_output += int(usage.get("completion_tokens") or 0)
            total_tokens += int(usage.get("total_tokens") or 0)
            unknown_calls += int(usage.get("unknown_usage_calls") or 0)

        control = {
            "version": 1,
            "authorization_id": f"spend-{uuid4().hex}",
            "authorized_at": _now(),
            "currency": "CNY",
            "additional_limit_cny": limit_micros / 1_000_000,
            "additional_limit_micros": limit_micros,
            "previously_reported_spend_cny": float(previously_reported_spend_cny),
            "previous_spend_reconciled": False,
            "baseline": {
                "recorded_call_rows": len(all_calls),
                "input_tokens": total_input,
                "output_tokens": total_output,
                "total_tokens": total_tokens,
                "unknown_usage_calls": unknown_calls,
            },
            "model_id": model_id,
            "base_url": base_url.rstrip("/"),
            "price_schedule": {
                "source_url": price_schedule.get("source_url"),
                "as_of": as_of,
                "version": price_schedule.get("version"),
                "billing_unit": 1_000_000,
                "currency": "CNY",
                "peak_input_price_cny_per_million": int(price_schedule["peak_input_price_cny_per_million"]),
                "peak_output_price_cny_per_million": int(price_schedule["peak_output_price_cny_per_million"]),
                "peak_cache_read_price_cny_per_million": float(price_schedule.get("peak_cache_read_price_cny_per_million") or 0),
            },
            "peak_rate_guard": True,
            "input_estimate_margin_basis_points": INPUT_TOKEN_ESTIMATE_MARGIN_BASIS_POINTS,
            "max_output_tokens_per_call": DEFAULT_OUTPUT_TOKEN_CAP,
            "estimated_spend_micros": 0,
            "reserved_spend_micros": 0,
            "status": "ACTIVE",
            "cost_basis": "PEAK_PUBLISHED_CNY_RATE_WITH_PADDED_PROMPT_ESTIMATE",
            "provider_account_limit_changed": False,
        }
        record["additional_spend_control"] = control
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(control)


def update_additional_spend_price_schedule(
    workspace: Path,
    *,
    project_id: str,
    price_schedule: dict[str, Any],
) -> dict[str, Any]:
    """Refresh the active public price snapshot without reconciling or changing spend state."""
    if not isinstance(price_schedule, dict):
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    if price_schedule.get("currency") != "CNY":
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_MODEL_MISMATCH")
    if type(price_schedule.get("billing_unit")) is not int or price_schedule["billing_unit"] != 1_000_000:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_UNIT_INVALID")
    source_url = price_schedule.get("source_url")
    if not isinstance(source_url, str) or not source_url.startswith("https://"):
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_SOURCE_INVALID")
    if type(price_schedule.get("version")) is not int or price_schedule["version"] <= 0:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_VERSION_INVALID")
    for field in ("peak_input_price_cny_per_million", "peak_output_price_cny_per_million"):
        if type(price_schedule.get(field)) not in {int, float}:
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
        rate = Decimal(str(price_schedule[field]))
        if not rate.is_finite() or rate <= 0 or rate != rate.to_integral_value():
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    cache_rate = price_schedule.get("peak_cache_read_price_cny_per_million")
    if type(cache_rate) not in {int, float}:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    cache_rate_decimal = Decimal(str(cache_rate))
    if not cache_rate_decimal.is_finite() or cache_rate_decimal < 0:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_INVALID")
    as_of = price_schedule.get("as_of")
    if not isinstance(as_of, str):
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID")
    try:
        rate_timestamp = datetime.fromisoformat(as_of.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID") from exc
    if rate_timestamp.tzinfo is None:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID")
    age_seconds = (datetime.now(timezone.utc) - rate_timestamp).total_seconds()
    if age_seconds < 0:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID")
    if age_seconds > 7 * 24 * 60 * 60:
        raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_STALE")

    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        control = record.get("additional_spend_control")
        if not isinstance(control, dict):
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_NOT_CONFIGURED")
        if price_schedule.get("model_id") != control.get("model_id"):
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_MODEL_MISMATCH")
        current_schedule = control.get("price_schedule")
        if not isinstance(current_schedule, dict) or source_url != current_schedule.get("source_url"):
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_SOURCE_MISMATCH")

        all_calls = [*(record.get("attempts") or []), *(record.get("capability_calls") or [])]
        if any(item.get("status") == "IN_FLIGHT" for item in all_calls if isinstance(item, dict)):
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_HAS_IN_FLIGHT_CALL")

        updated_schedule = {
            "source_url": source_url,
            "as_of": as_of,
            "version": price_schedule["version"],
            "billing_unit": 1_000_000,
            "currency": "CNY",
            "peak_input_price_cny_per_million": int(price_schedule["peak_input_price_cny_per_million"]),
            "peak_output_price_cny_per_million": int(price_schedule["peak_output_price_cny_per_million"]),
            "peak_cache_read_price_cny_per_million": float(
                price_schedule["peak_cache_read_price_cny_per_million"]
            ),
        }
        control["price_schedule"] = updated_schedule
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(updated_schedule)


def _request_fingerprint(
    provider: str,
    base_url: str,
    model: str,
    credential_fingerprint: str | None,
) -> str:
    identity = {
        "provider": provider,
        "base_url": base_url.rstrip("/"),
        "model": model,
        "credential_fingerprint": credential_fingerprint,
    }
    canonical = json.dumps(identity, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def reserve_connection_attempt(
    workspace: Path,
    *,
    project_id: str,
    provider: str,
    base_url: str,
    model: str,
    credential_fingerprint: str | None,
    estimated_input_tokens: int | None = None,
    max_output_tokens: int = 64,
) -> dict[str, Any]:
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    request_fingerprint = _request_fingerprint(provider, base_url, model, credential_fingerprint)
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        attempts = record.setdefault("attempts", [])
        if any(attempt.get("status") == "IN_FLIGHT" for attempt in attempts):
            raise ValueError("TIDAL_ECHO_CONNECTION_ALREADY_RUNNING")
        if any(attempt.get("request_fingerprint") == request_fingerprint for attempt in attempts):
            raise ValueError("TIDAL_ECHO_CONNECTION_CONFIGURATION_ALREADY_TESTED")

        from .ai.errors import COST_BUDGET_EXCEEDED, ModelProviderError

        control = record.get("additional_spend_control")
        if not isinstance(control, dict):
            raise ModelProviderError(
                COST_BUDGET_EXCEEDED,
                "TIDAL_ECHO_SPEND_RECONCILIATION_REQUIRED",
                accounted_calls=0,
            )
        if not _spend_control_allows_requests(control):
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_SPEND_RECONCILIATION_REQUIRED", accounted_calls=0)
        schedule_as_of = control.get("price_schedule", {}).get("as_of")
        try:
            schedule_time = datetime.fromisoformat(str(schedule_as_of).replace("Z", "+00:00"))
        except ValueError as exc:
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID", accounted_calls=0) from exc
        if schedule_time.tzinfo is None or (datetime.now(timezone.utc) - schedule_time).total_seconds() > 7 * 24 * 60 * 60:
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_PRICE_SCHEDULE_STALE", accounted_calls=0)
        if model != control.get("model_id") or base_url.rstrip("/") != control.get("base_url"):
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_SPEND_ROUTE_NOT_PRICED", accounted_calls=0)
        if estimated_input_tokens is None or type(max_output_tokens) is not int or max_output_tokens <= 0:
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_CONNECTION_COST_ESTIMATE_REQUIRED", accounted_calls=0)
        cost_reservation_micros = _request_cost_reserve_micros(
            estimated_input_tokens,
            max_output_tokens,
            1,
            control,
        )
        projected = (
            int(control["estimated_spend_micros"])
            + int(control["reserved_spend_micros"])
            + cost_reservation_micros
        )
        if projected > int(control["additional_limit_micros"]):
            raise ModelProviderError(COST_BUDGET_EXCEEDED, "TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED", accounted_calls=0)

        attempt = {
            "attempt_number": len(attempts) + 1,
            "status": "IN_FLIGHT",
            "started_at": _now(),
            "provider": provider,
            "base_url": base_url,
            "model": model,
            "request_fingerprint": request_fingerprint,
            "provider_internal_retries": 0,
            "provider_calls": None,
            "usage": None,
            "elapsed_ms": None,
            "request_id": None,
            "upstream_status": None,
            "error_code": None,
            "provider_error_code": None,
            "provider_error_type": None,
            "provider_error_message": None,
            "reported_model": None,
            "model_id_status": None,
            "response_text": None,
            "provider_cost_status": "UNKNOWN",
            "spend_authorization_id": control.get("authorization_id") if isinstance(control, dict) else None,
            "estimated_input_tokens": estimated_input_tokens,
            "max_output_tokens": max_output_tokens if isinstance(control, dict) else None,
            "cost_reservation_micros": cost_reservation_micros,
        }
        attempts.append(attempt)
        if isinstance(control, dict):
            control["reserved_spend_micros"] = int(control["reserved_spend_micros"]) + int(cost_reservation_micros or 0)
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(attempt)


def finish_connection_attempt(
    workspace: Path,
    *,
    project_id: str,
    attempt_number: int,
    status: str,
    provider_calls: int,
    usage: dict[str, Any],
    elapsed_ms: int | None,
    request_id: str | None,
    upstream_status: int | None = None,
    error_code: str | None = None,
    provider_error_code: str | None = None,
    provider_error_type: str | None = None,
    provider_error_message: str | None = None,
    reported_model: str | None = None,
    model_id_status: str | None = None,
    response_matches_expected: bool | None = None,
    response_text: str | None = None,
) -> dict[str, Any]:
    if status not in {"SUCCEEDED", "FAILED"} or provider_calls < 0:
        raise ValueError("TIDAL_ECHO_CONNECTION_RESULT_INVALID")
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        attempt = next(
            (item for item in record.get("attempts", []) if item.get("attempt_number") == attempt_number),
            None,
        )
        if not attempt or attempt.get("status") != "IN_FLIGHT":
            raise ValueError("TIDAL_ECHO_CONNECTION_ATTEMPT_NOT_FOUND")
        attempt.update({
            "status": status,
            "finished_at": _now(),
            "provider_calls": provider_calls,
            "usage": usage,
            "elapsed_ms": elapsed_ms,
            "request_id": request_id,
            "upstream_status": upstream_status,
            "error_code": error_code,
            "provider_error_code": provider_error_code,
            "provider_error_type": provider_error_type,
            "provider_error_message": provider_error_message,
            "reported_model": reported_model,
            "model_id_status": model_id_status,
            "response_matches_expected": response_matches_expected,
            "response_text": response_text[:256] if isinstance(response_text, str) else None,
            "provider_cost_status": "UNKNOWN",
        })
        control = record.get("additional_spend_control")
        if isinstance(control, dict) and attempt.get("spend_authorization_id") == control.get("authorization_id"):
            usage_status = usage.get("usage_status", "UNKNOWN")
            unknown_usage_calls = int(usage.get("unknown_usage_calls") or 0)
            reserved_micros = int(attempt.get("cost_reservation_micros") or 0)
            if usage_status == "NOT_SENT" and provider_calls == 0:
                control["reserved_spend_micros"] = max(0, int(control["reserved_spend_micros"]) - reserved_micros)
                attempt["estimated_cost_micros"] = 0
                attempt["estimated_cost_status"] = "NOT_SENT"
            elif usage_status == "CONFIRMED" and unknown_usage_calls == 0:
                actual_estimate_micros = _usage_cost_micros(usage, provider_calls, control)
                control["reserved_spend_micros"] = max(0, int(control["reserved_spend_micros"]) - reserved_micros)
                control["estimated_spend_micros"] = int(control["estimated_spend_micros"]) + actual_estimate_micros
                attempt["estimated_cost_micros"] = actual_estimate_micros
                attempt["estimated_cost_status"] = "PUBLIC_PEAK_RATE"
                if int(control["estimated_spend_micros"]) + int(control["reserved_spend_micros"]) >= int(control["additional_limit_micros"]):
                    control["status"] = "LIMIT_REACHED"
            else:
                control["status"] = "USAGE_UNKNOWN"
                control["reconciliation_call_id"] = f"connection-attempt-{attempt_number}"
                attempt["estimated_cost_micros"] = None
                attempt["estimated_cost_status"] = "RESERVATION_HELD_FOR_UNKNOWN_USAGE"
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(attempt)


def connection_attempt_status(
    workspace: Path,
    *,
    project_id: str,
    provider: str,
    base_url: str,
    model: str,
    credential_fingerprint: str | None,
) -> dict[str, Any]:
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    record = _read(path, project_id)
    attempts = record.get("attempts") or []
    current_fingerprint = _request_fingerprint(provider, base_url, model, credential_fingerprint)
    latest = attempts[-1] if attempts else None
    return {
        "attempt_count": len(attempts),
        "status": latest.get("status") if latest else "NOT_STARTED",
        "can_test_current_configuration": not any(
            attempt.get("request_fingerprint") == current_fingerprint for attempt in attempts
        ) and not any(attempt.get("status") == "IN_FLIGHT" for attempt in attempts),
        "model": latest.get("model") if latest else model,
        "upstream_status": latest.get("upstream_status") if latest else None,
        "error_code": latest.get("error_code") if latest else None,
        "provider_error_code": latest.get("provider_error_code") if latest else None,
        "provider_error_type": latest.get("provider_error_type") if latest else None,
        "provider_error_message": latest.get("provider_error_message") if latest else None,
        "usage_status": (latest.get("usage") or {}).get("usage_status", "NOT_SENT") if latest else "NOT_SENT",
        "elapsed_ms": latest.get("elapsed_ms") if latest else None,
        "request_id": latest.get("request_id") if latest else None,
        "provider_cost_status": latest.get("provider_cost_status", "UNKNOWN") if latest else "UNKNOWN",
        "model_id_status": latest.get("model_id_status") if latest else None,
        "response_matches_expected": latest.get("response_matches_expected") if latest else None,
    }


def start_capability_call(
    workspace: Path,
    *,
    project_id: str,
    capability_id: str,
    provider: str,
    base_url: str | None,
    model: str,
    provider_retry_limit: int,
    prompt_fingerprint: str,
    estimated_input_tokens: int,
    max_output_tokens: int,
) -> dict[str, Any]:
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    if not re.fullmatch(r"[a-z0-9_-]{1,80}", capability_id):
        raise ValueError("TIDAL_ECHO_CAPABILITY_ID_INVALID")
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        calls = record.setdefault("capability_calls", [])
        if any(call.get("status") == "IN_FLIGHT" for call in calls):
            raise ValueError("TIDAL_ECHO_CAPABILITY_CALL_ALREADY_RUNNING")
        control = record.get("additional_spend_control")
        if not isinstance(control, dict):
            raise ValueError("TIDAL_ECHO_SPEND_CONTROL_NOT_CONFIGURED")
        if not _spend_control_allows_requests(control):
            raise ValueError("TIDAL_ECHO_SPEND_RECONCILIATION_REQUIRED")
        schedule_as_of = control.get("price_schedule", {}).get("as_of")
        try:
            schedule_time = datetime.fromisoformat(str(schedule_as_of).replace("Z", "+00:00"))
        except ValueError as exc:
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_DATE_INVALID") from exc
        if schedule_time.tzinfo is None or (datetime.now(timezone.utc) - schedule_time).total_seconds() > 7 * 24 * 60 * 60:
            raise ValueError("TIDAL_ECHO_PRICE_SCHEDULE_STALE")
        if model != control.get("model_id"):
            raise ValueError("TIDAL_ECHO_SPEND_MODEL_NOT_PRICED")
        if base_url and base_url.rstrip("/") != control.get("base_url"):
            raise ValueError("TIDAL_ECHO_SPEND_ROUTE_NOT_PRICED")
        if max_output_tokens > int(control["max_output_tokens_per_call"]):
            raise ValueError("TIDAL_ECHO_OUTPUT_CAP_EXCEEDED")
        cost_reservation_micros = _request_cost_reserve_micros(
            estimated_input_tokens,
            max_output_tokens,
            max(0, int(provider_retry_limit)) + 1,
            control,
        )
        available_micros = int(control["additional_limit_micros"])
        projected_total_micros = (
            int(control["estimated_spend_micros"])
            + int(control["reserved_spend_micros"])
            + cost_reservation_micros
        )
        if projected_total_micros > available_micros:
            blocked_requests = list(control.get("blocked_requests") or [])
            blocked_requests.append({
                "blocked_at": _now(),
                "model": model,
                "prompt_fingerprint": prompt_fingerprint,
                "estimated_input_tokens": estimated_input_tokens,
                "max_output_tokens": max_output_tokens,
                "reserve_micros": cost_reservation_micros,
                "remaining_micros": max(
                    0,
                    available_micros
                    - int(control["estimated_spend_micros"])
                    - int(control["reserved_spend_micros"]),
                ),
            })
            control["blocked_requests"] = blocked_requests[-50:]
            record["updated_at"] = _now()
            _write_atomic(path, record)
            raise ValueError("TIDAL_ECHO_ADDITIONAL_SPEND_LIMIT_REACHED")

        attempt_number = sum(call.get("capability_id") == capability_id for call in calls) + 1
        call = {
            "call_id": f"{capability_id}--attempt-{attempt_number:02d}",
            "capability_id": capability_id,
            "attempt_number": attempt_number,
            "status": "IN_FLIGHT",
            "started_at": _now(),
            "provider": provider,
            "base_url": base_url.rstrip("/") if isinstance(base_url, str) else None,
            "model": model,
            "provider_retry_limit": provider_retry_limit,
            "provider_internal_retries": 0,
            "prompt_fingerprint": prompt_fingerprint,
            "provider_calls": 0,
            "usage": None,
            "elapsed_ms": None,
            "request_id": None,
            "reported_model": None,
            "failure_code": None,
            "upstream_status": None,
            "provider_error_code": None,
            "provider_error_type": None,
            "provider_error_message": None,
            "response_sha256": None,
            "response_path": None,
            "response_chars": None,
            "provider_cost_status": "UNKNOWN",
            "spend_authorization_id": control["authorization_id"],
            "estimated_input_tokens": estimated_input_tokens,
            "max_output_tokens": max_output_tokens,
            "cost_reservation_micros": cost_reservation_micros,
        }
        calls.append(call)
        control["reserved_spend_micros"] = int(control["reserved_spend_micros"]) + cost_reservation_micros
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(call)


def finish_capability_call(
    workspace: Path,
    *,
    project_id: str,
    call_id: str,
    status: str,
    provider_calls: int,
    usage: dict[str, Any],
    elapsed_ms: int | None,
    request_id: str | None,
    response_text: str | None = None,
    reported_model: str | None = None,
    failure_code: str | None = None,
    upstream_status: int | None = None,
    provider_error_code: str | None = None,
    provider_error_type: str | None = None,
    provider_error_message: str | None = None,
    provider_exception_frames: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if status not in {"SUCCEEDED", "FAILED"} or provider_calls < 0:
        raise ValueError("TIDAL_ECHO_CAPABILITY_RESULT_INVALID")
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        call = next((item for item in record.get("capability_calls", []) if item.get("call_id") == call_id), None)
        if not call or call.get("status") != "IN_FLIGHT":
            raise ValueError("TIDAL_ECHO_CAPABILITY_CALL_NOT_FOUND")

        if isinstance(response_text, str):
            text_directory = root / "capability-checks"
            text_directory.mkdir(parents=True, exist_ok=True)
            response_bytes = response_text.encode("utf-8")
            text_path = text_directory / f"{call_id}.txt"
            if text_path.exists():
                raise ValueError("TIDAL_ECHO_CAPABILITY_OUTPUT_ALREADY_EXISTS")
            with text_path.open("xb") as output:
                output.write(response_bytes)
                output.flush()
            call.update({
                "response_sha256": hashlib.sha256(response_bytes).hexdigest(),
                "response_path": text_path.relative_to(root).as_posix(),
                "response_chars": len(response_text),
            })

        call.update({
            "status": status,
            "finished_at": _now(),
            "provider_calls": provider_calls,
            "provider_internal_retries": max(0, provider_calls - 1),
            "usage": usage,
            "elapsed_ms": elapsed_ms,
            "request_id": request_id,
            "reported_model": reported_model,
            "failure_code": failure_code,
            "upstream_status": upstream_status,
            "provider_error_code": provider_error_code,
            "provider_error_type": provider_error_type,
            "provider_error_message": provider_error_message,
            "provider_exception_frames": [
                {
                    "file": str(frame.get("file") or "")[:160],
                    "function": str(frame.get("function") or "")[:120],
                    "line": max(0, int(frame.get("line") or 0)),
                }
                for frame in (provider_exception_frames or [])[:8]
                if isinstance(frame, dict)
            ],
            "provider_cost_status": "UNKNOWN",
        })
        control = record.get("additional_spend_control")
        if isinstance(control, dict) and call.get("spend_authorization_id") == control.get("authorization_id"):
            usage_status = usage.get("usage_status", "UNKNOWN")
            unknown_usage_calls = int(usage.get("unknown_usage_calls") or 0)
            if usage_status == "NOT_SENT" and provider_calls == 0:
                reserved_micros = int(call.get("cost_reservation_micros") or 0)
                control["reserved_spend_micros"] = max(
                    0,
                    int(control["reserved_spend_micros"]) - reserved_micros,
                )
                call["estimated_cost_micros"] = 0
                call["estimated_cost_status"] = "NOT_SENT"
            elif usage_status == "CONFIRMED" and unknown_usage_calls == 0:
                actual_estimate_micros = _usage_cost_micros(usage, provider_calls, control)
                reserved_micros = int(call.get("cost_reservation_micros") or 0)
                control["reserved_spend_micros"] = max(
                    0,
                    int(control["reserved_spend_micros"]) - reserved_micros,
                )
                control["estimated_spend_micros"] = int(control["estimated_spend_micros"]) + actual_estimate_micros
                call["estimated_cost_micros"] = actual_estimate_micros
                call["estimated_cost_status"] = "PUBLIC_PEAK_RATE"
                projected_spend = int(control["estimated_spend_micros"]) + int(control["reserved_spend_micros"])
                if projected_spend > int(control["additional_limit_micros"]):
                    control["status"] = "LIMIT_REACHED"
                elif projected_spend == int(control["additional_limit_micros"]):
                    control["status"] = "LIMIT_REACHED"
            else:
                control["status"] = "USAGE_UNKNOWN"
                call["estimated_cost_micros"] = None
                call["estimated_cost_status"] = "RESERVATION_HELD_FOR_UNKNOWN_USAGE"
                control["reconciliation_call_id"] = call_id
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(call)


def reconcile_unknown_capability_cost(
    workspace: Path,
    *,
    project_id: str,
    call_id: str,
    billed_cost_cny: float,
    billing_reference: str,
) -> dict[str, Any]:
    billed_micros = _to_cny_micros(billed_cost_cny)
    if not isinstance(billing_reference, str) or not billing_reference.strip():
        raise ValueError("TIDAL_ECHO_BILLING_REFERENCE_REQUIRED")
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        control = record.get("additional_spend_control")
        if not isinstance(control, dict) or control.get("status") != "USAGE_UNKNOWN":
            raise ValueError("TIDAL_ECHO_COST_RECONCILIATION_NOT_REQUIRED")
        if control.get("reconciliation_call_id") != call_id:
            raise ValueError("TIDAL_ECHO_BILLING_CALL_REFERENCE_INVALID")
        call = next(
            (
                item
                for item in record.get("capability_calls", [])
                if item.get("call_id") == call_id
                and item.get("spend_authorization_id") == control.get("authorization_id")
            ),
            None,
        )
        if call is None and call_id.startswith("connection-attempt-"):
            try:
                attempt_number = int(call_id.removeprefix("connection-attempt-"))
            except ValueError as exc:
                raise ValueError("TIDAL_ECHO_BILLING_CALL_REFERENCE_INVALID") from exc
            call = next(
                (
                    item
                    for item in record.get("attempts", [])
                    if item.get("attempt_number") == attempt_number
                    and item.get("spend_authorization_id") == control.get("authorization_id")
                ),
                None,
            )
        if not call or call.get("status") == "IN_FLIGHT":
            raise ValueError("TIDAL_ECHO_BILLING_CALL_REFERENCE_INVALID")
        reserved_micros = int(call.get("cost_reservation_micros") or 0)
        control["reserved_spend_micros"] = max(
            0,
            int(control["reserved_spend_micros"]) - reserved_micros,
        )
        control["estimated_spend_micros"] = int(control["estimated_spend_micros"]) + billed_micros
        call["actual_billed_cost_micros"] = billed_micros
        call["actual_billed_cost_cny"] = billed_micros / 1_000_000
        call["actual_billing_reference"] = billing_reference.strip()[:200]
        call["estimated_cost_status"] = "RECONCILED_FROM_PROVIDER_BILLING"
        unresolved_unknown_calls = [
            item
            for item in [*record.get("attempts", []), *record.get("capability_calls", [])]
            if item.get("spend_authorization_id") == control.get("authorization_id")
            and int(((item.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
            and item.get("actual_billed_cost_micros") is None
            and not item.get("aggregate_billing_reconciliation_id")
        ]
        if unresolved_unknown_calls:
            control["status"] = "USAGE_UNKNOWN"
            control["reconciliation_call_id"] = unresolved_unknown_calls[-1].get("call_id")
        elif int(control["estimated_spend_micros"]) + int(control["reserved_spend_micros"]) >= int(control["additional_limit_micros"]):
            control["status"] = "LIMIT_REACHED"
        else:
            control.pop("reconciliation_call_id", None)
            control["status"] = "ACTIVE"
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(control)


def reconcile_aggregate_account_total(
    workspace: Path,
    *,
    project_id: str,
    previous_account_total_cny: float,
    current_account_total_cny: float,
    source_reference: str,
    covered_call_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Record a user-reported account total without allocating it per call."""
    previous_micros = _to_cny_micros(previous_account_total_cny)
    current_micros = _to_cny_micros(current_account_total_cny)
    if current_micros < previous_micros:
        raise ValueError("TIDAL_ECHO_AGGREGATE_ACCOUNT_TOTAL_INVALID")
    if not isinstance(source_reference, str) or not source_reference.strip():
        raise ValueError("TIDAL_ECHO_AGGREGATE_BILLING_REFERENCE_REQUIRED")

    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        control = record.get("additional_spend_control")
        if not isinstance(control, dict) or control.get("status") not in {"USAGE_UNKNOWN", "ACTIVE"}:
            raise ValueError("TIDAL_ECHO_AGGREGATE_RECONCILIATION_NOT_REQUIRED")
        if _to_cny_micros(control.get("previously_reported_spend_cny", 0)) != previous_micros:
            raise ValueError("TIDAL_ECHO_AGGREGATE_BASELINE_MISMATCH")

        authorization_id = control.get("authorization_id")
        calls = [
            *record.get("attempts", []),
            *record.get("capability_calls", []),
        ]
        authorized_calls = [
            item for item in calls
            if item.get("spend_authorization_id") == authorization_id
        ]
        if any(item.get("status") == "IN_FLIGHT" for item in authorized_calls):
            raise ValueError("TIDAL_ECHO_AGGREGATE_RECONCILIATION_HAS_IN_FLIGHT_CALL")

        unknown_calls = [
            item for item in authorized_calls
            if int(((item.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
            and item.get("actual_billed_cost_micros") is None
            and not item.get("aggregate_billing_reconciliation_id")
        ]
        reconciliation_call_id = control.get("reconciliation_call_id")
        if control.get("status") == "USAGE_UNKNOWN":
            if not unknown_calls or reconciliation_call_id not in {
                item.get("call_id") for item in unknown_calls
            }:
                raise ValueError("TIDAL_ECHO_AGGREGATE_RECONCILIATION_CALL_MISMATCH")
            covered_calls = unknown_calls
            covered_authorized_call_count = len(authorized_calls)
        else:
            if not covered_call_ids or len(covered_call_ids) != len(set(covered_call_ids)):
                raise ValueError("TIDAL_ECHO_AGGREGATE_COVERED_CALLS_REQUIRED")
            calls_by_id = {item.get("call_id"): item for item in authorized_calls}
            covered_calls = []
            already_covered = {
                item.get("call_id") for item in authorized_calls
                if item.get("aggregate_billing_reconciliation_id")
            }
            for call_id in covered_call_ids:
                call = calls_by_id.get(call_id)
                if not call or call_id in already_covered or call.get("status") == "IN_FLIGHT":
                    raise ValueError("TIDAL_ECHO_AGGREGATE_COVERED_CALL_INVALID")
                covered_calls.append(call)
            covered_authorized_call_count = len(covered_calls)

        reconciliation_id = f"aggregate-spend-{uuid4().hex}"
        previous_estimate_micros = int(control.get("estimated_spend_micros") or 0)
        aggregate_delta_micros = current_micros - previous_micros
        reconciled_estimate_micros = max(previous_estimate_micros, aggregate_delta_micros)
        unknown_reservation_micros = sum(
            int(item.get("cost_reservation_micros") or 0)
            for item in covered_calls
            if int(((item.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
        )
        control["estimated_spend_micros"] = reconciled_estimate_micros
        control["reserved_spend_micros"] = max(
            0,
            int(control.get("reserved_spend_micros") or 0) - unknown_reservation_micros,
        )
        reconciliation = {
            "reconciliation_id": reconciliation_id,
            "reconciled_at": _now(),
            "source": "USER_REPORTED_AGGREGATE_ACCOUNT_TOTAL",
            "source_reference": source_reference.strip()[:200],
            "currency": "CNY",
            "previous_account_total_cny": previous_micros / 1_000_000,
            "current_account_total_cny": current_micros / 1_000_000,
            "aggregate_increment_cny": aggregate_delta_micros / 1_000_000,
            "covered_authorized_call_count": covered_authorized_call_count,
            "covered_call_ids": [item.get("call_id") for item in covered_calls],
            "unknown_call_ids": [
                item.get("call_id") for item in covered_calls
                if int(((item.get("usage") or {}).get("unknown_usage_calls") or 0)) > 0
            ],
            "unknown_cost_allocated_per_call": False,
            "peak_estimate_before_reconciliation_cny": previous_estimate_micros / 1_000_000,
            "conservative_budget_spend_after_reconciliation_cny": reconciled_estimate_micros / 1_000_000,
        }
        control.setdefault("aggregate_account_reconciliations", []).append(reconciliation)
        control["aggregate_account_total_cny"] = current_micros / 1_000_000
        control["previously_reported_spend_cny"] = current_micros / 1_000_000
        if control.get("status") == "USAGE_UNKNOWN":
            control.pop("reconciliation_call_id", None)
        for item in covered_calls:
            item["aggregate_billing_reconciliation_id"] = reconciliation_id
            item["aggregate_billing_status"] = "ACCOUNT_TOTAL_COVERED_UNALLOCATED"
            item["estimated_cost_status"] = "AGGREGATE_ACCOUNT_TOTAL_COVERED_UNALLOCATED"

        projected_spend = (
            int(control["estimated_spend_micros"])
            + int(control["reserved_spend_micros"])
        )
        control["status"] = (
            "LIMIT_REACHED"
            if projected_spend >= int(control["additional_limit_micros"])
            else "ACTIVE"
        )
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(control)


def record_capability_result(
    workspace: Path,
    *,
    project_id: str,
    capability_id: str,
    status: str,
    verification: dict[str, Any],
) -> dict[str, Any]:
    if status not in {"PASSED", "FAILED", "NOT_VERIFIED"}:
        raise ValueError("TIDAL_ECHO_CAPABILITY_STATUS_INVALID")
    root = workspace.resolve()
    path = root / "provider-call-ledger.json"
    with _exclusive_file_lock(root / ".provider-call-ledger.lock"):
        record = _read(path, project_id)
        results = record.setdefault("capability_results", [])
        result = {
            "capability_id": capability_id,
            "status": status,
            "verified_at": _now(),
            "verification": deepcopy(verification),
        }
        results.append(result)
        record["updated_at"] = _now()
        _write_atomic(path, record)
        return deepcopy(result)
