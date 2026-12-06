from functools import lru_cache
import os
from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", repr=False)

    ai_provider: str = "disabled"
    ai_base_url: str = "https://tokenrhythm.studio/v1"
    ai_api_key: SecretStr | None = None
    ai_credential_master_key: SecretStr | None = None
    ai_character_model: str = "deepseek-v4-pro"
    ai_world_model: str = "deepseek-v4-pro"
    ai_director_model: str = "deepseek-v4-pro"
    ai_repair_model: str = "deepseek-v4-pro"
    ai_writer_model: str = "deepseek-v4-pro"
    ai_critic_model: str = "deepseek-v4-pro"
    ai_embedding_provider: str = "openai_compatible"
    ai_embedding_base_url: str = ""
    ai_embedding_api_key: SecretStr | None = None
    ai_embedding_model: str = ""
    ai_embedding_dimension: int | None = None
    ai_timeout_seconds: float = 120.0
    ai_max_output_tokens: int | None = Field(default=None, gt=0)
    ai_temperature: float | None = Field(default=None, ge=0, le=2)
    ai_top_p: float | None = Field(default=None, gt=0, le=1)
    ai_seed: int | None = None
    character_actor_mode: str = "heuristic"


@lru_cache
def get_settings() -> Settings:
    workspace_root = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    if workspace_root is not None and Settings.model_config.get("env_file") == ".env":
        if not workspace_root.strip():
            raise ValueError("TIDAL_ECHO_WORKSPACE_ROOT_INVALID")
        # Isolated workspaces keep their vault key outside the repository dotenv.
        return Settings(_env_file=Path(workspace_root).resolve() / ".env")
    return Settings()


def get_credential_master_key(settings: Settings | None = None) -> str | None:
    environment_key = os.getenv("AI_CREDENTIAL_MASTER_KEY")
    if environment_key:
        return environment_key
    settings = settings or get_settings()
    return settings.ai_credential_master_key.get_secret_value() if settings.ai_credential_master_key else None
