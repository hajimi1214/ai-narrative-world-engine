"""Start or resume one isolated C_ENGINE chapter and record its final outcome."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import time

import httpx
from sqlalchemy import select


def run_c_engine_chapter(workspace: Path, unit_id: str, expected_cost_cny: float, *, max_wait_seconds: int = 1800) -> dict:
    workspace = workspace.resolve()
    summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
    record_path = Path(summary["experiment_record"]).resolve()
    record = json.loads(record_path.read_text(encoding="utf-8"))
    unit = next((item for item in record["chapter_units"] if item["unit_id"] == unit_id), None)
    if not unit or unit["condition"] != "C_ENGINE":
        raise ValueError("PHASE07_C_ENGINE_UNIT_INVALID")
    from app.literary_experiment_runner import (
        finish_chapter_attempt,
        load_frozen_task,
        prepare_engine_project_and_run,
        remaining_condition_token_budget,
        record_experiment_project_binding,
        start_chapter_attempt,
    )
    task = load_frozen_task(record_path, record, unit["task_id"])

    attempt = start_chapter_attempt(
        record_path,
        unit_id,
        expected_cost_cny=expected_cost_cny,
        expected_token_reserve=24000,
    )
    previous_usage: dict[str, int] = {}
    try:
        from app.db import SessionLocal
        from app.models import AutoDirectorRun, AutoDirectorRunStatus
        from app.settings import get_settings

        with SessionLocal() as db:
            binding = record.get("project_bindings", {}).get(f"{unit['task_id']}::C_ENGINE")
            if binding:
                project_id, run_id = binding["project_id"], binding.get("run_id")
                run = db.get(AutoDirectorRun, run_id) if run_id else None
                if not run or run.project_id != project_id:
                    raise ValueError("EXPERIMENT_C_ENGINE_RUN_BINDING_INVALID")
                if run.status == AutoDirectorRunStatus.COMPLETED:
                    raise ValueError("EXPERIMENT_C_ENGINE_RUN_ALREADY_COMPLETED")
                if unit["chapter_number"] > 1 and run.status != AutoDirectorRunStatus.PAUSED:
                    raise ValueError("EXPERIMENT_C_ENGINE_RUN_NOT_AT_CHAPTER_CHECKPOINT")
                previous_usage = {
                    "calls": int(run.total_calls or 0),
                    "total_tokens": int(run.total_tokens or 0),
                    "unknown_usage_calls": int((run.token_usage or {}).get("unknown_usage_calls") or 0),
                    "reserved_tokens": int((run.token_usage or {}).get("reserved_tokens") or 0),
                    "latency_ms": int(run.latency_ms or 0),
                }
                project_id = project_id
            else:
                project, run = prepare_engine_project_and_run(
                    db,
                    record_path,
                    task,
                    connection_project_id=summary["connection_test_project_id"],
                )
                project_id, run_id = project.id, run.id
                previous_usage = {key: 0 for key in ("calls", "total_tokens", "unknown_usage_calls", "reserved_tokens", "latency_ms")}
                db.commit()
                record_experiment_project_binding(
                    record_path,
                    task_id=unit["task_id"],
                    condition="C_ENGINE",
                    project_id=project_id,
                    run_id=run_id,
                )
            if unit["chapter_number"] > 1:
                run = db.get(AutoDirectorRun, run_id)
                already_used = int(run.total_tokens or 0) + int((run.context or {}).get("recovery_reserved_tokens") or 0)
                current_chapter_reserve = int(attempt.get("budget_token_reservation") or 0)
                next_run_limit = already_used + remaining_condition_token_budget(record, "C_ENGINE") + current_chapter_reserve
                if next_run_limit < 1:
                    raise ValueError("EXPERIMENT_CONDITION_TOKEN_BUDGET_EXHAUSTED")
                run_settings = dict(run.settings or {})
                run_settings["max_tokens"] = next_run_limit
                run.settings = run_settings
                db.commit()

            if unit["chapter_number"] > 1:
                base_url = os.getenv("PHASE07_LOCAL_API_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
                endpoint = f"{base_url}/projects/{project_id}/auto-director/runs/{run_id}/resume"
                response = httpx.post(endpoint, json={}, timeout=15)
                if response.status_code != 200:
                    raise ValueError(f"EXPERIMENT_C_ENGINE_RESUME_FAILED:{response.status_code}")

        deadline = time.monotonic() + max_wait_seconds
        last_state = None
        while time.monotonic() < deadline:
            response = httpx.get(
                f"http://127.0.0.1:8000/projects/{project_id}/auto-director/runs/{run_id}",
                timeout=10,
            )
            if response.status_code != 200:
                time.sleep(1)
                continue
            last_state = response.json()
            if last_state.get("status") != "RUNNING":
                break
            time.sleep(1)
        if not last_state or last_state.get("status") == "RUNNING":
            raise ValueError("EXPERIMENT_C_ENGINE_WAIT_INTERRUPTED")

        adopted_chapters = (last_state.get("context") or {}).get("completed_chapters") or []
        if unit["chapter_number"] in adopted_chapters:
            with SessionLocal() as db:
                from app.models import Chapter, ChapterWriterDraft
                chapter = db.scalar(select(Chapter).where(
                    Chapter.project_id == project_id,
                    Chapter.number == unit["chapter_number"],
                    Chapter.active.is_(True),
                ))
                draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id) if chapter and chapter.current_writer_draft_id else None
                if not draft or not draft.content:
                    raise ValueError("EXPERIMENT_C_ENGINE_ADOPTED_DRAFT_MISSING")
                current = (last_state.get("token_usage") or {})
                usage_delta = {
                    key: max(0, int(current.get(key, 0) or 0) - previous_usage[key])
                    for key in ("total_tokens", "unknown_usage_calls", "reserved_tokens")
                }
                current_calls = int((last_state.get("usage_metrics") or {}).get("calls") or last_state.get("token_usage", {}).get("total_calls") or 0)
                current_latency = int(last_state.get("latency_ms") or 0)
                output_text = draft.content
                actual_prompt_fingerprint = draft.prompt_fingerprint or "UNKNOWN"
                model_name = draft.model or record["generation"]["condition_model_names"]["C_ENGINE"]
            latest_checkpoint = last_state.get("checkpoint") or last_state.get("latest_checkpoint") or {}
            finish_chapter_attempt(
                record_path,
                unit_id,
                attempt["attempt_number"],
                status="COMPLETED",
                model_name=model_name,
                prompt_fingerprint=actual_prompt_fingerprint,
                attempts=max(1, current_calls - previous_usage["calls"]),
                confirmed_tokens=usage_delta["total_tokens"],
                unknown_usage_calls=usage_delta["unknown_usage_calls"],
                reserved_tokens=usage_delta["reserved_tokens"],
                elapsed_seconds=max(0, current_latency - previous_usage["latency_ms"]) / 1000,
                text=output_text,
                billed_cost_cny=None,
            )
            return {
                "status": "COMPLETED",
                "unit_id": unit_id,
                "attempt_number": attempt["attempt_number"],
                "run_id": run_id,
                "project_id": project_id,
                "adopted": True,
                "chapter_number": unit["chapter_number"],
                "checkpoint": latest_checkpoint,
                "confirmed_tokens": usage_delta["total_tokens"],
                "unknown_usage_calls": usage_delta["unknown_usage_calls"],
                "reserved_tokens": usage_delta["reserved_tokens"],
                "supplier_cost": "UNKNOWN",
            }
        finish_chapter_attempt(
            record_path,
            unit_id,
            attempt["attempt_number"],
            status="BLOCKED",
            model_name=record["generation"]["condition_model_names"]["C_ENGINE"],
            prompt_fingerprint=record["generation"]["condition_prompt_fingerprints"]["C_ENGINE"],
            attempts=0,
            confirmed_tokens=0,
            unknown_usage_calls=0,
            reserved_tokens=0,
            elapsed_seconds=max(0, max_wait_seconds - max(0, deadline - time.monotonic())),
            failure_code=last_state.get("pause_reason") or last_state.get("status") or "C_ENGINE_NOT_ADOPTED",
        )
        return {
            "status": "BLOCKED",
            "unit_id": unit_id,
            "attempt_number": attempt["attempt_number"],
            "run_id": run_id,
            "project_id": project_id,
            "adopted": False,
            "pause_reason": last_state.get("pause_reason"),
            "supplier_cost": "UNKNOWN",
        }
    except Exception as exc:
        try:
            finish_chapter_attempt(
                record_path,
                unit_id,
                attempt["attempt_number"],
                status="INTERRUPTED",
                model_name=record["generation"]["condition_model_names"]["C_ENGINE"],
                prompt_fingerprint=record["generation"]["condition_prompt_fingerprints"]["C_ENGINE"],
                attempts=1,
                confirmed_tokens=0,
                unknown_usage_calls=1,
                reserved_tokens=24000,
                elapsed_seconds=0,
                failure_code=str(exc)[:100],
            )
        except ValueError:
            pass
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--unit-id", required=True)
    parser.add_argument("--expected-cost-cny", required=True, type=float)
    parser.add_argument("--max-wait-seconds", type=int, default=1800)
    args = parser.parse_args()
    result = run_c_engine_chapter(
        args.workspace,
        args.unit_id,
        args.expected_cost_cny,
        max_wait_seconds=args.max_wait_seconds,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
