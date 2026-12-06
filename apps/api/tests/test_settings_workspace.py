from pathlib import Path

import pytest
from cryptography.fernet import Fernet

from app.embeddings import CredentialVault
from app.settings import Settings, get_credential_master_key, get_settings


@pytest.fixture(autouse=True)
def isolated_settings(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("AI_CREDENTIAL_MASTER_KEY", raising=False)
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)
    monkeypatch.setitem(Settings.model_config, "env_file", ".env")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def write_master_key(path: Path, key: str) -> None:
    path.write_text(f"AI_CREDENTIAL_MASTER_KEY={key}\n", encoding="utf-8")


def test_workspace_vault_loads_from_absolute_workspace_when_cwd_differs(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    workspace_key = Fernet.generate_key().decode("ascii")
    write_master_key(workspace / ".env", workspace_key)
    write_master_key(tmp_path / ".env", Fernet.generate_key().decode("ascii"))
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))

    configured_key = get_credential_master_key(get_settings())

    ciphertext = CredentialVault(workspace_key).encrypt("synthetic-provider-key")
    assert CredentialVault(configured_key).decrypt(ciphertext) == "synthetic-provider-key"


def test_default_dotenv_keeps_cwd_behavior_without_workspace(tmp_path):
    cwd_key = Fernet.generate_key().decode("ascii")
    write_master_key(tmp_path / ".env", cwd_key)

    uses_cwd_key = get_credential_master_key(get_settings()) == cwd_key
    assert uses_cwd_key


@pytest.mark.parametrize("has_workspace_dotenv", [False, True])
def test_workspace_never_falls_back_to_unrelated_cwd_vault(tmp_path, monkeypatch, has_workspace_dotenv):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    if has_workspace_dotenv:
        (workspace / ".env").write_text("AI_PROVIDER=disabled\n", encoding="utf-8")
    write_master_key(tmp_path / ".env", Fernet.generate_key().decode("ascii"))
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))

    vault_configured = bool(get_credential_master_key(get_settings()))
    assert not vault_configured


def test_nonexistent_workspace_never_falls_back_to_cwd_vault(tmp_path, monkeypatch):
    write_master_key(tmp_path / ".env", Fernet.generate_key().decode("ascii"))
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(tmp_path / "absent-workspace"))

    vault_configured = bool(get_credential_master_key(get_settings()))
    assert not vault_configured


@pytest.mark.parametrize("workspace_value", ["", "   "])
def test_empty_workspace_setting_fails_before_reading_cwd_dotenv(tmp_path, monkeypatch, workspace_value):
    write_master_key(tmp_path / ".env", Fernet.generate_key().decode("ascii"))
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", workspace_value)

    with pytest.raises(ValueError, match="^TIDAL_ECHO_WORKSPACE_ROOT_INVALID$"):
        get_settings()


def test_explicit_dotenv_disable_stays_disabled_with_workspace(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_master_key(workspace / ".env", Fernet.generate_key().decode("ascii"))
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setitem(Settings.model_config, "env_file", None)

    vault_configured = bool(get_credential_master_key(get_settings()))
    assert not vault_configured


def test_explicit_settings_dotenv_takes_priority_over_workspace(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_master_key(workspace / ".env", Fernet.generate_key().decode("ascii"))
    explicit_key = Fernet.generate_key().decode("ascii")
    explicit_env = tmp_path / "explicit.env"
    write_master_key(explicit_env, explicit_key)
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setitem(Settings.model_config, "env_file", str(explicit_env))

    uses_explicit_key = get_credential_master_key(get_settings()) == explicit_key
    assert uses_explicit_key


def test_process_key_keeps_priority_over_workspace_dotenv(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_master_key(workspace / ".env", Fernet.generate_key().decode("ascii"))
    process_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", process_key)

    uses_process_key = get_credential_master_key(get_settings()) == process_key
    assert uses_process_key
