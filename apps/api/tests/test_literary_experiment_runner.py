from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api_module
import app.auto_director as auto_module
import app.db as db_module
import app.runtime as runtime_module
from app.auto_director_worker import AutoDirectorWorker
from app.db import Base
from app.embeddings import CredentialVault
from app.literary_evaluation import experiment_design_fingerprint, validate_experiment_record
from app.literary_experiment_runner import (
    CONDITION_ORDER,
    create_chapter_units,
    create_legacy_baseline_project,
    experiment_plan_from_task,
    finish_chapter_attempt,
    finish_connection_test,
    load_frozen_task,
    previous_condition_context,
    project_writer_context,
    reconcile_experiment_cost,
    reserve_connection_test,
    start_chapter_attempt,
    task_cast_and_location,
)
from app.main import app
from app.model_router import ProviderCredentialResolver
from app.models import (
    AutoDirectorRun,
    Character,
    Project,
    ProjectModelConfig,
    ProjectProviderCredential,
    ProviderCredentialPurpose,
)
from app.writer import WriterChapterSourceBuilder, WriterContextBuilder, WriterPromptBuilder
from app.planning import chapter_task_quality_errors


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


def record_template() -> dict:
    root = Path(__file__).parents[3]
    return json.loads((root / "research/evaluation/experiment-record-template.json").read_text(encoding="utf-8"))


def configured_record() -> dict:
    record = record_template()
    record["system_revision"] = "a" * 40
    runtime_provenance = {
        "python_implementation": "CPython",
        "python_version": "3.12.0",
        "platform": "Synthetic-test-platform",
        "api_source_tree_sha256": "b" * 64,
        "dependency_files_sha256": {"pyproject.toml": "c" * 64, "uv.lock": "d" * 64},
        "entrypoint_sha256": {
            "apps/api/scripts/prepare_phase07_experiment_workspace.py": "e" * 64,
            "apps/api/scripts/run_phase07_chapter.py": "f" * 64,
            "apps/api/scripts/run_phase07_c_engine_chapter.py": "1" * 64,
        },
        "runtime_support_files_sha256": {
            "apps/api/alembic.ini": "2" * 64,
            "apps/api/alembic/script.py.mako": "3" * 64,
        },
        "relevant_worktree_dirty": True,
    }
    runtime_provenance["fingerprint"] = hashlib.sha256(
        json.dumps(runtime_provenance, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    record["runtime_provenance"] = runtime_provenance
    record["generation"].update({
        "model_provider": "openai_compatible",
        "model_name": "deepseek-v4.1-flash-1017",
        "prompt_fingerprint": "condition-specific",
        "sampling": {"temperature": 0.7, "top_p": 0.9, "seed": 731},
        "per_condition_token_budget": 100000,
        "failure_and_retry_policy": "one persisted attempt at a time; keep all outcomes",
        "condition_model_names": {condition: "deepseek-v4.1-flash-1017" for condition in CONDITION_ORDER},
        "condition_prompt_fingerprints": {condition: f"prompt:{condition}" for condition in CONDITION_ORDER},
        "condition_implementation_fingerprints": {
            condition: hashlib.sha256(condition.encode()).hexdigest()
            for condition in CONDITION_ORDER
        },
    })
    return record


def test_runtime_provenance_fingerprints_code_dependencies_and_entrypoints():
    repository_root = Path(__file__).parents[3]
    script_path = repository_root / "apps/api/scripts/prepare_phase07_experiment_workspace.py"
    spec = importlib.util.spec_from_file_location("phase07_workspace_preparer", script_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    provenance = module._runtime_provenance(repository_root)
    record = create_chapter_units(configured_record())
    record["runtime_provenance"] = provenance
    record["status"] = "FROZEN"
    record["execution_status"] = "NOT_STARTED"
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)

    assert provenance["python_implementation"] == "CPython"
    assert len(provenance["api_source_tree_sha256"]) == 64
    assert set(provenance["dependency_files_sha256"]) == {"pyproject.toml", "uv.lock"}
    assert len(provenance["entrypoint_sha256"]) == 3
    assert set(provenance["runtime_support_files_sha256"]) == {
        "apps/api/alembic.ini",
        "apps/api/alembic/script.py.mako",
    }
    assert type(provenance["relevant_worktree_dirty"]) is bool
    assert validate_experiment_record(record) == []

    record["runtime_provenance"]["dependency_files_sha256"]["uv.lock"] = "0" * 64
    assert any(issue["code"] == "EXPERIMENT_RUNTIME_PROVENANCE_FINGERPRINT_MISMATCH" for issue in validate_experiment_record(record))


def freeze_record(directory: Path) -> Path:
    directory.mkdir()
    record = create_chapter_units(configured_record())
    record["status"] = "FROZEN"
    record["execution_status"] = "NOT_STARTED"
    record["corpus_manifest"] = "pilot-manifest.json"
    record["connection_test"] = {
        "provider": "openai_compatible",
        "base_url": "https://newapi.moeraku.com/v1",
        "model": "deepseek-v4.1-flash-1017",
        "max_requests": 1,
        "max_output_tokens": 64,
        "retry_limit": 0,
        "hard_cny_limit": 10,
        "provider_account_hard_cap_confirmed_by_author": False,
        "status": "NOT_STARTED",
        "attempts": [],
    }
    record["connection_test_project_id"] = "temporary-connection-project"
    manifest = b'{"manifest":"synthetic-test"}\n'
    (directory / "pilot-manifest.json").write_bytes(manifest)
    record["corpus_manifest_sha256"] = hashlib.sha256(manifest).hexdigest()
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    path = directory / "experiment.json"
    path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def unit_id(task_id: str, condition: str, chapter_number: int) -> str:
    return f"{task_id}::{condition}::chapter-{chapter_number:02d}"


def test_experiment_plan_from_task_meets_contract_for_all_manifest_tasks():
    manifest_path = Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(manifest["tasks"]) == 4

    for task in manifest["tasks"]:
        character_ids, location = task_cast_and_location(task["id"])
        plan = experiment_plan_from_task(
            task, character_ids=character_ids, location=location,
        )
        chapters = plan["chapters"]
        assert len(chapters) == 3
        assert all(chapter["end_state"] for chapter in chapters)
        assert all(3 <= len(chapter["scene_beats"]) <= 6 for chapter in chapters)
        assert all(
            all(isinstance(beat, str) and beat.strip() for beat in chapter["scene_beats"])
            for chapter in chapters
        )
        assert chapter_task_quality_errors(chapters) == []

        empty_events_task = json.loads(json.dumps(task, ensure_ascii=False))
        for chapter in empty_events_task["chapters"]:
            chapter["must_events"] = []
        with pytest.raises(ValueError, match="LITERARY_EXPERIMENT_TASK_INVALID"):
            experiment_plan_from_task(
                empty_events_task, character_ids=character_ids, location=location,
            )

    malformed_events_task = json.loads(json.dumps(manifest["tasks"][0], ensure_ascii=False))
    malformed_events_task["chapters"][0]["must_events"] = {"event": "wrong container"}
    character_ids, location = task_cast_and_location(malformed_events_task["id"])
    with pytest.raises(ValueError, match="LITERARY_EXPERIMENT_TASK_INVALID"):
        experiment_plan_from_task(
            malformed_events_task, character_ids=character_ids, location=location,
        )


@pytest.mark.parametrize(
    ("objective", "conflict"),
    [("  ", "对手拒绝交出记录"), ("确认潮汐记录", "\t")],
    ids=["blank-objective", "blank-conflict"],
)
def test_chapter_task_quality_errors_rejects_blank_objective_or_conflict(objective, conflict):
    chapter = {
        "number": 1,
        "objective": objective,
        "conflict": conflict,
        "end_state": {"planned_outcome": "留下可核对的记录"},
        "scene_beats": ["建立现场", "核对证据", "形成选择"],
    }

    errors = chapter_task_quality_errors([chapter])

    assert any(error["code"] == "CHAPTER_TASK_INCOMPLETE" for error in errors)


@pytest.mark.parametrize(
    "scene_beats",
    [
        "建立现场",
        ["建立现场", "  ", "形成选择"],
        ["建立现场", {}, "形成选择"],
        ["建立现场", {"aliases": ["仅别名"]}, "形成选择"],
        [
            "建立现场",
            {"event_ref": "beat-2", "label": "核对证据", "aliases": ["证据", 7]},
            "形成选择",
        ],
    ],
    ids=[
        "non-list",
        "blank-beat",
        "empty-object",
        "object-without-event-ref-or-label",
        "aliases-with-non-string-member",
    ],
)
def test_chapter_task_quality_errors_rejects_malformed_scene_beats(scene_beats):
    chapter = {
        "number": 1,
        "objective": "确认潮汐记录",
        "conflict": "对手拒绝交出记录",
        "end_state": {"planned_outcome": "留下可核对的记录"},
        "scene_beats": scene_beats,
    }

    errors = chapter_task_quality_errors([chapter])

    assert any(error["code"] == "SCENE_BEATS_INCOMPLETE" for error in errors)


def test_chapter_task_quality_errors_accepts_valid_structured_scene_beats():
    chapter = {
        "number": 1,
        "objective": "确认潮汐记录",
        "conflict": "对手拒绝交出记录",
        "end_state": {"planned_outcome": "留下可核对的记录"},
        "scene_beats": [
            {"event_ref": "beat-1", "label": "建立现场", "aliases": ["抵达"]},
            "核对证据",
            {"event_ref": "beat-3", "label": "形成选择"},
        ],
    }

    assert chapter_task_quality_errors([chapter]) == []


def reconcile_zero_cost(record_path: Path) -> None:
    reconcile_experiment_cost(
        record_path,
        connection_test_billed_cost_cny=0,
        total_billed_cost_cny=0,
        provider_account_cap_cny=300,
        provider_account_spend_cny=0,
        attempt_billed_costs=[],
    )


def test_frozen_experiment_creates_exact_36_chapter_unit_grid():
    record = create_chapter_units(configured_record())

    assert len(record["chapter_units"]) == 36
    assert len(record["outputs"]) == 12
    assert {unit["condition"] for unit in record["chapter_units"]} == set(CONDITION_ORDER)
    assert {unit["status"] for unit in record["chapter_units"]} == {"NOT_STARTED"}
    assert not validate_experiment_record(record)


def test_frozen_task_loader_uses_hash_verified_manifest_and_checks_snapshot(tmp_path: Path):
    record_path = freeze_record(tmp_path / "run")
    manifest_path = Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json"
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    local_manifest_path = record_path.parent / "pilot-manifest.json"
    local_manifest_path.write_bytes(manifest_bytes)

    record = json.loads(record_path.read_text(encoding="utf-8"))
    record["tasks"] = [{
        "id": task["id"],
        "chapters": len(task["chapters"]),
        "genre": task["genre"],
    } for task in manifest["tasks"]]
    record["corpus_manifest"] = "pilot-manifest.json"
    record["corpus_manifest_sha256"] = hashlib.sha256(manifest_bytes).hexdigest()
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    record_path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")

    task = load_frozen_task(record_path, record, "mist_harbor_identity")
    assert task["id"] == "mist_harbor_identity"
    assert isinstance(task["chapters"], list)
    assert len(task["chapters"]) == 3
    assert task["premise"]

    local_manifest_path.write_bytes(manifest_bytes + b" ")
    with pytest.raises(ValueError, match="EXPERIMENT_CORPUS_MANIFEST_FINGERPRINT_MISMATCH"):
        load_frozen_task(record_path, record, "mist_harbor_identity")


def test_writer_conditions_are_distinct_and_c_preserves_native_engine_context():
    safe_scenes = [{
        "scene_id": "scene-1",
        "ordinal": 1,
        "location": "archive",
        "participants": ["character-1"],
        "legacy_facts": [],
        "legacy_result": {},
        "binding_id": None,
        "checkpoint_id": None,
        "turns": [],
        "resolutions": [],
        "state_delta_items": [],
        "state_changes": [],
    }]
    context = {
        "writing_rules": {"tone": "same writer contract"},
        "chapter": {"id": "chapter-2", "number": 2},
        "formal_history": {"scenes": safe_scenes},
        "planning_task": {"objective": "same outline"},
        "rendering_contract": {"pov_mode": "THIRD_PERSON_LIMITED"},
        "source_manifest": {"protocol": "writer", "scenes": safe_scenes},
        "fingerprints": {"source": "same"},
        "renderable_source_refs": [{"source_type": "SCENE", "source_id": "scene-1"}],
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_id": "character-1",
    }
    common_text = [{"chapter_number": 1, "text": "完整上一章正文。"}]
    a = {"condition": "A_BASELINE", "chapter_number": 2, "prior_chapter_texts": common_text}
    b = {
        "condition": "B_MEMORY",
        "chapter_number": 2,
        "prior_chapter_texts": common_text,
        "prior_chapter_summaries": [{"chapter_number": 1, "summary": "简短摘要。"}],
        "character_memories": [{"character_id": "character-1", "memory": "角色记忆。"}],
    }
    c = {"condition": "C_ENGINE", "chapter_number": 2}
    normalize = __import__("app.literary_experiment_runner", fromlist=["normalize_writer_experiment"]).normalize_writer_experiment
    messages_a = WriterPromptBuilder().build({**context, "literary_experiment": normalize(a)})
    messages_b = WriterPromptBuilder().build({**context, "literary_experiment": normalize(b)})
    messages_c = WriterPromptBuilder().build({**context, "literary_experiment": normalize(c)})
    context_a = json.loads(messages_a[1]["content"])["context"]
    context_b = json.loads(messages_b[1]["content"])["context"]
    context_c = json.loads(messages_c[1]["content"])["context"]

    assert messages_a[0]["content"] == messages_b[0]["content"]
    assert "完整上一章正文。" in json.dumps(context_a, ensure_ascii=False)
    assert "角色记忆" not in json.dumps(context_a, ensure_ascii=False)
    assert "角色记忆" in json.dumps(context_b, ensure_ascii=False)
    assert "formal_history" in context_c
    assert "literary_experiment_context" not in context_c
    assert "完整上一章正文。" not in json.dumps(context_c, ensure_ascii=False)


def test_ab_projector_fails_closed_if_engine_scene_state_is_present():
    scene = {
        "scene_id": "scene-1",
        "ordinal": 1,
        "location": "archive",
        "participants": [],
        "binding_id": "formal-binding",
        "checkpoint_id": "formal-checkpoint",
    }
    with pytest.raises(ValueError, match="LITERARY_EXPERIMENT_AB_REQUIRES_LEGACY_SCENES"):
        project_writer_context({"source_manifest": {"scenes": [scene]}}, {"condition": "A_BASELINE"})


def test_legacy_baseline_fixture_uses_frozen_tasks_and_separates_projects(session):
    manifest = json.loads((Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json").read_text(encoding="utf-8"))
    task = manifest["tasks"][0]
    project_a, chapters_a = create_legacy_baseline_project(session, task, "A_BASELINE", run_id="offline-test-a")
    project_b, chapters_b = create_legacy_baseline_project(session, task, "B_MEMORY", run_id="offline-test-b")
    session.flush()

    assert project_a.id != project_b.id
    assert [chapter.number for chapter in chapters_a] == [1]
    assert [chapter.number for chapter in chapters_b] == [1]
    assert chapters_a[0].world_branch_id is None
    assert chapters_a[0].pending_world_branch_id is None
    source = WriterChapterSourceBuilder().build(session, chapters_a[0].id)
    assert len(source["scenes"]) == 1
    context = WriterContextBuilder().build(
        session,
        source,
        {"pov_mode": "THIRD_PERSON_LIMITED"},
    )
    assert context["planning_task"]["must_events"] == task["chapters"][0]["must_events"]
    assert all(scene["legacy_source"] for scene in context["source_manifest"]["scenes"])
    from app.literary_experiment_runner import ensure_legacy_baseline_chapter
    second = ensure_legacy_baseline_chapter(session, project_a.id, task, 2)
    assert second.number == 2 and second.structure_status.value == "PROVISIONAL"
    assert second.pending_world_branch_id is None and second.source_world_branch_id is None


def test_chapter_attempts_preserve_failures_and_do_not_overwrite_completion(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    reconcile_zero_cost(path)
    target_id = unit_id("mist_harbor_identity", "A_BASELINE", 1)
    first = start_chapter_attempt(path, target_id, expected_cost_cny=1, expected_token_reserve=10000)
    finish_chapter_attempt(
        path, target_id, first["attempt_number"], status="FAILED",
        model_name="deepseek-v4.1-flash-1017", prompt_fingerprint="actual-prompt-failed",
        attempts=1, confirmed_tokens=400, unknown_usage_calls=0, reserved_tokens=0,
        elapsed_seconds=5, failure_code="MOCK_TIMEOUT",
    )
    record = json.loads(path.read_text(encoding="utf-8"))
    failed = next(item for item in record["chapter_units"] if item["unit_id"] == target_id)
    assert failed["status"] == "FAILED"
    assert failed["attempts"][0]["failure_code"] == "MOCK_TIMEOUT"

    reconcile_experiment_cost(
        path, connection_test_billed_cost_cny=0, total_billed_cost_cny=0.1,
        provider_account_cap_cny=300, provider_account_spend_cny=0.1,
        attempt_billed_costs=[{"unit_id": target_id, "attempt_number": 1, "billed_cost_cny": 0.1}],
    )
    retry = start_chapter_attempt(path, target_id, expected_cost_cny=1, expected_token_reserve=10000)
    prose = "林岚推开档案柜。纸边留下昨夜雨水的潮痕。"
    finish_chapter_attempt(
        path, target_id, retry["attempt_number"], status="COMPLETED",
        model_name="deepseek-v4.1-flash-1017", prompt_fingerprint="actual-prompt-retry",
        attempts=1, confirmed_tokens=500, unknown_usage_calls=0, reserved_tokens=0,
        elapsed_seconds=8, text=prose,
    )
    record = json.loads(path.read_text(encoding="utf-8"))
    completed = next(item for item in record["chapter_units"] if item["unit_id"] == target_id)
    assert [item["status"] for item in completed["attempts"]] == ["FAILED", "COMPLETED"]
    assert completed["attempts"][1]["text_sha256"] == hashlib.sha256(prose.encode()).hexdigest()
    assert completed["attempts"][0]["text_path"] is None
    with pytest.raises(ValueError, match="EXPERIMENT_CHAPTER_UNIT_ALREADY_COMPLETED"):
        start_chapter_attempt(path, target_id)


def test_only_one_chapter_unit_can_be_running_at_a_time(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    reconcile_zero_cost(path)
    first_id = unit_id("mist_harbor_identity", "A_BASELINE", 1)
    second_id = unit_id("mist_harbor_identity", "B_MEMORY", 1)
    start_chapter_attempt(path, first_id, expected_cost_cny=1, expected_token_reserve=10000)

    with pytest.raises(ValueError, match="EXPERIMENT_SINGLE_CONCURRENCY_REQUIRED"):
        start_chapter_attempt(path, second_id, expected_cost_cny=1, expected_token_reserve=10000)

    record = json.loads(path.read_text(encoding="utf-8"))
    second = next(item for item in record["chapter_units"] if item["unit_id"] == second_id)
    assert second["status"] == "NOT_STARTED"
    assert second["attempts"] == []


def test_unknown_or_unreconciled_cost_fails_closed_and_budget_accumulates(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    target_id = unit_id("mist_harbor_identity", "B_MEMORY", 1)
    with pytest.raises(ValueError, match="EXPERIMENT_COST_RECONCILIATION_REQUIRED"):
        start_chapter_attempt(path, target_id, expected_cost_cny=1, expected_token_reserve=1000)
    reconcile_zero_cost(path)
    record = json.loads(path.read_text(encoding="utf-8"))
    record["cost_control"]["total_billed_cost"] = 299.5
    record["cost_control"]["provider_account_spend"] = 299.5
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="EXPERIMENT_TOTAL_CNY_BUDGET_EXCEEDED"):
        start_chapter_attempt(path, target_id, expected_cost_cny=1, expected_token_reserve=1000)


def test_connection_test_is_persistently_single_use_and_cost_unknown(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    root = path.parent
    reserved = reserve_connection_test(
        root, project_id="temporary-connection-project",
        provider="openai_compatible", base_url="https://newapi.moeraku.com/v1",
        model="deepseek-v4.1-flash-1017",
    )
    assert reserved["max_output_tokens"] == 64
    assert reserved["retry_limit"] == 0
    assert reserved["provider_account_cap_confirmed_by_author"] is False
    record = json.loads(path.read_text(encoding="utf-8"))
    assert record["connection_test"]["provider_account_hard_cap_confirmed_by_author"] is False
    result = finish_connection_test(
        root, status="SUCCEEDED",
        usage={"usage_status": "UNKNOWN", "total_tokens": 0},
        elapsed_ms=123, request_id="mock-id", response_text="连接成功。",
        accounted_calls=1,
    )
    assert result["provider_cost_status"] == "UNKNOWN"
    record = json.loads(path.read_text(encoding="utf-8"))
    assert record["connection_test"]["provider_account_hard_cap_confirmed_by_author"] is False
    ledger = json.loads((root / "connection-test.json").read_text(encoding="utf-8"))
    assert ledger["attempt_count"] == 1
    with pytest.raises(ValueError, match="EXPERIMENT_CONNECTION_TEST_ALREADY_USED"):
        reserve_connection_test(
            root, project_id="temporary-connection-project",
            provider="openai_compatible", base_url="https://newapi.moeraku.com/v1",
            model="deepseek-v4.1-flash-1017",
        )


def test_connection_test_rejects_project_mismatch_before_writing_attempt(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    root = path.parent
    original_record = path.read_bytes()

    with pytest.raises(ValueError, match="EXPERIMENT_CONNECTION_PROJECT_MISMATCH"):
        reserve_connection_test(
            root, project_id="different-project",
            provider="openai_compatible", base_url="https://newapi.moeraku.com/v1",
            model="deepseek-v4.1-flash-1017",
        )

    assert not (root / "connection-test.json").exists()
    assert path.read_bytes() == original_record


@pytest.mark.parametrize(
    ("bound_project_id", "include_binding", "requested_project_id"),
    [
        pytest.param(None, False, None, id="missing-binding-and-none-request"),
        pytest.param(None, False, "temporary-connection-project", id="missing-binding-and-valid-request"),
        pytest.param(None, True, None, id="none-binding-and-none-request"),
        pytest.param("", True, "", id="empty-binding-and-empty-request"),
        pytest.param(" \t ", True, " \t ", id="whitespace-binding-and-whitespace-request"),
    ],
)
def test_connection_test_rejects_missing_project_binding_before_writing_attempt(
    tmp_path: Path,
    bound_project_id: str | None,
    include_binding: bool,
    requested_project_id: str | None,
):
    path = freeze_record(tmp_path / "run")
    root = path.parent
    record = json.loads(path.read_text(encoding="utf-8"))
    record.pop("connection_test_project_id")
    if include_binding:
        record["connection_test_project_id"] = bound_project_id
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    unbound_record = path.read_bytes()

    with pytest.raises(ValueError, match="EXPERIMENT_CONNECTION_PROJECT_MISMATCH"):
        reserve_connection_test(
            root, project_id=requested_project_id,
            provider="openai_compatible", base_url="https://newapi.moeraku.com/v1",
            model="deepseek-v4.1-flash-1017",
        )

    assert not (root / "connection-test.json").exists()
    assert path.read_bytes() == unbound_record


def test_connection_status_is_project_scoped_and_omits_response_body(tmp_path: Path):
    from app.literary_experiment_runner import connection_test_status

    path = freeze_record(tmp_path / "run")
    root = path.parent
    record = json.loads(path.read_text(encoding="utf-8"))
    record["connection_test_project_id"] = "temporary-connection-project"
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    path.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")

    reserve_connection_test(
        root, project_id="temporary-connection-project",
        provider="openai_compatible", base_url="https://newapi.moeraku.com/v1",
        model="deepseek-v4.1-flash-1017",
    )
    finish_connection_test(
        root, status="FAILED", upstream_status=401,
        error_code="MODEL_AUTH_FAILED", response_text="secret provider body",
        usage={"usage_status": "UNKNOWN", "unknown_usage_calls": 1},
        elapsed_ms=82, request_id="safe-request-id",
        provider_error_code="invalid_api_key",
        provider_error_type="authentication_error",
        provider_error_message="Invalid API key",
        accounted_calls=1,
    )

    status = connection_test_status(root, "temporary-connection-project")
    assert status["status"] == "FAILED"
    assert status["attempt_count"] == 1
    assert status["upstream_status"] == 401
    assert status["usage_status"] == "UNKNOWN"
    assert status["provider_cost_status"] == "UNKNOWN"
    assert status["elapsed_ms"] == 82
    assert status["request_id"] == "safe-request-id"
    assert status["provider_error_code"] == "invalid_api_key"
    assert status["provider_error_type"] == "authentication_error"
    assert status["provider_error_message"] == "Invalid API key"
    assert "response_text" not in status
    assert connection_test_status(root, "another-project") is None


def test_cost_reconciliation_requires_billed_cost_for_each_attempt(tmp_path: Path):
    path = freeze_record(tmp_path / "run")
    target_id = unit_id("mist_harbor_identity", "A_BASELINE", 1)
    reconcile_zero_cost(path)
    attempt = start_chapter_attempt(path, target_id, expected_cost_cny=1, expected_token_reserve=10000)
    finish_chapter_attempt(
        path, target_id, attempt["attempt_number"], status="COMPLETED",
        model_name="deepseek-v4.1-flash-1017", prompt_fingerprint="actual-prompt",
        attempts=1, confirmed_tokens=10, unknown_usage_calls=0, reserved_tokens=0,
        elapsed_seconds=1, text="正文。",
    )
    with pytest.raises(ValueError, match="EXPERIMENT_ATTEMPT_COSTS_INCOMPLETE"):
        reconcile_experiment_cost(
            path, connection_test_billed_cost_cny=0, total_billed_cost_cny=0,
            provider_account_cap_cny=300, provider_account_spend_cny=0,
            attempt_billed_costs=[],
        )
    cost = reconcile_experiment_cost(
        path, connection_test_billed_cost_cny=0, total_billed_cost_cny=0.1,
        provider_account_cap_cny=300, provider_account_spend_cny=0.1,
        attempt_billed_costs=[{"unit_id": target_id, "attempt_number": 1, "billed_cost_cny": 0.1}],
    )
    assert cost["status"] == "CONFIRMED"


def test_experiment_credential_copy_preserves_ciphertext_and_forces_embedding_off(session, monkeypatch):
    from cryptography.fernet import Fernet
    from app.literary_experiment_runner import copy_generation_config

    master_key = Fernet.generate_key().decode()
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    source = Project(name="source-config")
    target = Project(name="target-config")
    session.add_all([source, target])
    session.flush()
    source_config = ProjectModelConfig(
        project_id=source.id, provider="openai_compatible",
        base_url="https://newapi.moeraku.com/v1", single_model_mode=True,
        shared_model="deepseek-v4.1-flash-1017", max_retries=2,
        embedding_enabled=True, embedding_model="do-not-copy", embedding_dimension=3,
    )
    session.add(source_config)
    ciphertext = CredentialVault(master_key).encrypt("synthetic-api-key")
    session.add(ProjectProviderCredential(
        project_id=source.id, purpose=ProviderCredentialPurpose.GENERATION,
        secret_ciphertext=ciphertext, secret_fingerprint="synthetic-fingerprint",
        secret_hint="....key",
    ))
    session.flush()
    copy_generation_config(session, source.id, target.id, "deepseek-v4.1-flash-1017")
    copied_config = session.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == target.id))
    copied_credential = session.scalar(select(ProjectProviderCredential).where(ProjectProviderCredential.project_id == target.id))
    assert copied_credential.secret_ciphertext == ciphertext
    assert copied_config.max_retries == 0
    assert copied_config.embedding_enabled is False
    assert copied_config.embedding_model is None
    assert copied_config.shared_model == "deepseek-v4.1-flash-1017"


def test_frozen_36_chapter_scripts_run_and_reconcile_with_fake_provider(
    tmp_path: Path,
    monkeypatch,
    request: pytest.FixtureRequest,
):
    from cryptography.fernet import Fernet

    from app.ai.provider import ModelResult
    from app.main import app
    from app.models import Chapter
    from app.settings import Settings, get_settings

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    monkeypatch.setattr(db_module, "SessionLocal", Session)
    monkeypatch.setattr(api_module, "SessionLocal", Session)
    workspace_environment = (
        "DATABASE_URL",
        "LITERARY_EXPERIMENT_ROOT",
        "AI_PROVIDER",
        "AI_API_KEY",
        "AI_CREDENTIAL_MASTER_KEY",
        "AI_EMBEDDING_PROVIDER",
        "AI_EMBEDDING_API_KEY",
        "AI_MAX_OUTPUT_TOKENS",
    )
    original_environment = {
        variable: os.environ.get(variable)
        for variable in workspace_environment
    }
    original_cwd = Path.cwd()
    original_env_file_present = "env_file" in Settings.model_config
    original_env_file = Settings.model_config.get("env_file")

    def restore_workspace_process_state() -> None:
        for variable, value in original_environment.items():
            if value is None:
                os.environ.pop(variable, None)
            else:
                os.environ[variable] = value
        os.chdir(original_cwd)
        if original_env_file_present:
            Settings.model_config["env_file"] = original_env_file
        else:
            Settings.model_config.pop("env_file", None)
        get_settings.cache_clear()

    request.addfinalizer(restore_workspace_process_state)
    monkeypatch.setenv("AI_PROVIDER", "disabled")
    monkeypatch.setenv("AI_API_KEY", "")

    master_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("AI_CREDENTIAL_MASTER_KEY", master_key)
    get_settings.cache_clear()

    workspace = tmp_path / "tidal-run"
    workspace.mkdir()
    record_path = freeze_record(workspace / "frozen-pilot")
    manifest_path = Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["tasks"] = [{
        **task,
        "chapters": [
            {
                **chapter,
                "must_events": [
                    f"合成测试事件：第{chapter['number']}章继续运行"
                ],
                "forbidden_reveals": [],
            }
            for chapter in task["chapters"]
        ],
    } for task in manifest["tasks"]]
    manifest_bytes = json.dumps(manifest, ensure_ascii=False).encode("utf-8")
    (record_path.parent / "pilot-manifest.json").write_bytes(manifest_bytes)
    record = json.loads(record_path.read_text(encoding="utf-8"))
    record["tasks"] = [{
        "id": item["id"],
        "chapters": len(item["chapters"]),
        "genre": item["genre"],
    } for item in manifest["tasks"]]
    record["corpus_manifest_sha256"] = hashlib.sha256(manifest_bytes).hexdigest()
    record["frozen_design_fingerprint"] = experiment_design_fingerprint(record)
    record_path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    reconcile_zero_cost(record_path)

    (workspace / ".env").write_text(
        "\n".join([
            "AI_PROVIDER=disabled",
            "AI_API_KEY=",
            "AI_EMBEDDING_PROVIDER=disabled",
            "AI_EMBEDDING_API_KEY=",
            f"AI_CREDENTIAL_MASTER_KEY={master_key}",
            "AI_TIMEOUT_SECONDS=120",
            "AI_MAX_OUTPUT_TOKENS=4096",
        ]) + "\n",
        encoding="utf-8",
    )

    with Session() as db:
        source_project = Project(name="offline C_ENGINE source route")
        db.add(source_project)
        db.flush()
        db.add(ProjectModelConfig(
            project_id=source_project.id,
            provider="openai_compatible",
            base_url="https://newapi.moeraku.com/v1",
            single_model_mode=True,
            shared_model="deepseek-v4.1-flash-1017",
            max_retries=0,
            embedding_enabled=False,
        ))
        test_secret = "offline-fake-provider-key"
        db.add(ProjectProviderCredential(
            project_id=source_project.id,
            purpose=ProviderCredentialPurpose.GENERATION,
            secret_ciphertext=CredentialVault(master_key).encrypt(test_secret),
            secret_fingerprint=hashlib.sha256(test_secret.encode()).hexdigest(),
            secret_hint=CredentialVault.hint(test_secret),
        ))
        db.commit()
        source_project_id = source_project.id

    summary_path = workspace / "workspace-summary.json"
    summary_path.write_text(json.dumps({
        "workspace": str(workspace.resolve()),
        "database": str((workspace / "offline-test.sqlite").resolve()),
        "experiment_directory": str(record_path.parent.resolve()),
        "experiment_record": str(record_path.resolve()),
        "connection_test_project_id": source_project_id,
    }), encoding="utf-8")

    class ScriptProvider:
        name = "openai_compatible"

        def generate(self, messages, model):
            prompt = "\n".join(item.get("content", "") for item in messages)
            if "actor_view" in prompt:
                actor_view = json.loads(messages[1]["content"])["actor_view"]
                decision = {
                    "decision_type": "OBSERVE",
                    "intent": "核对当前可见记录",
                    "chosen_action": "整理记录",
                    "motivation": "确认已有线索",
                    "target_character_id": None,
                    "target_entity_id": None,
                    "goal_refs": [],
                    "knowledge_used": [],
                    "memory_refs": [],
                    "ability_refs": [],
                    "inventory_refs": [],
                    "relationship_factors": {},
                    "perceived_risk": None,
                    "accepted_cost": None,
                    "expected_personal_result": "得到一条可核验的信息",
                    "uncertainties": [],
                    "refused_options": [],
                    "boundary_override_reason": None,
                    "decision_summary": "角色整理并核对记录。",
                }
                payload = {
                    "decision": decision,
                    "action": {
                        "visibility": "PUBLIC",
                        "observable_action": "整理记录",
                        "spoken_content": None,
                        "requires_world_resolution": False,
                        "world_resolution_request": None,
                        "disclosure_knowledge_ids": [],
                        "scene_beat_refs": (
                            actor_view.get("planning_task") or {}
                        ).get("scene_beats") or [],
                        "target_character_id": None,
                    },
                }
            elif "quality_context" in prompt:
                critic_request = json.loads(messages[-1]["content"])
                prose = critic_request["quality_context"]["prose"]
                mandatory_event_reviews = []
                for spec in critic_request["mandatory_event_contract"]:
                    label = spec["label"]
                    start = prose.find(label)
                    end = start + len(label) if start >= 0 else None
                    mandatory_event_reviews.append({
                        "requirement_ref": spec["requirement_ref"],
                        "confirmed": start >= 0,
                        "requirement_type": spec["requirement_type"],
                        "event_ref": spec["event_ref"],
                        "label": label,
                        "start_offset": start if start >= 0 else None,
                        "end_offset": end,
                        "excerpt": prose[start:end] if start >= 0 else None,
                        "reason": "合成正文包含该必需事件的原文。" if start >= 0 else "合成正文没有该事件。",
                    })
                forbidden_event_reviews = [{
                    "requirement_ref": spec["requirement_ref"],
                    "event_ref": spec["event_ref"],
                    "label": spec["label"],
                    "requirement_type": "forbidden_events",
                    "present": False,
                    "start_offset": None,
                    "end_offset": None,
                    "excerpt": None,
                    "reason": "合成正文未包含禁写事件。",
                } for spec in critic_request["forbidden_event_contract"]]
                payload = {
                    "decision": "PASS",
                    "scores": {
                        key: 95
                        for key in (
                            "factual_grounding",
                            "pov_compliance",
                            "reveal_safety",
                            "style_naturalness",
                            "repetition",
                            "pacing",
                            "voice_consistency",
                            "overall",
                        )
                    },
                    "findings": [],
                    "mandatory_event_reviews": mandatory_event_reviews,
                    "forbidden_event_reviews": forbidden_event_reviews,
                }
            elif "chapter_title" in prompt and "source_manifest" in prompt:
                writer_request = json.loads(messages[-1]["content"])
                context = writer_request["context"]
                payload = {
                    "chapter_title": context["chapter"]["title"],
                    "prose": (
                        "她把记录按时间重新排好，逐项核对留下的标记。"
                        "无法确认的部分单独注明，留待下一次复核。"
                        f"合成测试事件：第{context['chapter']['number']}章继续运行。"
                    ),
                    "scene_coverage": [
                        item["scene_id"]
                        for item in context["source_manifest"]["scenes"]
                    ],
                    "source_refs": [],
                    "pov_character_id": context["rendering_contract"]["pov_character_id"],
                    "task_coverage": [],
                }
                if "literary_summary" in writer_request.get("output_contract", {}):
                    participant_ids = [
                        character_id
                        for scene in context["source_manifest"]["scenes"]
                        for character_id in scene.get("participants", [])
                    ]
                    payload["literary_summary"] = "角色核对了记录并保留待确认事项。"
                    payload["character_memory_updates"] = [{
                        "character_id": participant_ids[0],
                        "memory": "保留一条待复核的记录线索。",
                    }]
            else:
                raise AssertionError("Unexpected C_ENGINE provider prompt")
            return ModelResult(
                content=json.dumps(payload, ensure_ascii=False),
                latency_ms=0,
                request_id="fake-c-engine-script",
                provider=self.name,
                model=model,
                usage={"total_tokens": 3},
            )

    provider = ScriptProvider()
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: provider)
    monkeypatch.setattr(runtime_module, "get_model_provider", lambda *args, **kwargs: provider)

    baseline_script_path = Path(__file__).parents[1] / "scripts" / "run_phase07_chapter.py"
    baseline_spec = importlib.util.spec_from_file_location(
        "phase07_baseline_script_test", baseline_script_path,
    )
    baseline_script = importlib.util.module_from_spec(baseline_spec)
    assert baseline_spec.loader is not None
    baseline_spec.loader.exec_module(baseline_script)
    monkeypatch.setattr(
        baseline_script,
        "get_model_provider",
        lambda *args, **kwargs: provider,
    )

    script_path = Path(__file__).parents[1] / "scripts" / "run_phase07_c_engine_chapter.py"
    spec = importlib.util.spec_from_file_location("phase07_c_engine_script_test", script_path)
    script = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(script)
    client = TestClient(app)
    worker = AutoDirectorWorker(Session, poll_seconds=0)

    def fake_get(url, timeout=10):
        worker.run_once()
        return client.get(urlsplit(url).path)

    def fake_post(url, json=None, timeout=15):
        return client.post(urlsplit(url).path, json=json or {})

    monkeypatch.setattr(script.httpx, "get", fake_get)
    monkeypatch.setattr(script.httpx, "post", fake_post)
    monkeypatch.setattr(script.time, "sleep", lambda _seconds: None)

    def reconcile_fake_attempt_costs() -> None:
        record = json.loads(record_path.read_text(encoding="utf-8"))
        costs = [
            {
                "unit_id": unit["unit_id"],
                "attempt_number": attempt["attempt_number"],
                "billed_cost_cny": 0,
            }
            for unit in record["chapter_units"]
            for attempt in unit["attempts"]
            if attempt["attempts"] > 0 and attempt["billed_cost_cny"] is None
        ]
        reconcile_experiment_cost(
            record_path,
            connection_test_billed_cost_cny=0,
            total_billed_cost_cny=0,
            provider_account_cap_cny=300,
            provider_account_spend_cny=0,
            attempt_billed_costs=costs,
        )

    for task in manifest["tasks"]:
        for condition in ("A_BASELINE", "B_MEMORY"):
            for chapter_number in (1, 2, 3):
                result = baseline_script.run_baseline_unit(
                    workspace,
                    unit_id(task["id"], condition, chapter_number),
                    expected_cost_cny=1,
                )
                assert result["status"] == "COMPLETED", json.dumps(
                    result, ensure_ascii=False, indent=2,
                )
                assert result["text_sha256"]
                reconcile_fake_attempt_costs()

        for chapter_number in (1, 2, 3):
            result = script.run_c_engine_chapter(
                workspace,
                unit_id(task["id"], "C_ENGINE", chapter_number),
                expected_cost_cny=1,
                max_wait_seconds=120,
            )
            assert result["status"] == "COMPLETED", json.dumps(
                result, ensure_ascii=False, indent=2,
            )
            assert result["adopted"] is True
            assert result["chapter_number"] == chapter_number
            assert result["confirmed_tokens"] > 0
            reconcile_fake_attempt_costs()

    record = json.loads(record_path.read_text(encoding="utf-8"))
    assert len(record["chapter_units"]) == 36
    assert all(unit["status"] == "COMPLETED" for unit in record["chapter_units"])
    assert all(
        len(unit["attempts"]) == 1
        and unit["attempts"][0]["confirmed_tokens"] > 0
        and len(unit["attempts"][0]["text_sha256"]) == 64
        for unit in record["chapter_units"]
    )
    assert len(record["outputs"]) == 12
    assert all(output["status"] == "COMPLETED" for output in record["outputs"])
    assert record["execution_status"] == "COMPLETE"
    assert len(record["project_bindings"]) == 12
    assert not validate_experiment_record(record)

    with Session() as db:
        for task in manifest["tasks"]:
            binding = record["project_bindings"][f"{task['id']}::C_ENGINE"]
            run = db.get(AutoDirectorRun, binding["run_id"])
            assert (run.context or {}).get("completed_chapters") == [1, 2, 3]
            chapters = db.scalars(
                select(Chapter)
                .where(
                    Chapter.project_id == binding["project_id"],
                    Chapter.active.is_(True),
                )
                .order_by(Chapter.number)
            ).all()
            assert [chapter.number for chapter in chapters] == [1, 2, 3]
