import hashlib
import json
import os

import pytest
import httpx
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.ai.fake import FakeModelProvider
from app.ai.provider import classify_usage
from app.ai.errors import MODEL_UPSTREAM_ERROR, ModelProviderError
from app.ai.openai_compatible import OpenAICompatibleProvider, _normalize_ipv6_no_proxy_entries, chat_completions_url
import app.api as api_module
from app.main import app, protect_browser_mutations_and_add_headers
from app.model_router import ModelRouter
from app.models import Project, ProjectModelConfig, ProjectProviderCredential, ProviderCredentialPurpose
from app.settings import Settings
from app.embeddings import CredentialVault


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


def test_phase1_defaults_point_all_generation_roles_at_deepseek():
    settings = Settings(_env_file=None)
    assert settings.ai_provider == "disabled"
    assert settings.ai_base_url == "https://tokenrhythm.studio/v1"
    assert {getattr(settings, field) for field in ModelRouter.DEFAULTS.values()} == {"deepseek-v4-pro"}


def test_local_tidal_echo_origin_can_use_api_with_cors_preflight(monkeypatch):
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware
    from app.main import allowed_web_origins

    origin = "http://127.0.0.1:3002"
    monkeypatch.setenv("NARRATIVE_ALLOWED_ORIGINS", origin)
    local_app = FastAPI()
    local_app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_web_origins(),
        allow_methods=["*"],
        allow_headers=["*"],
    )
    response = TestClient(local_app).options(
        "/projects/example/model-config",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "content-type",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin


def test_api_security_headers_are_present_on_health_and_cors_preflight():
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware

    from app.main import allowed_web_origins

    expected = {
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "strict-origin-when-cross-origin",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
    }
    isolated_app = FastAPI()
    isolated_app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_web_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    isolated_app.middleware("http")(protect_browser_mutations_and_add_headers)

    @isolated_app.get("/health")
    def health():
        return {"status": "ok"}

    client = TestClient(isolated_app)
    responses = [
        client.get("/health"),
        client.options(
            "/projects",
            headers={
                "Origin": "http://127.0.0.1:3000",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type",
            },
        ),
    ]

    assert [response.status_code for response in responses] == [200, 200]
    for response in responses:
        assert {key: response.headers.get(key) for key in expected} == expected
    assert responses[1].headers["access-control-allow-origin"] == "http://127.0.0.1:3000"


def test_api_rejects_untrusted_cross_origin_simple_mutations(monkeypatch):
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse

    from app.main import allowed_web_origins, protect_browser_mutations_and_add_headers

    trusted_origin = "http://safe-ui.test"
    monkeypatch.setenv("NARRATIVE_ALLOWED_ORIGINS", trusted_origin)
    local_app = FastAPI()
    local_app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_web_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    local_app.middleware("http")(protect_browser_mutations_and_add_headers)
    mutations = []

    @local_app.api_route("/mutate", methods=["POST", "PUT", "PATCH", "DELETE"])
    def mutate():
        mutations.append("accepted")
        return JSONResponse({"count": len(mutations)})

    client = TestClient(local_app)
    rejected = [
        client.request(
            method,
            "/mutate",
            data="value=forged",
            headers={"Origin": "https://untrusted.example", "Content-Type": "application/x-www-form-urlencoded"},
        )
        for method in ("POST", "PUT", "PATCH", "DELETE")
    ]
    null_origin = client.post(
        "/mutate",
        data="value=opaque-origin",
        headers={"Origin": "null", "Content-Type": "application/x-www-form-urlencoded"},
    )
    accepted = [
        client.request(
            method,
            "/mutate",
            data="value=local",
            headers={"Origin": trusted_origin, "Content-Type": "application/x-www-form-urlencoded"},
        )
        for method in ("POST", "PUT", "PATCH", "DELETE")
    ]
    cli_request = client.post("/mutate", data="value=script", headers={"Content-Type": "application/x-www-form-urlencoded"})

    assert [response.status_code for response in rejected] == [403, 403, 403, 403]
    assert all(response.json()["detail"]["code"] == "CROSS_ORIGIN_REQUEST_BLOCKED" for response in rejected)
    assert null_origin.status_code == 403
    assert null_origin.json()["detail"]["code"] == "CROSS_ORIGIN_REQUEST_BLOCKED"
    assert all(response.status_code == 200 for response in accepted)
    assert accepted[0].headers["access-control-allow-origin"] == trusted_origin
    assert cli_request.status_code == 200
    assert len(mutations) == 5


def test_project_override_can_use_one_model_for_all_generation_roles():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="Phase 1 model gateway")
        db.add(project); db.flush()
        db.add(ProjectModelConfig(project_id=project.id, provider="openai_compatible", base_url="https://tokenrhythm.studio/v1", character_model="deepseek-v4-pro", world_model="deepseek-v4-pro", director_model="deepseek-v4-pro", repair_model="deepseek-v4-pro", writer_model="deepseek-v4-pro", critic_model="deepseek-v4-pro"))
        db.commit()
        settings = Settings(_env_file=None, ai_provider="openai_compatible", ai_api_key="local-test-key")
        routes = [ModelRouter().resolve(db, project.id, settings, role) for role in ModelRouter.FIELDS]
        assert {(route.provider, route.base_url, route.model) for route in routes} == {("openai_compatible", "https://tokenrhythm.studio/v1", "deepseek-v4-pro")}


def test_embedding_configuration_is_independent_from_generation_defaults():
    settings = Settings(_env_file=None, ai_embedding_provider="openai_compatible", ai_embedding_base_url="https://embedding.example/v1", ai_embedding_model="text-embedding-v4", ai_embedding_dimension=1024)
    assert settings.ai_base_url == "https://tokenrhythm.studio/v1"
    assert settings.ai_embedding_base_url == "https://embedding.example/v1"
    assert settings.ai_embedding_model == "text-embedding-v4"
    assert settings.ai_embedding_dimension == 1024


@pytest.mark.parametrize(
    ("usage", "calls", "expected"),
    [
        ({"prompt_tokens": 8, "completion_tokens": 2, "total_tokens": 10}, 1, (10, 0, "CONFIRMED")),
        ({"prompt_tokens": 8, "completion_tokens": 2}, 1, (10, 0, "CONFIRMED")),
        ({"prompt_tokens": 8}, 1, (8, 1, "UNKNOWN")),
        ({}, 1, (0, 1, "UNKNOWN")),
        ({"total_tokens": 10}, 3, (10, 2, "UNKNOWN")),
        ({}, 0, (0, 0, "NOT_SENT")),
    ],
)
def test_usage_classification_preserves_missing_and_retried_calls(usage, calls, expected):
    result = classify_usage(usage, calls)
    assert (result["total_tokens"], result["unknown_usage_calls"], result["usage_status"]) == expected


def test_openai_provider_preserves_missing_usage_and_successful_internal_retry(monkeypatch):
    responses = [
        httpx.Response(429, request=httpx.Request("POST", "https://provider.example/v1/chat/completions")),
        httpx.Response(200, headers={"request-id": "successful-request-id"}, json={"choices": [{"message": {"content": "{}"}}], "usage": {"total_tokens": 9}}, request=httpx.Request("POST", "https://provider.example/v1/chat/completions")),
    ]
    monkeypatch.setattr(httpx, "post", lambda *args, **kwargs: responses.pop(0))
    provider = OpenAICompatibleProvider("https://provider.example/v1", "synthetic-key", max_retries=1)
    result = provider.generate([], "fake-model")
    assert result.attempts == 2 and result.usage == {"total_tokens": 9}
    assert result.request_id == "successful-request-id"
    assert classify_usage(result.usage, result.attempts)["unknown_usage_calls"] == 1

    monkeypatch.setattr(httpx, "post", lambda *args, **kwargs: httpx.Response(200, json={"choices": [{"message": {"content": "{}"}}], "usage": None}, request=httpx.Request("POST", "https://provider.example/v1/chat/completions")))
    missing = OpenAICompatibleProvider("https://provider.example/v1", "synthetic-key").generate([], "fake-model")
    assert missing.usage == {} and classify_usage(missing.usage, missing.attempts)["usage_status"] == "UNKNOWN"


@pytest.mark.parametrize(
    ("base_url", "expected_url"),
    [
        ("https://provider.example/v1", "https://provider.example/v1/chat/completions"),
        ("https://provider.example/v1/", "https://provider.example/v1/chat/completions"),
        (
            "https://provider.example/v1?tenant=alpha",
            "https://provider.example/v1/chat/completions?tenant=alpha",
        ),
        (
            "https://provider.example/v1/?tenant=alpha#local-only",
            "https://provider.example/v1/chat/completions?tenant=alpha",
        ),
    ],
)
def test_chat_completions_url_appends_path_before_query_and_never_sends_fragment(base_url, expected_url):
    assert chat_completions_url(base_url) == expected_url


def test_generate_and_generate_stream_use_the_same_query_safe_chat_completions_url(monkeypatch):
    base_url = "https://provider.example/v1?tenant=alpha#local-only"
    expected_url = "https://provider.example/v1/chat/completions?tenant=alpha"
    requested_urls = []

    def post(url, **kwargs):
        requested_urls.append(str(url))
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 2}},
            request=httpx.Request("POST", str(url)),
        )

    class MockStreamResponse:
        status_code = 200
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self):
            yield 'data: ' + json.dumps({"choices": [{"delta": {"content": "ok"}}]})
            yield "data: [DONE]"

    def stream(method, url, **kwargs):
        requested_urls.append(str(url))
        return MockStreamResponse()

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(httpx, "stream", stream)
    provider = OpenAICompatibleProvider(base_url, "unit-key", max_retries=0)

    assert provider.generate([], "unit-model").content == "ok"
    assert provider.generate_stream([], "unit-model", lambda _delta: None).content == "ok"
    assert requested_urls == [expected_url, expected_url]


def test_openai_provider_redacts_api_key_from_success_request_id(monkeypatch):
    monkeypatch.setattr(
        httpx,
        "post",
        lambda *args, **kwargs: httpx.Response(
            200,
            headers={"x-request-id": "Bearer synthetic-secret-key"},
            json={"choices": [{"message": {"content": "ok"}}]},
            request=httpx.Request("POST", "https://provider.example/v1/chat/completions"),
        ),
    )
    result = OpenAICompatibleProvider(
        "https://provider.example/v1",
        "synthetic-secret-key",
    ).generate([], "fake-model")

    assert result.request_id == "Bearer [REDACTED]"
    assert "synthetic-secret-key" not in (result.request_id or "")


@pytest.mark.parametrize(
    ("reported_model", "expected_reported_model"),
    [
        ("provider-model-v2", "provider-model-v2"),
        ("Bearer synthetic-secret-key", "Bearer [REDACTED]"),
    ],
)
def test_openai_provider_redacts_api_key_from_reported_model(
    monkeypatch, reported_model, expected_reported_model,
):
    monkeypatch.setattr(
        httpx,
        "post",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={"model": reported_model, "choices": [{"message": {"content": "ok"}}]},
            request=httpx.Request("POST", "https://provider.example/v1/chat/completions"),
        ),
    )

    result = OpenAICompatibleProvider(
        "https://provider.example/v1",
        "synthetic-secret-key",
    ).generate([], "requested-model")

    assert result.reported_model == expected_reported_model
    assert "synthetic-secret-key" not in (result.reported_model or "")


@pytest.mark.parametrize(
    ("reported_model", "expected_reported_model"),
    [
        ("provider-model-v2", "provider-model-v2"),
        ("Bearer synthetic-secret-key", "Bearer [REDACTED]"),
    ],
)
def test_openai_provider_stream_preserves_content_usage_and_safe_reported_model(
    monkeypatch, reported_model, expected_reported_model,
):
    class MockStreamResponse:
        status_code = 200
        headers = {"x-request-id": "synthetic-stream-request"}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self):
            yield 'data: ' + json.dumps({
                "model": reported_model,
                "choices": [{"delta": {"content": "潮汐"}}],
            })
            yield 'data: ' + json.dumps({
                "choices": [],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            })
            yield "data: [DONE]"

    captured = {}

    def stream(method, url, **kwargs):
        captured["method"] = method
        captured["url"] = url
        captured.update(kwargs)
        return MockStreamResponse()

    monkeypatch.setattr(httpx, "stream", stream)
    deltas = []
    result = OpenAICompatibleProvider(
        "https://provider.example/v1", "synthetic-secret-key"
    ).generate_stream(
        [{"role": "user", "content": "synthetic prompt"}],
        "requested-model",
        deltas.append,
    )

    assert result.content == "潮汐"
    assert deltas == ["潮汐"]
    assert result.reported_model == expected_reported_model
    assert "synthetic-secret-key" not in (result.reported_model or "")
    assert result.usage == {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
    assert captured["method"] == "POST"
    assert captured["url"] == "https://provider.example/v1/chat/completions"
    assert captured["json"]["stream"] is True


@pytest.mark.parametrize("status_code", [401, 403])
def test_openai_provider_stream_auth_failure_keeps_safe_diagnostics_and_one_call(monkeypatch, status_code):
    api_key = "synthetic-stream-api-key"

    class MockStreamResponse:
        def __init__(self):
            self.status_code = status_code
            self.headers = {"x-request-id": f"stream-request-safe-{status_code}"}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def json(self):
            return {
                "error": {
                    "code": "invalid_api_key",
                    "type": "authentication_error",
                    "message": f"Rejected {api_key}; Authorization: Bearer {api_key}",
                }
            }

    calls = []

    def stream(method, url, **kwargs):
        calls.append((method, url, kwargs))
        return MockStreamResponse()

    monkeypatch.setattr(httpx, "stream", stream)
    provider = OpenAICompatibleProvider(
        "https://provider.example/v1", api_key, max_retries=0,
    )

    with pytest.raises(ModelProviderError) as failure:
        provider.generate_stream(
            [{"role": "user", "content": "synthetic prompt"}],
            "synthetic-model",
            lambda _delta: None,
        )

    error = failure.value
    assert error.code == "MODEL_AUTH_FAILED"
    assert error.upstream_status == status_code
    assert error.accounted_calls == 1
    assert error.latency_ms is not None
    assert error.request_id == f"stream-request-safe-{status_code}"
    assert error.provider_error_code == "invalid_api_key"
    assert error.provider_error_type == "authentication_error"
    assert error.provider_error_message == "Rejected [REDACTED]; Authorization: Bearer [REDACTED]"
    assert len(calls) == 1
    assert calls[0][0:2] == ("POST", "https://provider.example/v1/chat/completions")
    assert calls[0][2]["headers"]["Authorization"] == f"Bearer {api_key}"
    assert calls[0][2]["json"]["model"] == "synthetic-model"
    assert calls[0][2]["json"]["stream"] is True
    assert api_key not in repr(error.__dict__)


def test_openai_provider_applies_frozen_sampling_and_output_limit(monkeypatch):
    captured = {}

    def post(*args, **kwargs):
        captured.update(kwargs)
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 4}},
            request=httpx.Request("POST", "https://provider.example/v1/chat/completions"),
        )

    monkeypatch.setattr(httpx, "post", post)
    result = OpenAICompatibleProvider(
        "https://provider.example/v1",
        "synthetic-key",
        max_retries=0,
        temperature=0.4,
        top_p=0.85,
        seed=731,
        max_tokens=64,
        thinking={"type": "disabled"},
    ).generate([], "frozen-model")

    assert captured["json"] == {
        "model": "frozen-model",
        "messages": [],
        "stream": False,
        "temperature": 0.4,
        "top_p": 0.85,
        "seed": 731,
        "max_tokens": 64,
        "thinking": {"type": "disabled"},
    }
    assert result.attempts == 1


def test_openai_provider_can_disable_optional_reasoning_and_bound_critic_output(monkeypatch):
    captured = {}

    def post(*args, **kwargs):
        captured.update(kwargs)
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "{}"}}], "usage": {"total_tokens": 4}},
            request=httpx.Request("POST", "https://provider.example/v1/chat/completions"),
        )

    monkeypatch.setattr(httpx, "post", post)
    provider = OpenAICompatibleProvider(
        "https://provider.example/v1",
        "synthetic-key",
        max_tokens=32768,
    )
    provider.configure_generation_options(
        max_tokens=12288,
        thinking={"type": "disabled"},
    )
    provider.generate([], "deepseek-v4.1-flash-1017")

    assert captured["json"]["max_tokens"] == 12288
    assert captured["json"]["thinking"] == {"type": "disabled"}


def test_model_provider_factory_passes_sampling_settings_to_generation_requests(monkeypatch):
    captured = []

    def post(*args, **kwargs):
        captured.append(kwargs["json"])
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 4}},
            request=httpx.Request("POST", "https://provider.example/v1/chat/completions"),
        )

    monkeypatch.setattr(httpx, "post", post)
    settings = Settings(
        _env_file=None,
        ai_provider="openai_compatible",
        ai_api_key="synthetic-key",
        ai_temperature=0.7,
        ai_top_p=0.9,
        ai_seed=731,
        ai_max_output_tokens=4096,
    )
    from app.ai.factory import get_model_provider

    get_model_provider(settings, base_url="https://provider.example/v1", record_tidal_echo=False).generate(
        [{"role": "user", "content": "synthetic request"}],
        "frozen-model",
    )
    get_model_provider(
        settings,
        base_url="https://provider.example/v1",
        include_sampling=False,
        record_tidal_echo=False,
    ).generate([{"role": "user", "content": "synthetic connection test"}], "frozen-model")

    assert captured[0] == {
        "model": "frozen-model",
        "messages": [{"role": "user", "content": "synthetic request"}],
        "stream": False,
        "temperature": 0.7,
        "top_p": 0.9,
        "seed": 731,
        "max_tokens": 4096,
    }
    assert captured[1] == {
        "model": "frozen-model",
        "messages": [{"role": "user", "content": "synthetic connection test"}],
        "stream": False,
        "max_tokens": 4096,
    }


@pytest.mark.parametrize(
    ("provider", "error_code"),
    [
        ("disabled", "MODEL_PROVIDER_NOT_CONFIGURED"),
        ("openai_compatible", "MODEL_PROVIDER_NOT_CONFIGURED"),
        ("unsupported-provider", "MODEL_PROVIDER_UNSUPPORTED"),
    ],
)
def test_model_provider_factory_does_not_count_requests_when_no_provider_call_can_start(provider, error_code):
    from app.ai.factory import get_model_provider

    settings = Settings(_env_file=None, ai_api_key=None)
    with pytest.raises(ModelProviderError) as raised:
        get_model_provider(
            settings,
            provider=provider,
            base_url="https://provider.example/v1",
            record_tidal_echo=False,
        )

    assert raised.value.code == error_code
    assert raised.value.accounted_calls == 0
    assert classify_usage(raised.value.usage, raised.value.accounted_calls)["usage_status"] == "NOT_SENT"


def test_invalid_project_credential_is_not_counted_as_a_provider_call(monkeypatch):
    from types import SimpleNamespace
    from app.embeddings import CredentialVault
    from app.model_router import ProviderCredentialResolver

    def invalid_decrypt(self, ciphertext):
        raise ValueError("MODEL_CREDENTIAL_INVALID")

    monkeypatch.setattr(CredentialVault, "decrypt", invalid_decrypt)

    class CredentialSession:
        def scalar(self, statement):
            return SimpleNamespace(secret_ciphertext="synthetic-ciphertext")

    with pytest.raises(ModelProviderError) as raised:
        ProviderCredentialResolver().generation_key(
            CredentialSession(),
            "synthetic-project",
            Settings(
                _env_file=None,
                ai_credential_master_key=Fernet.generate_key().decode("ascii"),
            ),
        )

    assert raised.value.code == "MODEL_CREDENTIAL_INVALID"
    assert raised.value.accounted_calls == 0
    assert classify_usage(raised.value.usage, raised.value.accounted_calls)["usage_status"] == "NOT_SENT"


def test_openai_provider_normalizes_ipv6_loopback_no_proxy_cidr(monkeypatch):
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,::1,::1/128,.example.test")

    _normalize_ipv6_no_proxy_entries()

    entries = os.environ["NO_PROXY"].split(",")
    assert entries == ["localhost", "127.0.0.1", "::1", ".example.test"]
    with httpx.Client() as client:
        request = client.build_request("POST", "https://provider.example/v1/chat/completions")
    assert request.url.host == "provider.example"


def test_openai_provider_connection_limit_makes_only_one_request_on_rate_limit(monkeypatch):
    requests = []
    request = httpx.Request("POST", "https://provider.example/v1/chat/completions")
    monkeypatch.setattr(
        httpx,
        "post",
        lambda *args, **kwargs: requests.append(kwargs) or httpx.Response(429, request=request),
    )
    provider = OpenAICompatibleProvider(
        "https://provider.example/v1",
        "synthetic-key",
        max_retries=0,
        max_tokens=64,
    )

    with pytest.raises(ModelProviderError) as failure:
        provider.generate([], "frozen-model")

    assert failure.value.accounted_calls == 1
    assert len(requests) == 1
    assert requests[0]["json"]["max_tokens"] == 64


@pytest.mark.parametrize("status_code", [401, 403])
def test_openai_provider_auth_failure_keeps_safe_diagnostics_and_one_call(monkeypatch, status_code):
    api_key = "synthetic-secret-key-value"
    request = httpx.Request("POST", "https://provider.example/v1/chat/completions")
    response = httpx.Response(
        status_code,
        headers={"x-request-id": f"request-safe-{status_code}"},
        json={
            "error": {
                "code": "invalid_api_key",
                "type": "authentication_error",
                "message": f"Rejected {api_key}; Authorization: Bearer {api_key}",
            }
        },
        request=request,
    )
    calls = []
    monkeypatch.setattr(httpx, "post", lambda *args, **kwargs: calls.append(kwargs) or response)
    provider = OpenAICompatibleProvider(
        "https://provider.example/v1",
        api_key,
        max_retries=0,
        max_tokens=64,
    )

    with pytest.raises(ModelProviderError) as failure:
        provider.generate([], "frozen-model")

    error = failure.value
    assert error.code == "MODEL_AUTH_FAILED"
    assert error.upstream_status == status_code
    assert error.accounted_calls == 1
    assert error.latency_ms is not None
    assert error.request_id == f"request-safe-{status_code}"
    assert error.provider_error_code == "invalid_api_key"
    assert error.provider_error_type == "authentication_error"
    assert error.provider_error_message == "Rejected [REDACTED]; Authorization: Bearer [REDACTED]"
    assert len(calls) == 1
    assert calls[0]["headers"]["Authorization"] == f"Bearer {api_key}"
    assert calls[0]["json"]["model"] == "frozen-model"
    assert request.url.path == "/v1/chat/completions"
    assert api_key not in repr(error.__dict__)


def test_openai_provider_reports_accounted_retry_calls_on_final_failure(monkeypatch):
    monkeypatch.setattr(httpx, "post", lambda *args, **kwargs: httpx.Response(503, request=httpx.Request("POST", "https://provider.example/v1/chat/completions")))
    provider = OpenAICompatibleProvider("https://provider.example/v1", "synthetic-key", max_retries=2)
    with pytest.raises(ModelProviderError) as failure:
        provider.generate([], "fake-model")
    assert failure.value.code == MODEL_UPSTREAM_ERROR
    assert failure.value.accounted_calls == 3


def test_generation_connection_test_is_read_only(session, monkeypatch):
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", Fernet.generate_key().decode())
    project = Project(name="Phase 1 API test")
    session.add(project); session.commit()
    fake = FakeModelProvider('{"ok":true}')
    provider_options = {}
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    def factory(*args, **kwargs):
        provider_options.update(kwargs)
        return fake
    monkeypatch.setattr(api_module, "get_model_provider", factory)
    response = TestClient(app).post(f"/projects/{project.id}/model-config/test-generation", json={"provider": "openai_compatible", "base_url": "https://tokenrhythm.studio/v1", "model": "deepseek-v4-pro", "api_key": "temporary-key"})
    assert response.status_code == 200
    assert response.json()["model"] == "deepseek-v4-pro"
    assert response.json()["usage"]["usage_status"] == "UNKNOWN"
    assert response.json()["provider_cost_status"] == "UNKNOWN"
    assert response.json()["max_output_tokens"] == 64
    assert fake.messages[0][-1]["content"] == "请只回复：连接成功。"
    assert provider_options["max_retries"] == 0
    assert provider_options["max_tokens"] == 64
    assert provider_options["include_sampling"] is False
    assert fake.calls == 1
    assert "temporary-key" not in response.text
    assert session.query(ProjectModelConfig).count() == 0


def test_generation_connection_test_and_writer_share_project_route(session, monkeypatch):
    from app.writer import WriterProjectionService

    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", Fernet.generate_key().decode())
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)
    monkeypatch.delenv("LITERARY_EXPERIMENT_ROOT", raising=False)
    settings = Settings(
        _env_file=None,
        ai_provider="disabled",
        ai_api_key="synthetic-project-key",
    )
    project = Project(name="Synthetic model route parity")
    session.add(project)
    session.flush()
    config = ProjectModelConfig(
        project_id=project.id,
        provider="openai_compatible",
        base_url="https://synthetic-provider.example/v7",
        single_model_mode=False,
        writer_model="synthetic-writer-v7",
        request_timeout_seconds=73,
        max_retries=2,
        rate_limit_per_minute=17,
    )
    session.add(config)
    session.commit()

    factory_calls = []
    generated_models = []
    fake = FakeModelProvider("连接成功。")
    original_generate = fake.generate

    def capture_generate(messages, model):
        generated_models.append(model)
        return original_generate(messages, model)

    fake.generate = capture_generate

    def factory(*args, **kwargs):
        factory_calls.append((args, kwargs))
        return fake

    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    monkeypatch.setattr(api_module, "get_settings", lambda: settings)
    monkeypatch.setattr(api_module, "get_model_provider", factory)

    response = TestClient(app).post(
        f"/projects/{project.id}/model-config/test-generation",
        json={
            "provider": config.provider,
            "base_url": config.base_url,
            "model": config.writer_model,
            "api_key": "synthetic-project-key",
        },
    )

    assert response.status_code == 200, response.text
    assert response.json()["model"] == config.writer_model
    assert generated_models == [config.writer_model]
    assert factory_calls[0][1] == {
        "timeout_seconds": config.request_timeout_seconds,
        "max_retries": 0,
        "rate_limit_per_minute": config.rate_limit_per_minute,
        "include_sampling": False,
        "max_tokens": 64,
        "record_tidal_echo": False,
    }

    from app import writer as writer_module

    monkeypatch.setattr(writer_module, "get_model_provider", factory)
    writer_provider, writer_model = WriterProjectionService()._provider(
        session, project.id, None, None, settings,
    )
    assert writer_provider is fake
    assert writer_model == config.writer_model
    assert factory_calls[1][1] == {
        "timeout_seconds": config.request_timeout_seconds,
        "max_retries": config.max_retries,
        "rate_limit_per_minute": config.rate_limit_per_minute,
    }

    connection_args, _ = factory_calls[0]
    writer_args, _ = factory_calls[1]
    connection_route = (connection_args[1], connection_args[2], generated_models[0])
    writer_route = (writer_args[1], writer_args[2], writer_model)
    assert connection_route == writer_route == (
        config.provider,
        config.base_url,
        config.writer_model,
    )
    assert connection_args[3] == writer_args[3] == "synthetic-project-key"


def test_phase07_connection_test_is_single_use_and_writes_only_safe_ledger(tmp_path, session, monkeypatch):
    from pathlib import Path
    from app.literary_evaluation import experiment_design_fingerprint
    from app.literary_experiment_runner import CONDITION_ORDER, create_chapter_units

    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", Fernet.generate_key().decode())
    project = Project(name="Isolated Phase 7 connection workspace")
    session.add(project); session.commit()
    fake = FakeModelProvider("连接成功。")
    provider_options = {}
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))

    def factory(*args, **kwargs):
        provider_options.update(kwargs)
        return fake

    monkeypatch.setattr(api_module, "get_model_provider", factory)
    pilot = Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json"
    experiment_root = tmp_path / "frozen-pilot"
    experiment_root.mkdir()
    manifest = pilot.read_bytes()
    (experiment_root / "pilot-manifest.json").write_bytes(manifest)
    record = json.loads((Path(__file__).parents[3] / "research/evaluation/experiment-record-template.json").read_text(encoding="utf-8"))
    record["system_revision"] = "a" * 40
    record["corpus_manifest"] = "pilot-manifest.json"
    record["corpus_manifest_sha256"] = hashlib.sha256(manifest).hexdigest()
    record["generation"].update({
        "model_provider": "openai_compatible",
        "model_name": "deepseek-v4.1-flash",
        "prompt_fingerprint": "frozen-condition-prompts",
        "sampling": {"temperature": 0.7, "top_p": 0.9, "seed": 731},
        "per_condition_token_budget": 100000,
        "failure_and_retry_policy": "record all outcomes",
        "condition_model_names": {condition: "deepseek-v4.1-flash" for condition in CONDITION_ORDER},
        "condition_prompt_fingerprints": {condition: f"prompt-{condition}" for condition in CONDITION_ORDER},
        "condition_implementation_fingerprints": {condition: (str(index + 1) * 64) for index, condition in enumerate(CONDITION_ORDER)},
    })
    record = create_chapter_units(record)
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    record["connection_test"] = {
        "provider": "openai_compatible", "base_url": "https://newapi.moeraku.com/v1",
        "model": "deepseek-v4.1-flash", "project_id": project.id,
        "max_requests": 1, "max_output_tokens": 64, "retry_limit": 0,
        "hard_cny_limit": 10.0,
        "provider_account_hard_cap_confirmed_by_author": False,
        "status": "NOT_STARTED", "attempts": [],
    }
    record_path = experiment_root / "experiment.json"
    record_path.write_text(json.dumps(record), encoding="utf-8")
    monkeypatch.setenv("LITERARY_EXPERIMENT_ROOT", str(experiment_root))
    client = TestClient(app)
    payload = {
        "provider": "openai_compatible",
        "base_url": "https://newapi.moeraku.com/v1",
        "model": "deepseek-v4.1-flash",
        "api_key": "synthetic-test-key",
    }

    configured = client.put(
        f"/projects/{project.id}/model-config",
        json={
            "provider": "openai_compatible",
            "base_url": "https://newapi.moeraku.com/v1",
            "single_model_mode": True,
            "shared_model": "deepseek-v4.1-flash",
            "writer_model": "deepseek-v4.1-flash",
            "api_key": "synthetic-test-key",
        },
    )
    assert configured.status_code == 200, configured.text
    model_config = client.get(f"/projects/{project.id}/model-config")
    assert model_config.status_code == 200
    assert model_config.json()["literary_experiment_workspace"] is True
    assert model_config.json()["literary_experiment_connection_test"]["attempt_count"] == 0
    unrelated_project = Project(name="Unrelated project during Phase 7 test")
    session.add(unrelated_project); session.commit()
    unrelated_saved = client.put(
        f"/projects/{unrelated_project.id}/model-config",
        json={"provider": "openai_compatible", "base_url": "https://unrelated.example/v1", "writer_model": "unrelated-model"},
    )
    assert unrelated_saved.status_code == 200, unrelated_saved.text
    unrelated_config = client.get(f"/projects/{unrelated_project.id}/model-config")
    assert unrelated_config.status_code == 200
    assert unrelated_config.json().get("literary_experiment_workspace") is not True

    first = client.post(f"/projects/{project.id}/model-config/test-generation", json=payload)
    assert first.status_code == 200, first.text
    response = first.json()
    assert response["model"] == "deepseek-v4.1-flash"
    assert response["response"] == "连接成功。"
    assert response["provider_cost_status"] == "UNKNOWN"
    assert response["usage"]["usage_status"] == "UNKNOWN"
    assert provider_options["max_retries"] == 0
    assert provider_options["max_tokens"] == 64
    assert provider_options["include_sampling"] is False
    assert fake.calls == 1

    ledger_path = experiment_root / "connection-test.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    experiment = json.loads(record_path.read_text(encoding="utf-8"))
    assert ledger["attempt_count"] == 1
    assert ledger["attempts"][0]["status"] == "SUCCEEDED"
    assert ledger["attempts"][0]["response_text"] == "连接成功。"
    assert experiment["connection_test"]["status"] == "SUCCEEDED"
    assert experiment["connection_test"]["provider_account_hard_cap_confirmed_by_author"] is False
    assert ledger["attempts"][0]["provider_account_cap_confirmed_by_author"] is False
    assert "synthetic-test-key" not in ledger_path.read_text(encoding="utf-8")
    assert "synthetic-test-key" not in record_path.read_text(encoding="utf-8")

    second = client.post(f"/projects/{project.id}/model-config/test-generation", json=payload)
    assert second.status_code == 409
    assert second.json()["detail"]["code"] == "EXPERIMENT_CONNECTION_TEST_ALREADY_USED"
    assert fake.calls == 1


def test_generation_preview_can_run_before_project_creation(monkeypatch):
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", Fernet.generate_key().decode())
    fake = FakeModelProvider('{"ok":true}')
    monkeypatch.setattr(api_module, "get_model_provider", lambda *args, **kwargs: fake)
    response = TestClient(app).post("/model-config/test-generation", json={"provider": "openai_compatible", "base_url": "https://tokenrhythm.studio/v1", "model": "deepseek-v4-pro", "api_key": "temporary-key"})
    assert response.status_code == 200
    assert response.json()["model"] == "deepseek-v4-pro"
    assert fake.calls == 1


def test_model_setup_loads_credential_master_key_from_settings_env_file(tmp_path, monkeypatch):
    from app.settings import Settings, get_credential_master_key

    key = Fernet.generate_key().decode()
    settings_file = tmp_path / ".env"
    settings_file.write_text(f"AI_CREDENTIAL_MASTER_KEY={key}\n", encoding="utf-8")
    monkeypatch.delenv("AI_CREDENTIAL_MASTER_KEY", raising=False)
    configured = Settings(_env_file=settings_file)
    assert get_credential_master_key(configured) == key


@pytest.mark.parametrize("project_scoped", [False, True])
def test_model_preflight_reports_unavailable_credential_storage_before_provider_call(session, monkeypatch, project_scoped):
    monkeypatch.delenv("AI_CREDENTIAL_MASTER_KEY", raising=False)
    project = Project(name="Vault preflight")
    session.add(project); session.commit()
    fake = FakeModelProvider('{"ok":true}')
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    monkeypatch.setattr(api_module, "get_model_provider", lambda *args, **kwargs: fake)
    monkeypatch.setattr(api_module, "get_settings", lambda: Settings(_env_file=None))
    path = f"/projects/{project.id}/model-config/test-generation" if project_scoped else "/model-config/test-generation"
    response = TestClient(app).post(path, json={
        "provider": "openai_compatible", "base_url": "https://provider.example/v1",
        "model": "fake-model", "api_key": "synthetic-test-key",
    })
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED"
    assert fake.calls == 0


def test_project_model_preflight_without_key_returns_actionable_error(session, monkeypatch):
    monkeypatch.setattr(api_module, "get_settings", lambda: Settings(_env_file=None))
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    project = Project(name="Missing model key")
    session.add(project); session.commit()
    fake = FakeModelProvider('{"ok":true}')
    monkeypatch.setattr(api_module, "get_model_provider", lambda *args, **kwargs: fake)
    response = TestClient(app).post(f"/projects/{project.id}/model-config/test-generation", json={
        "provider": "openai_compatible", "base_url": "https://provider.example/v1", "model": "fake-model",
    })
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MODEL_PROVIDER_NOT_CONFIGURED"
    assert fake.calls == 0

def test_generation_preflight_reports_lost_master_key_for_saved_credential(session, monkeypatch):
    master_key = Fernet.generate_key().decode()
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    project = Project(name="Saved credential preflight")
    session.add(project); session.flush()
    session.add(ProjectModelConfig(project_id=project.id, provider="openai_compatible", base_url="https://provider.example/v1", writer_model="fake-model"))
    session.add(ProjectProviderCredential(
        project_id=project.id, purpose=ProviderCredentialPurpose.GENERATION,
        secret_ciphertext=CredentialVault(master_key).encrypt("synthetic-key"),
        secret_fingerprint="synthetic-fingerprint", secret_hint="....key",
    ))
    session.commit()
    monkeypatch.delenv("AI_CREDENTIAL_MASTER_KEY", raising=False)
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    monkeypatch.setattr(api_module, "get_settings", lambda: Settings(_env_file=None))
    fake = FakeModelProvider('{"ok":true}')
    monkeypatch.setattr(api_module, "get_model_provider", lambda *args, **kwargs: fake)

    response = TestClient(app).post(f"/projects/{project.id}/model-config/test-generation", json={})

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED"
    assert fake.calls == 0
