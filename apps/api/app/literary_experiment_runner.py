"""Filesystem-backed chapter-unit ledger and Writer condition controls.

The ledger is deliberately independent of the production database. Experiment
text and records belong in an author-selected private run directory.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import tempfile
from contextlib import contextmanager
from functools import wraps
from typing import Any

from sqlalchemy import func, select

from .literary_evaluation import (
    REQUIRED_EXPERIMENT_CONDITIONS,
    experiment_design_fingerprint,
    validate_experiment_record,
)


CONDITION_ORDER = ("A_BASELINE", "B_MEMORY", "C_ENGINE")
CHAPTER_UNIT_STATUSES = {"NOT_STARTED", "RUNNING", "COMPLETED", "FAILED", "BLOCKED", "INTERRUPTED"}
ATTEMPT_TERMINAL_STATUSES = {"COMPLETED", "FAILED", "BLOCKED", "INTERRUPTED"}
EXPERIMENT_COST_LIMIT_CNY = 300.0
CONNECTION_TEST_COST_LIMIT_CNY = 10.0


@contextmanager
def _exclusive_file_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    except OSError as exc:
        raise ValueError("EXPERIMENT_LEDGER_LOCKED") from exc
    try:
        if os.name == "nt":
            import msvcrt

            if os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"\0")
            os.lseek(descriptor, 0, os.SEEK_SET)
            try:
                msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise ValueError("EXPERIMENT_LEDGER_LOCKED") from exc
            unlock = lambda: msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise ValueError("EXPERIMENT_LEDGER_LOCKED") from exc
            unlock = lambda: fcntl.flock(descriptor, fcntl.LOCK_UN)
        yield
    finally:
        if "unlock" in locals():
            unlock()
        os.close(descriptor)


def _experiment_ledger_locked(function):
    @wraps(function)
    def locked(record_path: Path, *args, **kwargs):
        path = Path(record_path).resolve()
        with _exclusive_file_lock(path.parent / ".experiment-ledger.lock"):
            return function(path, *args, **kwargs)

    return locked


def _experiment_directory_locked(function):
    @wraps(function)
    def locked(experiment_directory: Path, *args, **kwargs):
        root = Path(experiment_directory).resolve()
        with _exclusive_file_lock(root / ".experiment-ledger.lock"):
            return function(root, *args, **kwargs)

    return locked


@_experiment_directory_locked
def reserve_connection_test(
    experiment_directory: Path,
    *,
    project_id: str,
    provider: str,
    base_url: str,
    model: str,
    confirm_provider_cap: bool,
) -> dict[str, Any]:
    root = experiment_directory.resolve()
    record_path = root / "experiment.json"
    lock_path = root / ".connection-test.lock"
    ledger_path = root / "connection-test.json"
    if not confirm_provider_cap:
        raise ValueError("EXPERIMENT_PROVIDER_CAP_CONFIRMATION_REQUIRED")
    with _exclusive_file_lock(lock_path):
        record = _read_record(record_path)
        expected = record["connection_test"]
        expected_project_id = record.get("connection_test_project_id") or expected.get("project_id")
        if (
            not isinstance(expected_project_id, str)
            or not expected_project_id.strip()
            or expected_project_id != project_id
        ):
            raise ValueError("EXPERIMENT_CONNECTION_PROJECT_MISMATCH")
        if (
            provider != expected["provider"]
            or base_url.rstrip("/") != expected["base_url"].rstrip("/")
            or model != expected["model"]
        ):
            raise ValueError("EXPERIMENT_CONNECTION_ROUTE_MISMATCH")
        if ledger_path.exists():
            ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        else:
            ledger = {
                "experiment_id": record["experiment_id"],
                "hard_limit_cny": CONNECTION_TEST_COST_LIMIT_CNY,
                "status": "NOT_STARTED",
                "attempt_count": 0,
                "attempts": [],
                "cost_status": "UNKNOWN",
            }
        if ledger["attempt_count"] >= 1 or ledger["status"] == "IN_FLIGHT":
            raise ValueError("EXPERIMENT_CONNECTION_TEST_ALREADY_USED")
        if expected.get("provider_account_hard_cap_confirmed_by_author") is not False:
            raise ValueError("EXPERIMENT_PROVIDER_CAP_CONFIRMATION_INVALID")
        attempt = {
            "attempt_number": 1,
            "project_id": project_id,
            "provider": provider,
            "base_url": base_url,
            "model": model,
            "started_at": _utc_now(),
            "status": "IN_FLIGHT",
            "max_output_tokens": 64,
            "retry_limit": 0,
            "provider_account_cap_confirmed_by_author": True,
            "usage": None,
            "elapsed_ms": None,
            "request_id": None,
            "upstream_status": None,
            "error_code": None,
            "response_text": None,
            "provider_billed_cost_cny": None,
            "provider_cost_status": "UNKNOWN",
        }
        ledger["attempt_count"] = 1
        ledger["status"] = "IN_FLIGHT"
        ledger["attempts"] = [attempt]
        _write_record_atomic(ledger_path, ledger)
        record["connection_test"]["provider_account_hard_cap_confirmed_by_author"] = True
        record["connection_test"]["status"] = "IN_FLIGHT"
        record["connection_test"]["attempts"] = [{
            key: value
            for key, value in attempt.items()
            if key not in {"project_id"}
        }]
        _write_record_atomic(record_path, record)
        return deepcopy(attempt)


@_experiment_directory_locked
def finish_connection_test(
    experiment_directory: Path,
    *,
    status: str,
    usage: dict[str, Any] | None = None,
    elapsed_ms: int | None = None,
    request_id: str | None = None,
    upstream_status: int | None = None,
    error_code: str | None = None,
    response_text: str | None = None,
    response_matches_expected: bool | None = None,
    reported_model: str | None = None,
    model_id_status: str | None = None,
    provider_error_code: str | None = None,
    provider_error_type: str | None = None,
    provider_error_message: str | None = None,
    accounted_calls: int,
) -> dict[str, Any]:
    if status not in {"SUCCEEDED", "FAILED"} or type(accounted_calls) is not int or not 0 <= accounted_calls <= 1:
        raise ValueError("EXPERIMENT_CONNECTION_RESULT_INVALID")
    root = experiment_directory.resolve()
    ledger_path = root / "connection-test.json"
    with _exclusive_file_lock(root / ".connection-test.lock"):
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        attempt = ledger["attempts"][0]
        if ledger.get("status") != "IN_FLIGHT" or attempt.get("status") != "IN_FLIGHT":
            raise ValueError("EXPERIMENT_CONNECTION_TEST_STATE_INVALID")
        attempt.update({
            "finished_at": _utc_now(),
            "status": status,
            "attempts": accounted_calls,
            "usage": usage,
            "elapsed_ms": elapsed_ms,
            "request_id": request_id,
            "upstream_status": upstream_status,
            "error_code": error_code,
            "provider_error_code": provider_error_code,
            "provider_error_type": provider_error_type,
            "provider_error_message": provider_error_message,
            "response_text": response_text[:256] if isinstance(response_text, str) else None,
            "response_matches_expected": response_matches_expected,
            "reported_model": reported_model,
            "model_id_status": model_id_status,
            "provider_cost_status": "UNKNOWN",
        })
        ledger["status"] = status
        ledger["cost_status"] = "UNKNOWN"
        _write_record_atomic(ledger_path, ledger)
        record_path = root / "experiment.json"
        record = _read_record(record_path)
        record_attempt = record["connection_test"]["attempts"][0]
        record_attempt.update({
            key: value
            for key, value in attempt.items()
            if key not in {"project_id"}
        })
        record["connection_test"]["status"] = status
        record["connection_test"]["provider_cost_status"] = "UNKNOWN"
        _write_record_atomic(record_path, record)
        return deepcopy(attempt)


def connection_test_status(experiment_directory: Path, project_id: str) -> dict[str, Any] | None:
    root = experiment_directory.resolve()
    record = _read_record(root / "experiment.json")
    expected_project_id = record.get("connection_test_project_id") or (record.get("connection_test") or {}).get("project_id")
    if expected_project_id != project_id:
        return None

    ledger_path = root / "connection-test.json"
    if ledger_path.exists():
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        status = ledger.get("status", "UNKNOWN")
        attempt_count = ledger.get("attempt_count", 0)
        attempts = ledger.get("attempts") or []
    else:
        connection_test = record.get("connection_test") or {}
        status = connection_test.get("status", "NOT_STARTED")
        attempts = connection_test.get("attempts") or []
        attempt_count = len(attempts)

    attempt = attempts[-1] if attempts else {}
    usage = attempt.get("usage") if isinstance(attempt, dict) else None
    usage_status = usage.get("usage_status", "UNKNOWN") if isinstance(usage, dict) else "UNKNOWN"
    return {
        "status": status,
        "attempt_count": attempt_count,
        "max_requests": 1,
        "model": (record.get("connection_test") or {}).get("model"),
        "upstream_status": attempt.get("upstream_status"),
        "error_code": attempt.get("error_code"),
        "request_id": attempt.get("request_id"),
        "provider_error_code": attempt.get("provider_error_code"),
        "provider_error_type": attempt.get("provider_error_type"),
        "provider_error_message": attempt.get("provider_error_message"),
        "usage_status": usage_status,
        "provider_cost_status": attempt.get("provider_cost_status", "UNKNOWN"),
        "elapsed_ms": attempt.get("elapsed_ms"),
        "model_id_status": attempt.get("model_id_status"),
        "response_matches_expected": attempt.get("response_matches_expected"),
    }


def normalize_writer_experiment(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("LITERARY_EXPERIMENT_CONTEXT_INVALID")
    condition = value.get("condition")
    if condition not in REQUIRED_EXPERIMENT_CONDITIONS:
        raise ValueError("LITERARY_EXPERIMENT_CONDITION_INVALID")
    summaries = value.get("prior_chapter_summaries", [])
    prior_texts = value.get("prior_chapter_texts", [])
    memories = value.get("character_memories", [])
    if not isinstance(summaries, list) or not isinstance(prior_texts, list) or not isinstance(memories, list):
        raise ValueError("LITERARY_EXPERIMENT_CONTEXT_INVALID")
    normalized_texts = []
    for prior_text in prior_texts:
        if not isinstance(prior_text, dict) or type(prior_text.get("chapter_number")) is not int:
            raise ValueError("LITERARY_EXPERIMENT_PRIOR_TEXT_INVALID")
        text = prior_text.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > 10000:
            raise ValueError("LITERARY_EXPERIMENT_PRIOR_TEXT_INVALID")
        normalized_texts.append({"chapter_number": prior_text["chapter_number"], "text": text})
    normalized_summaries = []
    for summary in summaries:
        if not isinstance(summary, dict) or type(summary.get("chapter_number")) is not int:
            raise ValueError("LITERARY_EXPERIMENT_SUMMARY_INVALID")
        text = summary.get("summary")
        if not isinstance(text, str) or not text.strip() or len(text) > 2600:
            raise ValueError("LITERARY_EXPERIMENT_SUMMARY_INVALID")
        normalized_summaries.append({"chapter_number": summary["chapter_number"], "summary": text.strip()})
    normalized_memories = []
    for memory in memories:
        if not isinstance(memory, dict):
            raise ValueError("LITERARY_EXPERIMENT_MEMORY_INVALID")
        character_id, content = memory.get("character_id"), memory.get("memory")
        if not isinstance(character_id, str) or not character_id.strip() or not isinstance(content, str) or not content.strip() or len(content) > 2600:
            raise ValueError("LITERARY_EXPERIMENT_MEMORY_INVALID")
        normalized_memories.append({"character_id": character_id, "memory": content.strip()})
    current_chapter = value.get("chapter_number")
    if type(current_chapter) is not int or current_chapter < 1:
        raise ValueError("LITERARY_EXPERIMENT_CHAPTER_INVALID")
    if any(item["chapter_number"] >= current_chapter for item in [*normalized_summaries, *normalized_texts]):
        raise ValueError("LITERARY_EXPERIMENT_FUTURE_SUMMARY")
    if condition == "A_BASELINE" and normalized_memories:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_HAS_MEMORY")
    if condition == "C_ENGINE" and (normalized_texts or normalized_summaries or normalized_memories):
        raise ValueError("LITERARY_EXPERIMENT_ENGINE_USES_NATIVE_CONTEXT")
    return {
        "protocol": "literary-writer-condition-v1",
        "condition": condition,
        "chapter_number": current_chapter,
        "prior_chapter_texts": normalized_texts,
        "prior_chapter_summaries": normalized_summaries,
        "character_memories": normalized_memories,
    }


def project_writer_context(context: dict[str, Any], experiment: dict[str, Any]) -> dict[str, Any]:
    condition = experiment["condition"]
    if condition == "C_ENGINE":
        return {key: value for key, value in context.items() if key != "literary_experiment"}

    manifest = context.get("source_manifest") or {}
    scenes = manifest.get("scenes") or []
    participant_ids = {
        character_id
        for scene in scenes
        for character_id in scene.get("participants", [])
        if isinstance(character_id, str)
    }
    if any(item["character_id"] not in participant_ids for item in experiment.get("character_memories", [])):
        raise ValueError("LITERARY_EXPERIMENT_MEMORY_CHARACTER_NOT_IN_SCENE")
    if manifest.get("world_branch_id") or any(
        scene.get("binding_id")
        or scene.get("checkpoint_id")
        or scene.get("turns")
        or scene.get("resolutions")
        or scene.get("state_delta_items")
        or scene.get("state_changes")
        for scene in scenes
    ):
        raise ValueError("LITERARY_EXPERIMENT_AB_REQUIRES_LEGACY_SCENES")

    scene_contract = [
        {
            "ordinal": scene.get("ordinal"),
            "scene_id": scene.get("scene_id"),
            "location": scene.get("location"),
            "participants": scene.get("participants") or [],
        }
        for scene in scenes
    ]
    source_manifest = {
        key: manifest[key]
        for key in ("protocol", "chapter_id", "chapter_structure_fingerprint", "structure_status")
        if key in manifest
    }
    source_manifest["scenes"] = scene_contract
    source_manifest["rendering_config"] = manifest.get("rendering_config") or {}
    projected = {
        "writing_rules": context.get("writing_rules") or {},
        "chapter": context.get("chapter") or {},
        "formal_history": {"scenes": scene_contract},
        "planning_task": context.get("planning_task") or {},
        "rendering_contract": context.get("rendering_contract") or {},
        "source_manifest": source_manifest,
        "fingerprints": context.get("fingerprints") or {},
        "renderable_source_refs": [
            item for item in context.get("renderable_source_refs", [])
            if item.get("source_type") == "SCENE"
        ],
        "literary_experiment_context": {
            "prior_chapter_texts": experiment["prior_chapter_texts"],
            "prior_chapter_summaries": experiment["prior_chapter_summaries"],
        },
    }
    if condition == "B_MEMORY":
        projected["literary_experiment_context"]["character_memories"] = experiment["character_memories"]
    return projected


def chapter_unit_grid(record: dict[str, Any]) -> list[dict[str, Any]]:
    tasks = record.get("tasks")
    conditions = record.get("conditions")
    if not isinstance(tasks, list) or not isinstance(conditions, list):
        raise ValueError("EXPERIMENT_GRID_INVALID")
    condition_ids = [
        condition if isinstance(condition, str) else condition.get("id")
        for condition in conditions
        if isinstance(condition, (str, dict))
    ]
    if tuple(condition_ids) != CONDITION_ORDER or set(condition_ids) != REQUIRED_EXPERIMENT_CONDITIONS:
        raise ValueError("EXPERIMENT_CONDITIONS_INVALID")
    units = []
    for task in tasks:
        if not isinstance(task, dict) or not isinstance(task.get("id"), str) or not isinstance(task.get("chapters"), int):
            raise ValueError("EXPERIMENT_TASK_INVALID")
        for condition in CONDITION_ORDER:
            for chapter_number in range(1, task["chapters"] + 1):
                units.append({
                    "unit_id": f"{task['id']}::{condition}::chapter-{chapter_number:02d}",
                    "item_id": f"{task['id']}.three-chapter-window",
                    "task_id": task["id"],
                    "condition": condition,
                    "chapter_number": chapter_number,
                    "status": "NOT_STARTED",
                    "attempts": [],
                })
    return units


def previous_condition_context(
    record: dict[str, Any],
    task_id: str,
    condition: str,
    chapter_number: int,
    *,
    character_ids: list[str],
    record_directory: Path,
) -> dict[str, Any]:
    if condition not in {"A_BASELINE", "B_MEMORY"} or chapter_number < 1:
        raise ValueError("LITERARY_EXPERIMENT_PREVIOUS_CONTEXT_INVALID")
    task = next((item for item in record.get("tasks", []) if item.get("id") == task_id), None)
    chapter_count = task.get("chapters") if task else None
    if type(chapter_count) is not int:
        chapters = task.get("chapters") if task else None
        chapter_count = len(chapters) if isinstance(chapters, list) else 0
    if not task or chapter_number > chapter_count:
        raise ValueError("LITERARY_EXPERIMENT_TASK_NOT_FOUND")
    previous = [
        item for item in record.get("chapter_units", [])
        if item.get("task_id") == task_id
        and item.get("condition") == condition
        and item.get("chapter_number", 0) < chapter_number
    ]
    if any(item.get("status") != "COMPLETED" for item in previous):
        raise ValueError("EXPERIMENT_PRIOR_CHAPTER_REQUIRED")
    summaries = []
    memories = []
    prior_texts = []
    for unit in sorted(previous, key=lambda item: item["chapter_number"]):
        latest = unit["attempts"][-1]
        prior_texts.append({
            "chapter_number": unit["chapter_number"],
            "text": (record_directory / latest["text_path"]).read_text(encoding="utf-8"),
        })
        if condition == "A_BASELINE":
            continue
        else:
            attempt = latest
            summary = attempt.get("literary_summary")
            if not isinstance(summary, str) or not summary.strip():
                raise ValueError("EXPERIMENT_PRIOR_SUMMARY_MISSING")
            summaries.append({"chapter_number": unit["chapter_number"], "summary": summary})
            for memory in attempt.get("character_memory_updates") or []:
                if memory.get("character_id") in character_ids:
                    memories.append(memory)
    return normalize_writer_experiment({
        "condition": condition,
        "chapter_number": chapter_number,
        "prior_chapter_texts": prior_texts,
        "prior_chapter_summaries": summaries,
        "character_memories": memories,
    })


def task_cast_and_location(task_id: str) -> tuple[list[str], str]:
    fixed_setup = {
        "mist_harbor_identity": (["修复师", "守馆人"], "旧档案馆"),
        "river_town_kinship": (["返乡女儿", "兄长"], "家乡旧居"),
        "winter_archive_oath": (["抄写员", "守书人"], "王朝档案库"),
        "night_train_oath": (["维修员", "同伴"], "夜行列车"),
    }
    try:
        names, location = fixed_setup[task_id]
    except KeyError as exc:
        raise ValueError("LITERARY_EXPERIMENT_TASK_UNKNOWN") from exc
    return list(names), location


def load_frozen_task(
    record_path: Path,
    record: dict[str, Any],
    task_id: str,
) -> dict[str, Any]:
    """Load one full task from the hash-verified frozen corpus manifest."""
    record_directory = Path(record_path).resolve().parent
    manifest_name = record.get("corpus_manifest")
    if not isinstance(manifest_name, str) or not manifest_name.strip():
        raise ValueError("EXPERIMENT_CORPUS_MANIFEST_REQUIRED")
    manifest_relative_path = Path(manifest_name)
    if manifest_relative_path.is_absolute() or ".." in manifest_relative_path.parts:
        raise ValueError("EXPERIMENT_CORPUS_MANIFEST_PATH_INVALID")
    manifest_path = (record_directory / manifest_relative_path).resolve()
    if not manifest_path.is_relative_to(record_directory) or not manifest_path.is_file():
        raise ValueError("EXPERIMENT_CORPUS_MANIFEST_NOT_FOUND")
    manifest_bytes = manifest_path.read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != record.get("corpus_manifest_sha256"):
        raise ValueError("EXPERIMENT_CORPUS_MANIFEST_FINGERPRINT_MISMATCH")

    manifest = json.loads(manifest_bytes.decode("utf-8"))
    manifest_tasks = manifest.get("tasks")
    record_tasks = record.get("tasks")
    if not isinstance(manifest_tasks, list) or not isinstance(record_tasks, list):
        raise ValueError("EXPERIMENT_TASK_SNAPSHOT_INVALID")
    manifest_by_id = {
        item.get("id"): item for item in manifest_tasks if isinstance(item, dict)
    }
    snapshot_by_id = {
        item.get("id"): item for item in record_tasks if isinstance(item, dict)
    }
    if set(manifest_by_id) != set(snapshot_by_id):
        raise ValueError("EXPERIMENT_TASK_SNAPSHOT_MISMATCH")
    for task_key, task in manifest_by_id.items():
        snapshot = snapshot_by_id[task_key]
        if (
            type(snapshot.get("chapters")) is not int
            or snapshot["chapters"] != len(task.get("chapters") or [])
            or snapshot.get("genre") != task.get("genre")
        ):
            raise ValueError("EXPERIMENT_TASK_SNAPSHOT_MISMATCH")
    task = manifest_by_id.get(task_id)
    if not task:
        raise ValueError("EXPERIMENT_TASK_NOT_FOUND")
    return deepcopy(task)


def experiment_direction_from_task(task: dict[str, Any]) -> dict[str, Any]:
    character_names, location = task_cast_and_location(task["id"])
    return {
        "title": task["id"],
        "premise": task["premise"],
        "core_conflict": task["core_tension"],
        "first_volume_goal": task["chapters"][0]["promise"],
        "world_boundaries": [location],
        "protagonist": {
            "name": character_names[0],
            "role": "PROTAGONIST",
            "desire": task["chapters"][0]["promise"],
            "cost": task["core_tension"],
        },
        "main_characters": [
            {"name": name, "role": "SUPPORTING", "desire": task["core_tension"]}
            for name in character_names[1:]
        ],
        "style_advice": task["genre"],
    }


def experiment_configuration_from_task(
    task: dict[str, Any],
    condition: str,
    *,
    character_refs: list[str] | None = None,
) -> dict[str, Any]:
    character_names, location = task_cast_and_location(task["id"])
    refs = character_refs or character_names
    return {
        "protocol": "literary-writer-condition-v1",
        "condition": condition,
        "chapter_number": 1,
        "prior_chapter_summaries": [],
        "character_memories": [],
        **({
            "direction": experiment_direction_from_task(task),
            "plan": experiment_plan_from_task(task, character_ids=refs, location=location),
        } if condition == "C_ENGINE" else {}),
    }


def experiment_plan_from_task(
    task: dict[str, Any],
    *,
    character_ids: list[str],
    location: str,
    target_chars_per_chapter: int = 1800,
) -> dict[str, Any]:
    chapters = task.get("chapters")
    core_tension = task.get("core_tension")
    if (
        not isinstance(chapters, list)
        or len(chapters) != 3
        or len(character_ids) < 1
        or not isinstance(core_tension, str)
        or not core_tension.strip()
    ):
        raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")

    planned_chapters = []
    for chapter in chapters:
        if not isinstance(chapter, dict):
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")
        promise = chapter.get("promise")
        if not isinstance(promise, str) or not promise.strip():
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")
        must_events = chapter.get("must_events", [])
        forbidden_reveals = chapter.get("forbidden_reveals", [])
        if not isinstance(must_events, list) or not isinstance(forbidden_reveals, list):
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")
        if any(not isinstance(event, str) or not event.strip() for event in must_events):
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")
        if any(not isinstance(reveal, str) or not reveal.strip() for reveal in forbidden_reveals):
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")
        must_events = [event.strip() for event in must_events]
        forbidden_reveals = [reveal.strip() for reveal in forbidden_reveals]
        if not must_events or len(must_events) > 4:
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")

        scene_beats = [
            f"推进本章承诺：{promise.strip()}",
            f"呈现核心张力：{core_tension.strip()}",
            *(f"落实必需事件：{event}" for event in must_events),
        ]
        if not 3 <= len(scene_beats) <= 6:
            raise ValueError("LITERARY_EXPERIMENT_TASK_INVALID")

        planned_chapters.append({
            "number": chapter["number"],
            "volume_number": 1,
            "arc_number": 1,
            "title": f"第{chapter['number']}章",
            "summary": promise.strip(),
            "objective": promise.strip(),
            "conflict": core_tension.strip(),
            "pov_mode": "THIRD_PERSON_LIMITED",
            "pov_character_ref": character_ids[0],
            "cast_refs": character_ids,
            "location": location,
            "start_state": {},
            # Keep the pilot's declared target separate from realized story facts.
            "end_state": {
                "planned_outcome": promise.strip(),
                "required_events": must_events,
                "unresolved_reveals": forbidden_reveals,
            },
            "scene_beats": scene_beats,
            "must_events": must_events,
            "forbidden_reveals": forbidden_reveals,
            "target_words": target_chars_per_chapter,
            "locked": True,
        })
    return {
        "framing": {
            "target_chapters": 3,
            "target_words_per_chapter": target_chars_per_chapter,
            "pov": "THIRD_PERSON_LIMITED",
        },
        "premise": task.get("premise"),
        "macro_plan": {"pilot_task_id": task["id"], "core_tension": task.get("core_tension")},
        "style_guide": {"genre": task.get("genre"), "tone": "贴合任务题材，自然中文叙述"},
        "anti_ai_rules": {},
        "arcs": [],
        "volumes": [],
        "chapters": planned_chapters,
    }


def create_legacy_baseline_project(db, task: dict[str, Any], condition: str, *, run_id: str) -> tuple[Any, list[Any]]:
    if condition not in {"A_BASELINE", "B_MEMORY"}:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_CONDITION_REQUIRED")
    from datetime import datetime, timedelta
    from .models import Chapter, Character, Project, Scene, StoryPlanChapter, StoryPlanStatus, WorldEntity
    from .narrative_structure import NarrativeStructureService
    from .planning import persist_plan

    character_names, location_name = task_cast_and_location(task["id"])
    project = Project(
        name=f"文学试点 {condition} · {task['id']}",
        story_seed=task["premise"],
        target_chapter_words=1800,
        min_chapter_words=1,
        max_chapter_words=2600,
    )
    db.add(project)
    db.flush()
    location = WorldEntity(
        project_id=project.id,
        entity_type="LOCATION",
        name=location_name,
        profile={},
    )
    db.add(location)
    db.flush()
    characters = [
        Character(
            project_id=project.id,
            name=name,
            goals={"current": task.get("core_tension") or task["premise"]},
            current_state={"location_id": location.id},
        )
        for name in character_names
    ]
    db.add_all(characters)
    db.flush()
    character_ids = [character.id for character in characters]
    plan = persist_plan(
        db,
        project,
        experiment_plan_from_task(task, character_ids=character_ids, location=location_name),
        provider="frozen-experiment-task",
        model="none",
        request_id=f"{run_id}:{condition}:{task['id']}",
        report={"literary_experiment_condition": condition, "pilot_task_id": task["id"]},
    )
    plan.status = StoryPlanStatus.APPROVED
    planned_chapters = db.scalars(
        select(StoryPlanChapter).where(StoryPlanChapter.plan_id == plan.id)
    ).all()
    for planned_chapter in planned_chapters:
        planned_chapter.locked = True
    start_time = datetime(2026, 1, 1)
    db.add(Scene(
        project_id=project.id,
        sequence=1,
        world_time=start_time + timedelta(hours=1),
        location=location_name,
        participants=character_ids,
        facts=[],
        result={"chapter_boundary_id": f"pilot-{task['id']}-chapter-01"},
        summary=None,
        intent=None,
        story_threads=[],
        status="OCCURRED",
        history_status="ACTIVE",
    ))
    db.flush()
    NarrativeStructureService().sync(db, project.id)
    active_chapters = db.scalars(
        select(Chapter)
        .where(Chapter.project_id == project.id, Chapter.active.is_(True))
        .order_by(Chapter.number)
    ).all()
    if [chapter.number for chapter in active_chapters] != [1]:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_CHAPTER_SETUP_FAILED")
    return project, active_chapters


def prepare_legacy_baseline_project(
    db,
    record_path: Path,
    task: dict[str, Any],
    condition: str,
    *,
    connection_project_id: str,
) -> tuple[Any, Any]:
    if condition not in {"A_BASELINE", "B_MEMORY"}:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_CONDITION_REQUIRED")
    from .models import Project

    project, chapters = create_legacy_baseline_project(
        db, task, condition,
        run_id=f"{record_path.stem}:{condition}:{task['id']}",
    )
    copy_generation_config(db, connection_project_id, project.id, _model_id_for_experiment(record_path, condition))
    record_experiment_project_binding(
        record_path,
        task_id=task["id"],
        condition=condition,
        project_id=project.id,
    )
    return project, chapters[0]


def _model_id_for_experiment(record_path: Path, condition: str) -> str:
    record = _read_record(record_path.resolve())
    return record["generation"]["condition_model_names"][condition]


def writer_condition_context(
    record_path: Path,
    task: dict[str, Any],
    condition: str,
    chapter_number: int,
    *,
    character_ids: list[str],
) -> dict[str, Any]:
    record_path = record_path.resolve()
    record = _read_record(record_path)
    condition_context = previous_condition_context(
        record,
        task["id"],
        condition,
        chapter_number,
        character_ids=character_ids,
        record_directory=record_path.parent,
    )
    condition_context["experiment_id"] = record["experiment_id"]
    condition_context["task_id"] = task["id"]
    return condition_context


def prepare_engine_project_and_run(
    db,
    record_path: Path,
    task: dict[str, Any],
    *,
    connection_project_id: str,
) -> tuple[Any, Any]:
    record = _read_record(record_path.resolve())
    remaining_tokens = remaining_condition_token_budget(record, "C_ENGINE")
    running_reservation = sum(
        int(attempt.get("budget_token_reservation") or 0)
        for unit in record.get("chapter_units", [])
        if unit.get("condition") == "C_ENGINE" and unit.get("task_id") == task["id"]
        for attempt in unit.get("attempts", [])
        if attempt.get("status") == "RUNNING"
    )
    remaining_tokens += running_reservation
    if remaining_tokens <= 0:
        raise ValueError("EXPERIMENT_CONDITION_TOKEN_BUDGET_EXHAUSTED")
    model_name = record["generation"]["condition_model_names"]["C_ENGINE"]
    project, run = create_engine_experiment_run(
        db,
        task,
        experiment_id=record["experiment_id"],
        token_budget=remaining_tokens,
        source_project_id=connection_project_id,
        model_name=model_name,
    )
    record_experiment_project_binding(
        record_path,
        task_id=task["id"],
        condition="C_ENGINE",
        project_id=project.id,
        run_id=run.id,
    )
    return project, run


def remaining_condition_token_budget(record: dict[str, Any], condition: str) -> int:
    if condition not in REQUIRED_EXPERIMENT_CONDITIONS:
        raise ValueError("LITERARY_EXPERIMENT_CONDITION_INVALID")
    limit = int(record["generation"]["per_condition_token_budget"])
    spent = sum(
        int(attempt.get("budget_token_reservation") or 0)
        for unit in record.get("chapter_units", [])
        if unit.get("condition") == condition
        for attempt in unit.get("attempts", [])
    )
    return max(0, limit - spent)


def ensure_legacy_baseline_chapter(db, project_id: str, task: dict[str, Any], chapter_number: int) -> Any:
    from datetime import datetime, timedelta
    from .models import Chapter, Character, Project, Scene, WorldEntity
    from .narrative_structure import NarrativeStructureService

    existing = db.scalar(select(Chapter).where(
        Chapter.project_id == project_id,
        Chapter.number == chapter_number,
        Chapter.active.is_(True),
    ))
    if existing:
        return existing
    chapters = task.get("chapters") or []
    if type(chapter_number) is not int or not 1 <= chapter_number <= len(chapters):
        raise ValueError("LITERARY_EXPERIMENT_CHAPTER_INVALID")
    project = db.get(Project, project_id)
    if not project:
        raise ValueError("LITERARY_EXPERIMENT_PROJECT_NOT_FOUND")
    previous_sequence = db.scalar(select(func.max(Scene.sequence)).where(Scene.project_id == project_id)) or 0
    if previous_sequence != chapter_number - 1:
        raise ValueError("LITERARY_EXPERIMENT_PRIOR_CHAPTER_REQUIRED")
    characters = db.scalars(select(Character).where(Character.project_id == project_id).order_by(Character.id)).all()
    location = db.scalar(select(WorldEntity).where(WorldEntity.project_id == project_id))
    if not characters or not location:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_SETUP_INVALID")
    db.add(Scene(
        project_id=project_id,
        sequence=chapter_number,
        world_time=datetime(2026, 1, 1) + timedelta(hours=chapter_number),
        location=location.name,
        participants=[character.id for character in characters],
        facts=[],
        result={"chapter_boundary_id": f"pilot-{task['id']}-chapter-{chapter_number:02d}"},
        summary=None,
        intent=None,
        story_threads=[],
        status="OCCURRED",
        history_status="ACTIVE",
    ))
    db.flush()
    NarrativeStructureService().sync(db, project_id)
    chapter = db.scalar(select(Chapter).where(
        Chapter.project_id == project_id,
        Chapter.number == chapter_number,
        Chapter.active.is_(True),
    ))
    if not chapter or chapter.pending_world_branch_id or chapter.source_world_branch_id:
        raise ValueError("LITERARY_EXPERIMENT_BASELINE_CHAPTER_INVALID")
    return chapter


def create_engine_experiment_run(
    db,
    task: dict[str, Any],
    *,
    experiment_id: str,
    token_budget: int,
    model_name: str,
    source_project_id: str | None = None,
) -> tuple[Any, Any]:
    if type(token_budget) is not int or token_budget < 1:
        raise ValueError("EXPERIMENT_TOKEN_BUDGET_INVALID")
    if not isinstance(model_name, str) or not model_name.strip():
        raise ValueError("EXPERIMENT_MODEL_NAME_REQUIRED")
    from .auto_director import AutoDirectorOrchestrator
    from .api_types import AutoDirectorRunCreatePayload
    from .models import Project

    character_names, location_name = task_cast_and_location(task["id"])
    project = Project(
        name=f"文学试点 C_ENGINE · {task['id']}",
        story_seed=task["premise"],
        target_chapter_words=1800,
        min_chapter_words=1,
        max_chapter_words=2600,
    )
    project.autonomy_settings = {"quality_gate": {"require_critic": True}}
    db.add(project)
    db.flush()
    if source_project_id:
        copy_generation_config(db, source_project_id, project.id, model_name)
    condition = experiment_configuration_from_task(task, "C_ENGINE")
    request = AutoDirectorRunCreatePayload(
        name=project.name,
        inspiration=task["premise"],
        genre=task["genre"],
        target_chapters=3,
        target_words_per_chapter=1800,
        max_chapters=1,
        max_repairs=0,
        max_tokens=token_budget,
        max_retries=0,
        require_direction_confirmation=False,
        idempotency_key=f"{experiment_id}:C_ENGINE:{task['id']}",
        literary_experiment={**condition, "experiment_id": experiment_id},
    )
    run = AutoDirectorOrchestrator().create(db, project, request)
    return project, run


@_experiment_ledger_locked
def record_experiment_project_binding(
    record_path: Path,
    *,
    task_id: str,
    condition: str,
    project_id: str,
    run_id: str | None = None,
) -> None:
    path = record_path.resolve()
    record = _read_record(path)
    if task_id not in {task["id"] for task in record["tasks"]} or condition not in CONDITION_ORDER:
        raise ValueError("EXPERIMENT_PROJECT_BINDING_INVALID")
    bindings = record.setdefault("project_bindings", {})
    key = f"{task_id}::{condition}"
    existing = bindings.get(key)
    value = {"project_id": project_id, "run_id": run_id}
    if existing and existing != value:
        raise ValueError("EXPERIMENT_PROJECT_BINDING_ALREADY_SET")
    bindings[key] = value
    _write_record_atomic(path, record)


def copy_generation_config(db, source_project_id: str, target_project_id: str, model_name: str) -> None:
    """Copy encrypted provider ciphertext within one isolated experiment DB."""
    from .models import (
        ProjectModelConfig,
        ProjectProviderCredential,
        ProviderCredentialPurpose,
    )

    source = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == source_project_id))
    if not source or source.provider != "openai_compatible" or not source.base_url:
        raise ValueError("EXPERIMENT_SOURCE_MODEL_CONFIG_REQUIRED")
    if source.base_url.rstrip("/") != "https://newapi.moeraku.com/v1" or source.shared_model != model_name or not source.single_model_mode:
        raise ValueError("EXPERIMENT_SOURCE_MODEL_ROUTE_MISMATCH")
    if not isinstance(model_name, str) or not model_name.strip():
        raise ValueError("EXPERIMENT_MODEL_NAME_REQUIRED")
    source_credential = db.scalar(select(ProjectProviderCredential).where(
        ProjectProviderCredential.project_id == source_project_id,
        ProjectProviderCredential.purpose == ProviderCredentialPurpose.GENERATION,
    ))
    if not source_credential:
        raise ValueError("EXPERIMENT_SOURCE_GENERATION_CREDENTIAL_REQUIRED")
    existing = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == target_project_id))
    if existing:
        raise ValueError("EXPERIMENT_TARGET_MODEL_CONFIG_EXISTS")
    target = ProjectModelConfig(
        project_id=target_project_id,
        provider=source.provider,
        base_url=source.base_url,
        single_model_mode=True,
        shared_model=model_name,
        character_model=model_name,
        world_model=model_name,
        director_model=model_name,
        repair_model=model_name,
        writer_model=model_name,
        critic_model=model_name,
        auto_failover=False,
        max_repair_attempts=0,
        request_timeout_seconds=source.request_timeout_seconds,
        max_retries=0,
        rate_limit_per_minute=source.rate_limit_per_minute,
        embedding_enabled=False,
        embedding_use_main_connection=True,
        embedding_provider="disabled",
    )
    db.add(target)
    db.flush()
    db.add(ProjectProviderCredential(
        project_id=target_project_id,
        purpose=ProviderCredentialPurpose.GENERATION,
        secret_ciphertext=source_credential.secret_ciphertext,
        secret_fingerprint=source_credential.secret_fingerprint,
        secret_hint=source_credential.secret_hint,
    ))


def create_chapter_units(record: dict[str, Any]) -> dict[str, Any]:
    result = deepcopy(record)
    if "chapter_units" in result:
        raise ValueError("EXPERIMENT_CHAPTER_UNITS_ALREADY_EXIST")
    if result.get("outputs"):
        raise ValueError("EXPERIMENT_OUTPUTS_ALREADY_EXIST")
    condition_ids = [
        item if isinstance(item, str) else item.get("id")
        for item in result.get("conditions", [])
    ]
    prompts = (result.get("generation") or {}).get("condition_prompt_fingerprints") or {}
    models = (result.get("generation") or {}).get("condition_model_names") or {}
    outputs = []
    for task in result.get("tasks") or []:
        for condition in condition_ids:
            outputs.append({
                "item_id": f"{task['id']}.three-chapter-window",
                "task_id": task["id"],
                "condition": condition,
                "status": "NOT_STARTED",
                "attempts": 0,
                "model_name": models.get(condition),
                "prompt_fingerprint": prompts.get(condition),
                "text_path": None,
                "text_sha256": None,
                "output_chars": None,
                "confirmed_tokens": 0,
                "unknown_usage_calls": 0,
                "reserved_tokens": 0,
                "elapsed_seconds": 0,
            })
    result["outputs"] = outputs
    result["chapter_units"] = chapter_unit_grid(result)
    result["cost_control"] = {
        "currency": "CNY",
        "total_hard_limit": EXPERIMENT_COST_LIMIT_CNY,
        "connection_test_limit": CONNECTION_TEST_COST_LIMIT_CNY,
        "connection_test_billed_cost": None,
        "total_billed_cost": None,
        "provider_account_cap": None,
        "provider_account_spend": None,
        "reserved_cost": 0.0,
        "provider_account_cap_confirmed": False,
        "status": "UNKNOWN",
        "reconciliation_required_before_next_call": True,
    }
    result["frozen_design_fingerprint"] = experiment_design_fingerprint(result)
    issues = validate_experiment_record(result)
    if issues:
        raise ValueError(f"EXPERIMENT_RECORD_INVALID:{issues[0]['code']}:{issues[0]['field']}")
    return result


def create_frozen_experiment_directory(
    directory: Path,
    record: dict[str, Any],
    manifest_path: Path,
) -> dict[str, Any]:
    directory = directory.resolve()
    manifest_path = manifest_path.resolve()
    if directory.exists() or not manifest_path.is_file():
        raise ValueError("EXPERIMENT_OUTPUT_PATH_INVALID")
    directory.mkdir(parents=True, exist_ok=False)
    try:
        manifest_bytes = manifest_path.read_bytes()
        record = deepcopy(record)
        record["corpus_manifest"] = "pilot-manifest.json"
        record["corpus_manifest_sha256"] = hashlib.sha256(manifest_bytes).hexdigest()
        (directory / "pilot-manifest.json").write_bytes(manifest_bytes)
        frozen = create_chapter_units(record)
        frozen["status"] = "FROZEN"
        frozen["execution_status"] = "NOT_STARTED"
        frozen["created_at"] = _utc_now()
        frozen["updated_at"] = frozen["created_at"]
        issues = validate_experiment_record(frozen)
        if issues:
            raise ValueError(f"EXPERIMENT_RECORD_INVALID:{issues[0]['code']}:{issues[0]['field']}")
        target = directory / "experiment.json"
        with target.open("x", encoding="utf-8", newline="\n") as output:
            json.dump(frozen, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        return frozen
    except Exception:
        for child in directory.iterdir():
            if child.is_file():
                child.unlink()
        directory.rmdir()
        raise


@_experiment_ledger_locked
def reconcile_experiment_cost(
    record_path: Path,
    *,
    connection_test_billed_cost_cny: float,
    total_billed_cost_cny: float,
    provider_account_cap_cny: float,
    provider_account_spend_cny: float,
    attempt_billed_costs: list[dict[str, Any]],
) -> dict[str, Any]:
    path = record_path.resolve()
    record = _read_record(path)
    values = (
        connection_test_billed_cost_cny,
        total_billed_cost_cny,
        provider_account_cap_cny,
        provider_account_spend_cny,
    )
    if any(not isinstance(value, (int, float)) or value < 0 for value in values):
        raise ValueError("EXPERIMENT_COST_RECONCILIATION_INVALID")
    if connection_test_billed_cost_cny > CONNECTION_TEST_COST_LIMIT_CNY:
        raise ValueError("EXPERIMENT_CONNECTION_COST_LIMIT_EXCEEDED")
    if total_billed_cost_cny < connection_test_billed_cost_cny or total_billed_cost_cny > EXPERIMENT_COST_LIMIT_CNY:
        raise ValueError("EXPERIMENT_TOTAL_CNY_BUDGET_EXCEEDED")
    if provider_account_cap_cny <= 0 or provider_account_cap_cny > EXPERIMENT_COST_LIMIT_CNY:
        raise ValueError("EXPERIMENT_PROVIDER_ACCOUNT_CAP_INVALID")
    if provider_account_spend_cny > provider_account_cap_cny:
        raise ValueError("EXPERIMENT_PROVIDER_ACCOUNT_CAP_EXCEEDED")
    if provider_account_spend_cny < total_billed_cost_cny:
        raise ValueError("EXPERIMENT_PROVIDER_SPEND_BELOW_EXPERIMENT_COST")
    control = record["cost_control"]
    if control.get("total_billed_cost") is not None and total_billed_cost_cny < control["total_billed_cost"]:
        raise ValueError("EXPERIMENT_BILLED_COST_CANNOT_DECREASE")
    required_attempts = {
        (unit["unit_id"], attempt["attempt_number"]): attempt
        for unit in record.get("chapter_units", [])
        for attempt in unit.get("attempts", [])
        if attempt.get("attempts", 0) > 0 and attempt.get("billed_cost_cny") is None
    }
    supplied_costs: dict[tuple[str, int], float] = {}
    for item in attempt_billed_costs:
        if not isinstance(item, dict):
            raise ValueError("EXPERIMENT_ATTEMPT_COST_RECORD_INVALID")
        unit_id, attempt_number, cost = item.get("unit_id"), item.get("attempt_number"), item.get("billed_cost_cny")
        if not isinstance(unit_id, str) or type(attempt_number) is not int or not isinstance(cost, (int, float)) or cost < 0:
            raise ValueError("EXPERIMENT_ATTEMPT_COST_RECORD_INVALID")
        key = (unit_id, attempt_number)
        if key in supplied_costs or key not in required_attempts:
            raise ValueError("EXPERIMENT_ATTEMPT_COST_REFERENCE_INVALID")
        supplied_costs[key] = float(cost)
    if set(supplied_costs) != set(required_attempts):
        raise ValueError("EXPERIMENT_ATTEMPT_COSTS_INCOMPLETE")
    measured_total = connection_test_billed_cost_cny + sum(supplied_costs.values())
    if abs(measured_total - total_billed_cost_cny) > 0.005:
        raise ValueError("EXPERIMENT_BILLED_TOTAL_MISMATCH")
    for key, cost in supplied_costs.items():
        required_attempts[key]["billed_cost_cny"] = cost
    control.update({
        "connection_test_billed_cost": connection_test_billed_cost_cny,
        "total_billed_cost": total_billed_cost_cny,
        "provider_account_cap": provider_account_cap_cny,
        "provider_account_spend": provider_account_spend_cny,
        "provider_account_cap_confirmed": True,
        "status": "CONFIRMED",
        "reserved_cost": 0.0,
        "reconciled_at": _utc_now(),
    })
    record["updated_at"] = _utc_now()
    _write_record_atomic(path, record)
    return deepcopy(control)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_record(path: Path) -> dict[str, Any]:
    record = json.loads(path.read_text(encoding="utf-8"))
    expected = record.get("frozen_design_fingerprint")
    actual = experiment_design_fingerprint(record)
    if not isinstance(expected, str) or expected != actual:
        raise ValueError("EXPERIMENT_FROZEN_DESIGN_CHANGED")
    return record


def _write_record_atomic(path: Path, record: dict[str, Any]) -> None:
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
            os.fsync(output.fileno())
        os.replace(temporary_path, path)
    finally:
        if temporary_path and temporary_path.exists():
            temporary_path.unlink()


@_experiment_ledger_locked
def start_chapter_attempt(
    record_path: Path,
    unit_id: str,
    *,
    expected_cost_cny: float | None = None,
    expected_token_reserve: int | None = None,
) -> dict[str, Any]:
    path = record_path.resolve()
    record = _read_record(path)
    if record.get("execution_status") == "COMPLETE":
        raise ValueError("EXPERIMENT_ALREADY_COMPLETE")

    unit = next((item for item in record["chapter_units"] if item["unit_id"] == unit_id), None)
    if not unit:
        raise ValueError("EXPERIMENT_CHAPTER_UNIT_NOT_FOUND")
    if unit["status"] == "COMPLETED":
        raise ValueError("EXPERIMENT_CHAPTER_UNIT_ALREADY_COMPLETED")
    if any(item["status"] == "RUNNING" for item in unit["attempts"]):
        raise ValueError("EXPERIMENT_CHAPTER_UNIT_ALREADY_RUNNING")
    if any(
        other_unit["unit_id"] != unit_id and any(
            item["status"] == "RUNNING" for item in other_unit["attempts"]
        )
        for other_unit in record["chapter_units"]
    ):
        raise ValueError("EXPERIMENT_SINGLE_CONCURRENCY_REQUIRED")

    cost_control = record.get("cost_control") or {}
    if (
        cost_control.get("status") != "CONFIRMED"
        or not cost_control.get("provider_account_cap_confirmed")
        or expected_cost_cny is None
        or expected_token_reserve is None
    ):
        raise ValueError("EXPERIMENT_COST_RECONCILIATION_REQUIRED")
    if expected_cost_cny <= 0 or type(expected_token_reserve) is not int or expected_token_reserve <= 0 or cost_control.get("total_billed_cost") is None or cost_control.get("provider_account_spend") is None:
        raise ValueError("EXPERIMENT_COST_ESTIMATE_INVALID")
    if (
        cost_control["total_billed_cost"] + cost_control["reserved_cost"] + expected_cost_cny > cost_control["total_hard_limit"]
        or cost_control["provider_account_spend"] + cost_control["reserved_cost"] + expected_cost_cny > cost_control["provider_account_cap"]
    ):
        raise ValueError("EXPERIMENT_TOTAL_CNY_BUDGET_EXCEEDED")
    if expected_token_reserve > remaining_condition_token_budget(record, unit["condition"]):
        raise ValueError("EXPERIMENT_CONDITION_TOKEN_BUDGET_EXCEEDED")
    if unit["condition"] == "B_MEMORY" and unit["chapter_number"] > 1:
        prior_units = [
            item for item in record["chapter_units"]
            if item["task_id"] == unit["task_id"]
            and item["condition"] == unit["condition"]
            and item["chapter_number"] < unit["chapter_number"]
        ]
        if any(item["status"] != "COMPLETED" for item in prior_units):
            raise ValueError("EXPERIMENT_PRIOR_CHAPTER_REQUIRED")
    attempt = {
        "attempt_number": len(unit["attempts"]) + 1,
        "status": "RUNNING",
        "started_at": _utc_now(),
        "provider": record["generation"]["model_provider"],
        "model_name": record["generation"]["condition_model_names"][unit["condition"]],
        "condition_prompt_fingerprint": record["generation"]["condition_prompt_fingerprints"][unit["condition"]],
        "generation_parameters": deepcopy(record["generation"]["sampling"]),
        "expected_cost_cny": expected_cost_cny,
        "budget_token_reservation": expected_token_reserve,
        "prompt_fingerprint": None,
        "model_name": None,
        "attempts": 0,
        "confirmed_tokens": 0,
        "unknown_usage_calls": 0,
        "reserved_tokens": 0,
        "elapsed_seconds": None,
        "text_path": None,
        "text_sha256": None,
        "output_chars": None,
        "failure_code": None,
        "billed_cost_cny": None,
    }
    unit["attempts"].append(attempt)
    unit["status"] = "RUNNING"
    parent = next(
        item for item in record["outputs"]
        if item["task_id"] == unit["task_id"] and item["condition"] == unit["condition"]
    )
    if parent["status"] != "COMPLETED":
        parent["status"] = "RUNNING"
        parent["model_name"] = record["generation"]["condition_model_names"][unit["condition"]]
        parent["prompt_fingerprint"] = record["generation"]["condition_prompt_fingerprints"][unit["condition"]]
    cost_control["reserved_cost"] += expected_cost_cny
    record["execution_status"] = "RUNNING"
    record["updated_at"] = _utc_now()
    _write_record_atomic(path, record)
    return deepcopy(attempt)


@_experiment_ledger_locked
def finish_chapter_attempt(
    record_path: Path,
    unit_id: str,
    attempt_number: int,
    *,
    status: str,
    model_name: str,
    prompt_fingerprint: str,
    attempts: int,
    confirmed_tokens: int,
    unknown_usage_calls: int,
    reserved_tokens: int,
    elapsed_seconds: float,
    failure_code: str | None = None,
    text: str | None = None,
    literary_summary: str | None = None,
    character_memory_updates: list[dict[str, str]] | None = None,
    billed_cost_cny: float | None = None,
) -> dict[str, Any]:
    if status not in ATTEMPT_TERMINAL_STATUSES:
        raise ValueError("EXPERIMENT_ATTEMPT_STATUS_INVALID")
    path = record_path.resolve()
    record = _read_record(path)
    unit = next((item for item in record["chapter_units"] if item["unit_id"] == unit_id), None)
    if not unit:
        raise ValueError("EXPERIMENT_CHAPTER_UNIT_NOT_FOUND")
    attempt = next((item for item in unit["attempts"] if item["attempt_number"] == attempt_number), None)
    if not attempt or attempt["status"] != "RUNNING":
        raise ValueError("EXPERIMENT_RUNNING_ATTEMPT_NOT_FOUND")
    if any(
        type(value) is not int or value < 0
        for value in (attempts, confirmed_tokens, unknown_usage_calls, reserved_tokens)
    ) or elapsed_seconds < 0:
        raise ValueError("EXPERIMENT_ATTEMPT_METRIC_INVALID")
    if not isinstance(model_name, str) or not model_name.strip() or not isinstance(prompt_fingerprint, str) or not prompt_fingerprint.strip():
        raise ValueError("EXPERIMENT_ATTEMPT_IDENTITY_INVALID")
    expected_model = record["generation"]["condition_model_names"][unit["condition"]]
    if model_name != expected_model:
        raise ValueError("EXPERIMENT_ATTEMPT_MODEL_MISMATCH")
    if billed_cost_cny is not None and (not isinstance(billed_cost_cny, (int, float)) or billed_cost_cny < 0):
        raise ValueError("EXPERIMENT_ATTEMPT_COST_INVALID")
    if status == "COMPLETED" and (not isinstance(text, str) or not text.strip()):
        raise ValueError("EXPERIMENT_COMPLETED_TEXT_REQUIRED")
    if status == "COMPLETED" and unit["condition"] == "B_MEMORY":
        if not isinstance(literary_summary, str) or not literary_summary.strip():
            raise ValueError("EXPERIMENT_PRIOR_SUMMARY_REQUIRED")
        if not character_memory_updates:
            raise ValueError("EXPERIMENT_MEMORY_UPDATE_REQUIRED")
    if status != "COMPLETED" and not isinstance(failure_code, str):
        raise ValueError("EXPERIMENT_FAILURE_CODE_REQUIRED")

    attempt.update({
        "status": status,
        "finished_at": _utc_now(),
        "model_name": model_name,
        "prompt_fingerprint": prompt_fingerprint,
        "attempts": attempts,
        "confirmed_tokens": confirmed_tokens,
        "unknown_usage_calls": unknown_usage_calls,
        "reserved_tokens": reserved_tokens,
        "elapsed_seconds": elapsed_seconds,
        "failure_code": failure_code,
        "billed_cost_cny": billed_cost_cny,
        "literary_summary": literary_summary if unit["condition"] == "B_MEMORY" else None,
        "character_memory_updates": character_memory_updates or [] if unit["condition"] == "B_MEMORY" else [],
    })
    cost_control = record["cost_control"]
    if billed_cost_cny is None:
        cost_control["status"] = "UNKNOWN"
        cost_control["reconciliation_required_before_next_call"] = True
    else:
        actual_cost = float(billed_cost_cny)
        expected_cost = float(attempt["expected_cost_cny"])
        cost_control["reserved_cost"] = max(0.0, float(cost_control["reserved_cost"]) - expected_cost)
        cost_control["total_billed_cost"] = float(cost_control["total_billed_cost"]) + actual_cost
        cost_control["provider_account_spend"] = float(cost_control["provider_account_spend"]) + actual_cost
        if cost_control["total_billed_cost"] > cost_control["total_hard_limit"] or cost_control["provider_account_spend"] > cost_control["provider_account_cap"]:
            cost_control["status"] = "BUDGET_BREACH"
            record["execution_status"] = "BLOCKED_BUDGET_BREACH"
    if any(
        not isinstance(item, dict)
        or not isinstance(item.get("character_id"), str)
        or not isinstance(item.get("memory"), str)
        or not item["memory"].strip()
        or len(item["memory"]) > 2600
        for item in attempt["character_memory_updates"]
    ):
        raise ValueError("EXPERIMENT_MEMORY_UPDATE_INVALID")
    if status == "COMPLETED" and attempts < 1:
        raise ValueError("EXPERIMENT_COMPLETED_ATTEMPTS_REQUIRED")
    if isinstance(text, str) and text.strip():
        text_directory = path.parent / "chapter-texts"
        text_directory.mkdir(parents=True, exist_ok=True)
        filename = f"{unit_id.replace('::', '--')}-attempt-{attempt_number:02d}.md"
        text_path = (text_directory / filename).resolve()
        if not text_path.is_relative_to(path.parent):
            raise ValueError("EXPERIMENT_TEXT_PATH_INVALID")
        if text_path.exists():
            raise ValueError("EXPERIMENT_ATTEMPT_TEXT_ALREADY_EXISTS")
        text_bytes = text.encode("utf-8")
        with text_path.open("xb") as output:
            output.write(text_bytes)
            output.flush()
            os.fsync(output.fileno())
        attempt.update({
            "text_path": text_path.relative_to(path.parent).as_posix(),
            "text_sha256": hashlib.sha256(text_bytes).hexdigest(),
            "output_chars": len(text),
        })
    attempt["budget_token_reservation"] = confirmed_tokens + reserved_tokens
    unit["status"] = status
    task_condition_units = [
        item for item in record["chapter_units"]
        if item["task_id"] == unit["task_id"] and item["condition"] == unit["condition"]
    ]
    parent = next(
        item for item in record["outputs"]
        if item["task_id"] == unit["task_id"] and item["condition"] == unit["condition"]
    )
    if all(item["status"] == "COMPLETED" for item in task_condition_units):
        ordered = sorted(task_condition_units, key=lambda item: item["chapter_number"])
        text_parts = []
        for chapter_unit in ordered:
            latest = chapter_unit["attempts"][-1]
            chapter_text = (path.parent / latest["text_path"]).read_text(encoding="utf-8")
            text_parts.append(f"# 第 {chapter_unit['chapter_number']} 章\n\n{chapter_text}")
        window_text = "\n\n".join(text_parts) + "\n"
        window_bytes = window_text.encode("utf-8")
        window_path = path.parent / "chapter-texts" / f"{unit['task_id']}--{unit['condition']}--window.md"
        window_path.write_bytes(window_bytes)
        all_attempts = [attempt_row for chapter_unit in task_condition_units for attempt_row in chapter_unit["attempts"]]
        parent.update({
            "status": "COMPLETED",
            "text_path": window_path.relative_to(path.parent).as_posix(),
            "text_sha256": hashlib.sha256(window_bytes).hexdigest(),
            "output_chars": len(window_text),
            "attempts": sum(item["attempts"] for item in all_attempts),
            "confirmed_tokens": sum(item["confirmed_tokens"] for item in all_attempts),
            "unknown_usage_calls": sum(item["unknown_usage_calls"] for item in all_attempts),
            "reserved_tokens": sum(item["reserved_tokens"] for item in all_attempts),
            "elapsed_seconds": sum(item["elapsed_seconds"] or 0 for item in all_attempts),
            "model_name": model_name,
            "prompt_fingerprint": record["generation"]["condition_prompt_fingerprints"][unit["condition"]],
        })
    elif status in {"FAILED", "BLOCKED", "INTERRUPTED"}:
        parent["status"] = status
        all_attempts = [attempt_row for chapter_unit in task_condition_units for attempt_row in chapter_unit["attempts"]]
        parent["attempts"] = sum(item["attempts"] for item in all_attempts)
        parent["confirmed_tokens"] = sum(item["confirmed_tokens"] for item in all_attempts)
        parent["unknown_usage_calls"] = sum(item["unknown_usage_calls"] for item in all_attempts)
        parent["reserved_tokens"] = sum(item["reserved_tokens"] for item in all_attempts)
        parent["elapsed_seconds"] = sum(item["elapsed_seconds"] or 0 for item in all_attempts)
        parent["model_name"] = model_name
        parent["prompt_fingerprint"] = record["generation"]["condition_prompt_fingerprints"][unit["condition"]]
    elif status == "RUNNING":
        parent["status"] = "RUNNING"
    record["execution_status"] = (
        "COMPLETE"
        if all(item["status"] in {"COMPLETED", "FAILED", "BLOCKED", "INTERRUPTED"} for item in record["chapter_units"])
        else "RUNNING"
    )
    record["updated_at"] = _utc_now()
    _write_record_atomic(path, record)
    return deepcopy(attempt)
