import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from fastapi import HTTPException

from app.ai.errors import MODEL_PROVIDER_NOT_CONFIGURED, ModelProviderError
from app.ai import factory as provider_factory
from app import api as api_module
from app.db import Base
from app.embeddings import OpenAICompatibleEmbeddingProvider
from app.model_router import ModelRouter
from app.models import Project, ProjectModelConfig
from app.settings import Settings
import app.main as main_module


def test_safe_preview_blocks_generation_provider_before_construction(monkeypatch):
    monkeypatch.setenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", "1")
    constructed = []
    monkeypatch.setattr(
        provider_factory,
        "OpenAICompatibleProvider",
        lambda *args, **kwargs: constructed.append((args, kwargs)),
    )

    with pytest.raises(ModelProviderError) as error:
        provider_factory.get_model_provider(
            Settings(_env_file=None),
            provider="openai_compatible",
            base_url="https://provider.example/v1",
            api_key="x",
        )

    assert error.value.code == MODEL_PROVIDER_NOT_CONFIGURED
    assert error.value.accounted_calls == 0
    assert constructed == []


def test_safe_preview_blocks_embedding_before_http_post(monkeypatch):
    monkeypatch.setenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", "1")

    class FakeClient:
        def __init__(self):
            self.posts = 0

        def post(self, *args, **kwargs):
            self.posts += 1
            raise AssertionError("safe preview must not send embedding requests")

    client = FakeClient()
    provider = OpenAICompatibleEmbeddingProvider(
        "https://provider.example/v1", "synthetic-test-key", client=client,
    )

    with pytest.raises(ModelProviderError) as error:
        provider.embed(["synthetic input"], "synthetic-embedding-model")

    assert error.value.code == MODEL_PROVIDER_NOT_CONFIGURED
    assert error.value.accounted_calls == 0
    assert client.posts == 0


def test_safe_preview_skips_local_worker_but_default_mode_starts_it(monkeypatch):
    started = []
    monkeypatch.setattr(main_module.auto_director_worker, "start", lambda: started.append(True))

    monkeypatch.setenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", "1")
    main_module.start_local_workers()
    assert started == []

    monkeypatch.delenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", raising=False)
    main_module.start_local_workers()
    assert started == [True]


def test_default_mode_keeps_project_model_route_override(monkeypatch):
    monkeypatch.delenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", raising=False)
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    try:
        with sessionmaker(bind=engine, expire_on_commit=False)() as db:
            project = Project(name="Synthetic safe preview route")
            db.add(project)
            db.flush()
            db.add(ProjectModelConfig(
                project_id=project.id,
                provider="openai_compatible",
                base_url="https://provider.example/v1",
                single_model_mode=False,
                writer_model="synthetic-writer-model",
            ))
            db.flush()

            route = ModelRouter().resolve(
                db, project.id, Settings(_env_file=None, ai_provider="disabled"), "WRITER",
            )

        assert (route.provider, route.base_url, route.model) == (
            "openai_compatible", "https://provider.example/v1", "synthetic-writer-model",
        )
    finally:
        engine.dispose()


def test_safe_preview_embedding_test_endpoint_preserves_provider_error(monkeypatch):
    monkeypatch.setenv("TIDAL_ECHO_SAFE_PREVIEW_MODE", "1")
    monkeypatch.setattr(
        "app.tidal_echo_connection.assert_tidal_echo_spend_active",
        lambda _project_id: None,
    )
    monkeypatch.setattr(
        "app.tidal_echo_connection.wrap_tidal_echo_embedding_provider",
        lambda provider, _project_id: provider,
    )
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    try:
        with sessionmaker(bind=engine, expire_on_commit=False)() as db:
            project = Project(name="Synthetic safe preview endpoint")
            db.add(project)
            db.flush()

            with pytest.raises(HTTPException) as error:
                api_module.test_embedding_config(
                    project.id,
                    api_module.Payload(
                        provider="openai_compatible",
                        base_url="https://provider.example/v1",
                        model="synthetic-embedding-model",
                        dimension=2,
                        api_key="x",
                    ),
                    db,
                )

        assert error.value.status_code == 409
        assert error.value.detail["code"] == MODEL_PROVIDER_NOT_CONFIGURED
    finally:
        engine.dispose()
