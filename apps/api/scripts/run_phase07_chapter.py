"""Run one explicitly budgeted A_BASELINE/B_MEMORY chapter unit."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time
from typing import Any

from sqlalchemy import select


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
API_ROOT = REPOSITORY_ROOT / "apps/api"
sys.path.insert(0, str(API_ROOT))

from app.ai.errors import ModelProviderError
from app.ai.factory import get_model_provider
from app.ai.provider import classify_usage
from app.author_recovery import unknown_call_reserve
from app.literary_experiment_runner import (
    CONNECTION_TEST_COST_LIMIT_CNY,
    copy_generation_config,
    ensure_legacy_baseline_chapter,
    finish_chapter_attempt,
    load_frozen_task,
    previous_condition_context,
    record_experiment_project_binding,
    start_chapter_attempt,
)
from app.model_router import ModelRouter, ProviderCredentialResolver
from app.models import Character, Project, ProjectModelConfig
from app.settings import Settings, get_settings
from app.writer import WriterDraftStatus, WriterProjectionService


class AttemptProvider:
    def __init__(self, provider: Any, *, max_calls: int, max_output_tokens: int, chapter_reserve: int):
        self.provider = provider
        self.name = getattr(provider, "name", None)
        self.max_calls = max_calls
        self.max_output_tokens = max_output_tokens
        self.chapter_reserve = chapter_reserve
        self.calls = 0
        self.confirmed_tokens = 0
        self.unknown_usage_calls = 0
        self.reserved_tokens = 0
        self.elapsed_ms = 0
        self.last_result = None

    def generate(self, messages: list[dict[str, str]], model: str):
        if self.calls >= self.max_calls:
            raise ModelProviderError("EXPERIMENT_CHAPTER_CALL_LIMIT", accounted_calls=0)
        if self.confirmed_tokens + self.reserved_tokens + self.max_output_tokens > self.chapter_reserve:
            raise ModelProviderError("TOKEN_BUDGET_EXCEEDED", accounted_calls=0)
        started = time.perf_counter()
        try:
            result = self.provider.generate(messages, model)
        except ModelProviderError as exc:
            self.calls += exc.accounted_calls
            classified = classify_usage(exc.usage, exc.accounted_calls)
            self.confirmed_tokens += int(classified["total_tokens"])
            self.unknown_usage_calls += int(classified["unknown_usage_calls"])
            self.reserved_tokens += self.max_output_tokens * int(classified["unknown_usage_calls"])
            self.elapsed_ms += int((time.perf_counter() - started) * 1000)
            raise
        self.last_result = result
        self.calls += result.attempts
        classified = classify_usage(result.usage, result.attempts)
        self.confirmed_tokens += int(classified["total_tokens"])
        self.unknown_usage_calls += int(classified["unknown_usage_calls"])
        self.reserved_tokens += self.max_output_tokens * int(classified["unknown_usage_calls"])
        self.elapsed_ms += result.latency_ms
        return result


def _load_workspace(workspace: Path) -> tuple[dict[str, Any], Path]:
    workspace = workspace.resolve()
    summary_path = workspace / "workspace-summary.json"
    if not summary_path.is_file():
        raise ValueError("PHASE07_WORKSPACE_NOT_FOUND")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    if Path(summary["workspace"]).resolve() != workspace:
        raise ValueError("PHASE07_WORKSPACE_IDENTITY_MISMATCH")
    os.chdir(workspace)
    os.environ["DATABASE_URL"] = "sqlite:///" + Path(summary["database"]).resolve().as_posix()
    os.environ["LITERARY_EXPERIMENT_ROOT"] = summary["experiment_directory"]
    os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
    os.environ.pop("AI_API_KEY", None)
    Settings.model_config["env_file"] = str(workspace / ".env")
    get_settings.cache_clear()
    return summary, Path(summary["experiment_record"]).resolve()


def run_baseline_unit(workspace: Path, unit_id: str, expected_cost_cny: float) -> dict[str, Any]:
    summary, record_path = _load_workspace(workspace)
    record = json.loads(record_path.read_text(encoding="utf-8"))
    unit = next((item for item in record["chapter_units"] if item["unit_id"] == unit_id), None)
    if not unit or unit["condition"] not in {"A_BASELINE", "B_MEMORY"}:
        raise ValueError("PHASE07_BASELINE_UNIT_INVALID")
    task = load_frozen_task(record_path, record, unit["task_id"])
    attempt = start_chapter_attempt(
        record_path,
        unit_id,
        expected_cost_cny=expected_cost_cny,
        expected_token_reserve=8192,
    )

    db = None
    tracker = None
    failure_code = None
    draft = None
    try:
        from app.db import SessionLocal
        from app.literary_experiment_runner import (
            create_legacy_baseline_project,
            normalize_writer_experiment,
        )
        from app.models import ProjectProviderCredential, ProviderCredentialPurpose

        db = SessionLocal()
        binding_key = f"{unit['task_id']}::{unit['condition']}"
        binding = record.get("project_bindings", {}).get(binding_key)
        if binding:
            project = db.get(Project, binding["project_id"])
            if not project:
                raise ValueError("EXPERIMENT_BOUND_PROJECT_MISSING")
        else:
            project, _ = create_legacy_baseline_project(
                db, task, unit["condition"],
                run_id=f"{record['experiment_id']}:{unit['task_id']}:{unit['condition']}",
            )
            copy_generation_config(
                db,
                summary["connection_test_project_id"],
                project.id,
                record["generation"]["condition_model_names"][unit["condition"]],
            )
            db.commit()
            record_experiment_project_binding(
                record_path,
                task_id=unit["task_id"],
                condition=unit["condition"],
                project_id=project.id,
            )
            record = json.loads(record_path.read_text(encoding="utf-8"))

        chapter = ensure_legacy_baseline_chapter(db, project.id, task, unit["chapter_number"])
        from app.planning import chapter_task_context
        task_context = chapter_task_context(db, project.id, unit["chapter_number"], required=True)
        actor = db.get(Character, task_context["pov_character_ref"])
        character_ids = list(task_context.get("cast_refs") or [])
        if not actor or actor.id not in character_ids:
            raise ValueError("EXPERIMENT_BASELINE_POV_INVALID")
        literary_context = previous_condition_context(
            record,
            unit["task_id"],
            unit["condition"],
            unit["chapter_number"],
            character_ids=character_ids,
            record_directory=record_path.parent,
        )
        literary_context.update({
            "experiment_id": record["experiment_id"],
            "task_id": unit["task_id"],
        })
        settings = get_settings()
        route = ModelRouter().resolve(db, project.id, settings, "WRITER")
        if route.provider != record["generation"]["model_provider"] or route.model != record["generation"]["condition_model_names"][unit["condition"]]:
            raise ValueError("EXPERIMENT_WRITER_ROUTE_MISMATCH")
        config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == project.id))
        credential = db.scalar(select(ProjectProviderCredential).where(
            ProjectProviderCredential.project_id == project.id,
            ProjectProviderCredential.purpose == ProviderCredentialPurpose.GENERATION,
        ))
        if not credential or config.max_retries != 0:
            raise ValueError("EXPERIMENT_WRITER_CONFIG_INCOMPLETE")
        provider = get_model_provider(
            settings, route.provider, route.base_url,
            ProviderCredentialResolver().generation_key(db, project.id, settings),
            timeout_seconds=config.request_timeout_seconds,
            max_retries=0,
            rate_limit_per_minute=config.rate_limit_per_minute,
        )
        tracker = AttemptProvider(provider, max_calls=2, max_output_tokens=4096, chapter_reserve=8192)
        request = {
            "pov_mode": task_context["pov_mode"],
            "pov_character_id": actor.id,
            "literary_experiment": normalize_writer_experiment(literary_context),
            "client_request_id": f"{record['experiment_id']}:{unit['unit_id']}:attempt-{attempt['attempt_number']}",
        }
        draft = WriterProjectionService().render(
            db,
            chapter.id,
            request,
            provider=tracker,
            model=route.model,
            settings=settings,
        )
        db.commit()
        if draft.status != WriterDraftStatus.VALIDATED:
            failure_code = (draft.validation_report or {}).get("issues", [{}])[0].get("code", "WRITER_DRAFT_FAILED")
        elif not isinstance(draft.content, str) or len(draft.content) > 2600:
            failure_code = "LITERARY_EXPERIMENT_OUTPUT_CHAR_LIMIT"
        else:
            result = tracker.last_result
            response = finish_chapter_attempt(
                record_path, unit_id, attempt["attempt_number"],
                status="COMPLETED",
                model_name=result.model if result else route.model,
                prompt_fingerprint=draft.prompt_fingerprint or "UNKNOWN",
                attempts=tracker.calls,
                confirmed_tokens=tracker.confirmed_tokens,
                unknown_usage_calls=tracker.unknown_usage_calls,
                reserved_tokens=tracker.reserved_tokens,
                elapsed_seconds=tracker.elapsed_ms / 1000,
                text=draft.content,
                literary_summary=(draft.validation_report or {}).get("literary_experiment", {}).get("literary_summary"),
                character_memory_updates=(draft.validation_report or {}).get("literary_experiment", {}).get("character_memory_updates"),
            )
            return {
                "status": response["status"],
                "unit_id": unit_id,
                "attempt_number": attempt["attempt_number"],
                "model": result.model if result else route.model,
                "calls": tracker.calls,
                "confirmed_tokens": tracker.confirmed_tokens,
                "unknown_usage_calls": tracker.unknown_usage_calls,
                "reserved_tokens": tracker.reserved_tokens,
                "elapsed_seconds": tracker.elapsed_ms / 1000,
                "text_sha256": response.get("text_sha256"),
                "provider_cost_status": "UNKNOWN",
                "next_call_allowed": False,
            }
    except Exception as exc:
        failure_code = getattr(exc, "code", None) or (str(exc) if str(exc).isupper() and len(str(exc)) < 100 else "LITERARY_EXPERIMENT_BASELINE_FAILED")
        if db:
            db.rollback()
    finally:
        if db:
            db.close()

    calls = tracker.calls if tracker else 0
    return finish_chapter_attempt(
        record_path, unit_id, attempt["attempt_number"],
        status="FAILED" if calls else "BLOCKED",
        model_name=record["generation"]["condition_model_names"][unit["condition"]],
        prompt_fingerprint=(draft.prompt_fingerprint if draft else None) or record["generation"]["condition_prompt_fingerprints"][unit["condition"]],
        attempts=calls,
        confirmed_tokens=tracker.confirmed_tokens if tracker else 0,
        unknown_usage_calls=tracker.unknown_usage_calls if tracker else 0,
        reserved_tokens=tracker.reserved_tokens if tracker else 0,
        elapsed_seconds=(tracker.elapsed_ms / 1000) if tracker else 0,
        failure_code=failure_code or "LITERARY_EXPERIMENT_BASELINE_FAILED",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--unit-id", required=True)
    parser.add_argument("--expected-cost-cny", required=True, type=float)
    args = parser.parse_args()
    print(json.dumps(
        run_baseline_unit(args.workspace, args.unit_id, args.expected_cost_cny),
        ensure_ascii=False,
        indent=2,
    ))


if __name__ == "__main__":
    main()
