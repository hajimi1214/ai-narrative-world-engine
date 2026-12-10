import time
import json
import re
import ipaddress
import os
from collections import defaultdict, deque
from threading import Lock
from urllib.parse import urlsplit, urlunsplit
import httpx
from .errors import ModelProviderError, MODEL_AUTH_FAILED, MODEL_RATE_LIMITED, MODEL_TIMEOUT, MODEL_UPSTREAM_ERROR
from .provider import ModelResult, reported_usage


def chat_completions_url(base_url: str) -> str:
    parts = urlsplit(base_url)
    path = f"{parts.path.rstrip('/')}/chat/completions"
    return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))


def _normalize_ipv6_no_proxy_entries() -> None:
    """Canonicalize IPv6 /128 bypass entries before httpx parses proxy mounts.

    httpx 0.28 treats an unbracketed IPv6 /128 NO_PROXY entry such as
    ``::1/128`` as a malformed proxy-mount authority. The bare host is
    equivalent for a /128 entry and remains a supported NO_PROXY form.
    """
    variable = "no_proxy" if "no_proxy" in os.environ else "NO_PROXY"
    raw = os.environ.get(variable)
    if not raw:
        return
    normalized: list[str] = []
    for value in raw.split(","):
        entry = value.strip()
        if not entry:
            continue
        candidate = entry[1:-1] if entry.startswith("[") and entry.endswith("]") else entry
        try:
            network = ipaddress.ip_network(candidate, strict=False)
        except ValueError:
            normalized.append(entry)
            continue
        if network.version == 6 and network.prefixlen == network.max_prefixlen:
            entry = network.network_address.compressed
        if entry not in normalized:
            normalized.append(entry)
    os.environ[variable] = ",".join(normalized)


def _safe_provider_text(value: object, api_key: str, *, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.replace(api_key, "[REDACTED]") if api_key else value
    text = re.sub(r"(?i)\bBearer\s+[^\s,;]+", "Bearer [REDACTED]", text)
    text = "".join(character for character in text if character.isprintable())
    text = " ".join(text.split())
    return text[:limit] or None


def _response_request_id(response: httpx.Response, api_key: str) -> str | None:
    return _safe_provider_text(
        response.headers.get("x-request-id") or response.headers.get("request-id"),
        api_key,
        limit=160,
    )


def _safe_error_details(response: httpx.Response, api_key: str) -> dict[str, str | None]:
    try:
        payload = response.json()
    except ValueError:
        payload = None

    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        error = payload if isinstance(payload, dict) else {}
    code = _safe_provider_text(error.get("code"), api_key, limit=120)
    error_type = _safe_provider_text(error.get("type"), api_key, limit=120)
    message = _safe_provider_text(error.get("message"), api_key, limit=500)
    request_id = _safe_provider_text(
        response.headers.get("x-request-id") or response.headers.get("request-id"),
        api_key,
        limit=160,
    )
    return {
        "request_id": request_id,
        "provider_error_code": code,
        "provider_error_type": error_type,
        "provider_error_message": message,
    }


class OpenAICompatibleProvider:
    name = "openai_compatible"
    _rate_windows: dict[str, deque[float]] = defaultdict(deque)
    _rate_lock = Lock()

    def __init__(
        self,
        base_url: str,
        api_key: str,
        timeout_seconds: float = 120.0,
        max_retries: int = 0,
        rate_limit_per_minute: int = 0,
        *,
        temperature: float | None = None,
        top_p: float | None = None,
        seed: int | None = None,
        max_tokens: int | None = None,
        thinking: dict[str, str] | None = None,
    ):
        _normalize_ipv6_no_proxy_entries()
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout_seconds = timeout_seconds
        self.max_retries = max(0, min(int(max_retries), 3))
        self.rate_limit_per_minute = max(0, int(rate_limit_per_minute))
        self.generation_options = {
            key: value
            for key, value in {
                "temperature": temperature,
                "top_p": top_p,
                "seed": seed,
                "max_tokens": max_tokens,
                "thinking": thinking,
            }.items()
            if value is not None
        }

    def configure_generation_options(self, **options: object) -> None:
        requested_max_tokens = options.get("max_tokens")
        if requested_max_tokens is not None:
            try:
                max_tokens = int(requested_max_tokens)
            except (TypeError, ValueError) as exc:
                raise ValueError("MODEL_OUTPUT_TOKEN_LIMIT_INVALID") from exc
            if max_tokens <= 0:
                raise ValueError("MODEL_OUTPUT_TOKEN_LIMIT_INVALID")
            options["max_tokens"] = max_tokens
        thinking = options.get("thinking")
        if thinking is not None and (
            not isinstance(thinking, dict)
            or thinking.get("type") not in {"enabled", "disabled"}
        ):
            raise ValueError("MODEL_THINKING_OPTION_INVALID")
        self.generation_options.update(options)

    def _check_rate_limit(self, model: str) -> None:
        if not self.rate_limit_per_minute:
            return
        key = f"{self.base_url}|{model}"
        now = time.monotonic()
        with self._rate_lock:
            window = self._rate_windows[key]
            while window and now - window[0] >= 60:
                window.popleft()
            if len(window) >= self.rate_limit_per_minute:
                raise ModelProviderError(MODEL_RATE_LIMITED, accounted_calls=0)
            window.append(now)

    def generate(self, messages: list[dict[str, str]], model: str) -> ModelResult:
        self._check_rate_limit(model)
        started = time.perf_counter()
        response = None
        payload = {"model": model, "messages": messages, "stream": False, **self.generation_options}
        for attempt in range(self.max_retries + 1):
            try:
                response = httpx.post(
                    chat_completions_url(self.base_url),
                    headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                    json=payload,
                    timeout=self.timeout_seconds,
                )
                if response.status_code not in {429, 500, 502, 503, 504} or attempt >= self.max_retries:
                    break
            except httpx.TimeoutException as exc:
                if attempt >= self.max_retries: raise ModelProviderError(MODEL_TIMEOUT, accounted_calls=attempt + 1) from exc
            except httpx.HTTPError as exc:
                if attempt >= self.max_retries: raise ModelProviderError(MODEL_UPSTREAM_ERROR, accounted_calls=attempt + 1) from exc
        if response is None:
            raise ModelProviderError(MODEL_UPSTREAM_ERROR, accounted_calls=self.max_retries + 1)
        latency_ms = int((time.perf_counter() - started) * 1000)
        retry_after_header = response.headers.get("retry-after")
        try:
            retry_after = max(0, int(float(retry_after_header))) if retry_after_header else None
        except (ValueError, OverflowError):
            retry_after = None
        if response.status_code in (401, 403):
            details = _safe_error_details(response, self.api_key)
            raise ModelProviderError(
                MODEL_AUTH_FAILED,
                upstream_status=response.status_code,
                accounted_calls=attempt + 1,
                latency_ms=latency_ms,
                **details,
            )
        if response.status_code == 429:
            details = _safe_error_details(response, self.api_key)
            raise ModelProviderError(
                MODEL_RATE_LIMITED,
                upstream_status=response.status_code,
                accounted_calls=attempt + 1,
                retry_after=retry_after,
                latency_ms=latency_ms,
                **details,
            )
        if response.status_code >= 500:
            details = _safe_error_details(response, self.api_key)
            raise ModelProviderError(
                MODEL_UPSTREAM_ERROR,
                upstream_status=response.status_code,
                accounted_calls=attempt + 1,
                latency_ms=latency_ms,
                **details,
            )
        if response.status_code >= 400:
            details = _safe_error_details(response, self.api_key)
            raise ModelProviderError(
                MODEL_UPSTREAM_ERROR,
                f"Upstream HTTP status {response.status_code}",
                response.status_code,
                accounted_calls=attempt + 1,
                latency_ms=latency_ms,
                **details,
            )
        try:
            body = response.json()
            content = body["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ModelProviderError(MODEL_UPSTREAM_ERROR, accounted_calls=attempt + 1) from exc
        reported_model = body.get("model")
        reported_model = (
            _safe_provider_text(reported_model.strip(), self.api_key, limit=200)
            if isinstance(reported_model, str) and reported_model.strip()
            else None
        )
        return ModelResult(content=str(content), latency_ms=latency_ms, request_id=_response_request_id(response, self.api_key), provider=self.name, model=model, usage=reported_usage(body.get("usage")), attempts=attempt + 1, reported_model=reported_model)

    def generate_stream(self, messages: list[dict[str, str]], model: str, on_delta) -> ModelResult:
        """Consume provider SSE server-side; callers receive only a safe preview callback."""
        self._check_rate_limit(model)
        started = time.perf_counter(); chunks: list[str] = []; usage: dict[str, int] = {}; request_id = None; reported_model = None
        try:
            with httpx.stream("POST", chat_completions_url(self.base_url), headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}, json={"model": model, "messages": messages, "stream": True, **self.generation_options}, timeout=self.timeout_seconds) as response:
                request_id = _response_request_id(response, self.api_key)
                retry_after_header = response.headers.get("retry-after")
                try:
                    retry_after = max(0, int(float(retry_after_header))) if retry_after_header else None
                except (ValueError, OverflowError):
                    retry_after = None
                elapsed_ms = int((time.perf_counter() - started) * 1000)
                if response.status_code in (401, 403):
                    details = _safe_error_details(response, self.api_key)
                    raise ModelProviderError(MODEL_AUTH_FAILED, upstream_status=response.status_code, accounted_calls=1, latency_ms=elapsed_ms, **details)
                if response.status_code == 429:
                    details = _safe_error_details(response, self.api_key)
                    raise ModelProviderError(MODEL_RATE_LIMITED, upstream_status=response.status_code, retry_after=retry_after, latency_ms=elapsed_ms, **details)
                if response.status_code >= 500:
                    details = _safe_error_details(response, self.api_key)
                    raise ModelProviderError(MODEL_UPSTREAM_ERROR, upstream_status=response.status_code, accounted_calls=1, latency_ms=elapsed_ms, **details)
                if response.status_code >= 400:
                    details = _safe_error_details(response, self.api_key)
                    raise ModelProviderError(MODEL_UPSTREAM_ERROR, f"Upstream HTTP status {response.status_code}", response.status_code, accounted_calls=1, latency_ms=elapsed_ms, **details)
                for line in response.iter_lines():
                    if not line or not line.startswith("data:"): continue
                    data = line[5:].strip()
                    if data == "[DONE]": break
                    try: body = json.loads(data)
                    except json.JSONDecodeError: continue
                    if not isinstance(body, dict): continue
                    chunk_model = body.get("model")
                    if reported_model is None and isinstance(chunk_model, str) and chunk_model.strip():
                        reported_model = _safe_provider_text(chunk_model.strip(), self.api_key, limit=200)
                    delta = (((body.get("choices") or [{}])[0].get("delta") or {}).get("content"))
                    if delta:
                        text = str(delta); chunks.append(text); on_delta(text)
                    if isinstance(body.get("usage"), dict): usage = body["usage"]
        except httpx.TimeoutException as exc:
            raise ModelProviderError(MODEL_TIMEOUT, accounted_calls=1) from exc
        except ModelProviderError:
            raise
        except httpx.HTTPError as exc:
            raise ModelProviderError(MODEL_UPSTREAM_ERROR, accounted_calls=1) from exc
        content = "".join(chunks)
        if not content: raise ModelProviderError(MODEL_UPSTREAM_ERROR, "Stream completed without content", accounted_calls=1)
        return ModelResult(content=content, latency_ms=int((time.perf_counter() - started) * 1000), request_id=request_id, provider=self.name, model=model, usage=reported_usage(usage), reported_model=reported_model)
