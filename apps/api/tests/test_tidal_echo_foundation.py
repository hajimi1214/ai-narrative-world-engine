import importlib.util
from pathlib import Path

import pytest


def _foundation_module(monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(Path.cwd()))
    path = Path(__file__).parents[1] / "scripts" / "initialize_tidal_echo_foundation.py"
    spec = importlib.util.spec_from_file_location("initialize_tidal_echo_foundation", path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def test_foundation_update_preserves_only_empty_failed_run_branch_shells(monkeypatch):
    module = _foundation_module(monkeypatch)
    shell = {
        "active": True,
        "status": "DRAFT",
        "content": None,
        "word_count": 0,
        "source_scene_ids": [],
        "world_branch_id": "candidate-branch",
        "pending_world_branch_id": "candidate-branch",
    }

    assert module._only_empty_branch_shells([shell])
    assert module._only_empty_branch_shells([])
    assert not module._only_empty_branch_shells([{**shell, "content": "正文"}])
    assert not module._only_empty_branch_shells([{**shell, "current_writer_draft_id": "draft"}])
    assert not module._only_empty_branch_shells([{**shell, "status": "ADOPTED"}])
    assert not module._only_empty_branch_shells([{**shell, "active": False}])
    assert not module._only_empty_branch_shells([{**shell, "world_branch_id": None, "pending_world_branch_id": None}])


def test_foundation_entity_context_merge_preserves_existing_profile_and_rejects_conflicts(monkeypatch):
    module = _foundation_module(monkeypatch)
    entity = next(item for item in module.WORLD_ENTITIES if item["key"] == "tide_mirror")
    existing = {"purpose": "existing system profile", "tidal_echo_key": "tide_mirror"}

    merged = module._merge_tidal_echo_entity_context(existing, entity)

    assert merged["purpose"] == "existing system profile"
    assert merged["tidal_echo_key"] == "tide_mirror"
    assert merged["initial_public_alarm_records"] == entity["profile"]["initial_public_alarm_records"]
    with pytest.raises(RuntimeError, match="TIDAL_ECHO_ENTITY_CONTEXT_CONFLICT"):
        module._merge_tidal_echo_entity_context(
            {**existing, "initial_public_alarm_records": [{"alarm_id": "unapproved"}]},
            entity,
        )
