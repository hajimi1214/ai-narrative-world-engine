from .errors import MODEL_PROVIDER_NOT_CONFIGURED, MODEL_PROVIDER_UNSUPPORTED, ModelProviderError
from .openai_compatible import OpenAICompatibleProvider
from ..settings import Settings
import json
import os
from pathlib import Path


def get_model_provider(
    settings: Settings,
    provider: str | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    timeout_seconds: float | None = None,
    max_retries: int = 0,
    rate_limit_per_minute: int = 0,
    *,
    include_sampling: bool = True,
    max_tokens: int | None = None,
    thinking: dict[str, str] | None = None,
    record_tidal_echo: bool = True,
):
    if os.getenv("TIDAL_ECHO_SAFE_PREVIEW_MODE") == "1":
        raise ModelProviderError(MODEL_PROVIDER_NOT_CONFIGURED, accounted_calls=0)
    selected_provider = provider or settings.ai_provider
    selected_base_url = base_url or settings.ai_base_url
    if selected_provider == "openai_compatible":
        key = api_key or (settings.ai_api_key.get_secret_value() if settings.ai_api_key else None)
        if not key:
            raise ModelProviderError(MODEL_PROVIDER_NOT_CONFIGURED, accounted_calls=0)
        model_provider = OpenAICompatibleProvider(
            selected_base_url,
            key,
            timeout_seconds or settings.ai_timeout_seconds,
            max_retries=max_retries,
            rate_limit_per_minute=rate_limit_per_minute,
            temperature=settings.ai_temperature if include_sampling else None,
            top_p=settings.ai_top_p if include_sampling else None,
            seed=settings.ai_seed if include_sampling else None,
            max_tokens=max_tokens if max_tokens is not None else settings.ai_max_output_tokens,
            thinking=thinking,
        )
        workspace = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
        if workspace and record_tidal_echo:
            from ..tidal_echo_connection import TidalEchoProviderRecorder

            summary_path = Path(workspace) / "workspace-summary.json"
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
            return TidalEchoProviderRecorder(model_provider, Path(workspace), summary["project_id"])
        return model_provider
    if selected_provider == "disabled":
        raise ModelProviderError(MODEL_PROVIDER_NOT_CONFIGURED, accounted_calls=0)
    raise ModelProviderError(MODEL_PROVIDER_UNSUPPORTED, accounted_calls=0)
