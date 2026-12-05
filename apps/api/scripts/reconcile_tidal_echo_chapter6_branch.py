"""Verify and reconcile the isolated Tidal Echo chapter-6 branch baseline."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

from sqlalchemy import func, select
from sqlalchemy.orm import Session


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
API_ROOT = REPOSITORY_ROOT / "apps/api"
sys.path.insert(0, str(API_ROOT))

from app.autonomy import AutonomousWorldLoopService
from app.chapter_world_branch import ChapterWorldBranchService
from app.director import DirectorContextBuilder
from app.models import (
    AutoDirectorRun,
    AutoDirectorRunStatus,
    AutoDirectorStep,
    AutoDirectorStepStatus,
    AutonomousRunStatus,
    AutonomousStepStatus,
    AutonomousWorldRun,
    AutonomousWorldStep,
    ChapterWorldBranch,
    ChapterWorldBranchStatus,
    Scene,
    ScenePerformance,
    SceneProposal,
    WorldResolution,
)
from app.execution_trace import stable_fingerprint
from app.versioning import WorldSnapshotBuilder


def _connect(path: Path, *, read_only: bool):
    from sqlalchemy import create_engine

    url = "sqlite:///" + path.resolve().as_posix()
    engine = create_engine(url, connect_args={"check_same_thread": False})
    if read_only:
        with engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA query_only=ON")
    return engine


def _baseline_payload(path: Path, chapter_number: int) -> tuple[dict, str]:
    engine = _connect(path, read_only=True)
    try:
        with engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA query_only=ON")
            with Session(bind=connection) as db:
                branch = db.scalar(select(ChapterWorldBranch).where(
                    ChapterWorldBranch.chapter_number == chapter_number,
                ))
                if not branch:
                    raise ValueError("BASELINE_BRANCH_NOT_FOUND")
                payload, fingerprint = WorldSnapshotBuilder().build(db, branch.project_id)
                return payload, fingerprint
    finally:
        engine.dispose()


def reconcile(workspace: Path, baseline_database: Path, *, apply: bool) -> dict:
    workspace = workspace.resolve()
    allowed_root = (
        Path(os.environ["LOCALAPPDATA"])
        / "AI Narrative World Engine"
        / "phase07-runs"
    ).resolve()
    if allowed_root not in workspace.parents:
        raise ValueError("TIDAL_ECHO_WORKSPACE_OUTSIDE_USER_DATA")

    summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
    if Path(summary["workspace"]).resolve() != workspace:
        raise ValueError("PHASE07_WORKSPACE_IDENTITY_MISMATCH")
    database = Path(summary["database"]).resolve()
    if database != (workspace / "tidal-echo.sqlite").resolve():
        raise ValueError("PHASE07_DATABASE_PATH_MISMATCH")
    if not baseline_database.is_file():
        raise ValueError("BASELINE_DATABASE_NOT_FOUND")

    baseline_payload, baseline_fingerprint = _baseline_payload(
        baseline_database,
        chapter_number=6,
    )
    engine = _connect(database, read_only=False)
    try:
        with engine.connect() as connection:
            with Session(bind=connection, expire_on_commit=False) as db:
                branch = db.scalar(select(ChapterWorldBranch).where(
                    ChapterWorldBranch.chapter_number == 6,
                    ChapterWorldBranch.status == ChapterWorldBranchStatus.OPEN,
                ))
                if not branch or branch.project_id != summary["project_id"]:
                    raise ValueError("CHAPTER_WORLD_BRANCH_NOT_FOUND")
                if not branch.scene_ids or len(branch.scene_ids) != len(branch.performance_ids):
                    raise ValueError("CHAPTER_WORLD_BRANCH_STAGED_PREFIX_INVALID")
                if branch.state_changes or branch.state_overrides:
                    raise ValueError("CHAPTER_WORLD_BRANCH_HAS_STAGED_FORMAL_CHANGES")
                cognition_scenes = (branch.staged_cognition or {}).get("scenes") or {}
                if set(cognition_scenes) != set(branch.scene_ids):
                    raise ValueError("CHAPTER_WORLD_BRANCH_COGNITION_PREFIX_INVALID")

                auto_run = db.get(AutoDirectorRun, branch.run_id)
                if not auto_run or auto_run.status != AutoDirectorRunStatus.FAILED:
                    raise ValueError("AUTO_DIRECTOR_RUN_NOT_FAILED")
                if auto_run.worker_claim_token:
                    raise ValueError("AUTO_DIRECTOR_RUN_HAS_WORKER_CLAIM")

                runtime_runs = db.scalars(select(AutonomousWorldRun).where(
                    AutonomousWorldRun.project_id == branch.project_id,
                )).all()
                runtime = next((item for item in runtime_runs if (
                    (item.config or {}).get("chapter_world_branch_id") == branch.id
                    and item.status in {AutonomousRunStatus.BLOCKED, AutonomousRunStatus.PAUSED}
                    and item.committed_scene_count > 0
                    and item.stop_reason in {"AUTONOMY_BASELINE_CHANGED", "AUTONOMY_SCENE_FAILED"}
                )), None)
                if not runtime or runtime.last_committed_sequence is not None:
                    raise ValueError("AUTONOMY_RUNTIME_CHECKPOINT_NOT_SUPPORTED")
                if runtime.stop_reason not in {"AUTONOMY_BASELINE_CHANGED", "AUTONOMY_SCENE_FAILED"}:
                    raise ValueError("AUTONOMY_RUNTIME_CHECKPOINT_NOT_SUPPORTED")

                pending_step = db.scalar(select(AutonomousWorldStep).where(
                    AutonomousWorldStep.run_id == runtime.id,
                    AutonomousWorldStep.status == AutonomousStepStatus.PAUSED,
                    AutonomousWorldStep.scene_id.is_(None),
                ).order_by(AutonomousWorldStep.ordinal.desc()))
                if not pending_step or pending_step.stop_reason != "COST_BUDGET_EXCEEDED":
                    raise ValueError("AUTONOMY_RUNTIME_PENDING_STEP_NOT_RECOVERABLE")
                if pending_step.scene_id or not pending_step.performance_id or not pending_step.proposal_id:
                    raise ValueError("AUTONOMY_RUNTIME_PENDING_STEP_NOT_RECOVERABLE")
                pending_performance = db.get(ScenePerformance, pending_step.performance_id)
                pending_proposal = db.get(SceneProposal, pending_step.proposal_id)
                if (
                    not pending_performance
                    or pending_performance.id in (branch.performance_ids or [])
                    or getattr(pending_performance.status, "value", pending_performance.status) != "AWAITING_WORLD"
                    or not pending_proposal
                    or db.scalar(select(func.count(WorldResolution.id)).where(
                        WorldResolution.performance_id == pending_performance.id,
                    ))
                ):
                    raise ValueError("AUTONOMY_RUNTIME_PENDING_CANDIDATE_NOT_SAFE_TO_RETIRE")

                failed_steps = db.scalars(select(AutoDirectorStep).where(
                    AutoDirectorStep.run_id == auto_run.id,
                    AutoDirectorStep.status == AutoDirectorStepStatus.FAILED,
                ).order_by(AutoDirectorStep.completed_at.desc())).all()
                checkpoint = failed_steps[0] if failed_steps else None
                if (
                    not checkpoint
                    or checkpoint.error_code != "AUTO_DIRECTOR_STAGE_FAILED"
                    or checkpoint.attempt > int((auto_run.settings or {}).get("max_retries", 2)) + 1
                ):
                    raise ValueError("AUTO_DIRECTOR_RETRY_CHECKPOINT_NOT_RECOVERABLE")

                baseline_history = DirectorContextBuilder().build(db, branch.project_id)[
                    "current_history_fingerprint"
                ]
                if baseline_history != branch.base_history_fingerprint:
                    raise ValueError("CHAPTER_WORLD_BRANCH_HISTORY_BASELINE_CHANGED")
                ChapterWorldBranchService().activate(db, branch)
                active_history = DirectorContextBuilder().build(db, branch.project_id)[
                    "current_history_fingerprint"
                ]
                ChapterWorldBranchService().clear(db)
                if active_history != runtime.current_history_fingerprint:
                    raise ValueError("AUTONOMY_RUNTIME_HISTORY_CHANGED")

                active_sequence = db.scalar(select(func.max(Scene.sequence)).where(
                    Scene.project_id == branch.project_id,
                    Scene.history_status == "ACTIVE",
                )) or 0
                if active_sequence != runtime.start_sequence:
                    raise ValueError("AUTONOMY_RUNTIME_SEQUENCE_CHANGED")

                resolutions = db.scalars(select(WorldResolution).where(
                    WorldResolution.performance_id.in_(branch.performance_ids),
                )).all()
                if any(
                    item.objective_facts
                    or item.state_effects
                    or item.canon_fact_ids_used
                    for item in resolutions
                ):
                    raise ValueError("CHAPTER_WORLD_BRANCH_HAS_WORLD_EFFECTS")

                _, current_raw_fingerprint = WorldSnapshotBuilder().build(
                    db,
                    branch.project_id,
                )
                if branch.base_world_fingerprint == baseline_fingerprint:
                    changed_baseline = True
                elif branch.base_world_fingerprint == current_raw_fingerprint:
                    changed_baseline = False
                    ChapterWorldBranchService.validate_editorial_snapshot_delta(
                        baseline_payload,
                        WorldSnapshotBuilder().build(db, branch.project_id)[0],
                        chapter_number=branch.chapter_number,
                    )
                else:
                    raise ValueError("CHAPTER_WORLD_BRANCH_BASELINE_MISMATCH")

                if changed_baseline:
                    if baseline_history != active_history:
                        raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_HISTORY_CHANGED")
                    ChapterWorldBranchService().rebase_after_verified_editorial_changes(
                        db,
                        branch,
                        baseline_payload,
                    )
                    if branch.base_world_fingerprint != current_raw_fingerprint:
                        raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_FINGERPRINT_MISMATCH")
                current_runtime_fingerprint = AutonomousWorldLoopService()._fingerprint(
                    db,
                    branch.project_id,
                )[1]
                result = {
                    "mode": "APPLIED" if apply else "DRY_RUN",
                    "project_id": branch.project_id,
                    "chapter_number": branch.chapter_number,
                    "branch_id": branch.id,
                    "baseline_fingerprint": baseline_fingerprint,
                    "current_fingerprint": current_raw_fingerprint,
                    "runtime_fingerprint": current_runtime_fingerprint,
                    "scene_count": len(branch.scene_ids),
                    "performance_count": len(branch.performance_ids),
                    "cognition_scene_count": len(cognition_scenes),
                    "unresolved_resolution_count": sum(
                        1 for item in resolutions
                        if getattr(item.status, "value", item.status) == "UNRESOLVED"
                    ),
                    "auto_director_run_id": auto_run.id,
                    "autonomy_run_id": runtime.id,
                    "auto_director_retry_attempt": checkpoint.attempt,
                    "auto_director_max_retries": int((auto_run.settings or {}).get("max_retries", 2)),
                    "history_unchanged": True,
                    "only_verified_prior_chapter_editorial_fields_changed": True,
                    "pending_candidate_has_no_world_resolution": True,
                    "pending_step_prior_world_fingerprint": pending_step.world_fingerprint_before,
                }

                if not apply:
                    db.rollback()
                    return result

                if runtime.current_world_fingerprint != current_runtime_fingerprint:
                    raise ValueError("AUTONOMY_RUNTIME_CURRENT_FINGERPRINT_MISMATCH")

                if pending_step.world_fingerprint_before != current_runtime_fingerprint:
                    task = (pending_proposal.entry_state or {}).get("planning_task") or {}
                    task_text = json.dumps({
                        "objective": task.get("objective"),
                        "conflict": task.get("conflict"),
                        "must_events": task.get("must_events", []),
                        "forbidden_events": task.get("forbidden_events", []),
                        "scene_beats": task.get("scene_beats", []),
                        "end_state": task.get("end_state", {}),
                    }, ensure_ascii=False, sort_keys=True, default=str)
                    pending_step.error_detail = {
                        **(pending_step.error_detail or {}),
                        "verified_editorial_baseline_reconciliation": {
                            "prior_world_fingerprint": pending_step.world_fingerprint_before,
                            "current_world_fingerprint": current_runtime_fingerprint,
                        },
                    }
                    pending_step.world_fingerprint_before = current_runtime_fingerprint
                    pending_step.step_input_fingerprint = stable_fingerprint({
                        "run_id": runtime.id,
                        "ordinal": pending_step.ordinal,
                        "world": current_runtime_fingerprint,
                        "sequence": pending_step.scene_sequence_before,
                        "gravity": pending_step.gravity_fingerprint,
                        "candidate": pending_step.candidate_key,
                        "config": runtime.config or {},
                        "task": task_text,
                    }, "autonomous-step-input-v1")

                runtime.current_world_fingerprint = current_runtime_fingerprint
                runtime.status = AutonomousRunStatus.PAUSED
                runtime.active = True
                runtime.stop_reason = pending_step.stop_reason
                runtime.last_error_code = pending_step.error_code
                runtime.last_error_detail = {
                    **(runtime.last_error_detail or {}),
                    "verified_editorial_baseline_reconciliation": {
                        "prior_branch_fingerprint": baseline_fingerprint,
                        "current_branch_fingerprint": current_raw_fingerprint,
                        "current_runtime_fingerprint": current_runtime_fingerprint,
                        "changed_scope": "prior_chapter_editorial_metadata",
                    },
                }
                AutonomousWorldLoopService()._refresh_run_fingerprint(db, runtime)
                db.commit()
                db.refresh(branch)
                db.refresh(runtime)
                result["branch_fingerprint"] = branch.base_world_fingerprint
                result["runtime_status"] = getattr(runtime.status, "value", runtime.status)
                result["runtime_stop_reason"] = runtime.stop_reason
                result["pending_step_world_fingerprint"] = pending_step.world_fingerprint_before
                return result
    finally:
        engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--baseline-database", required=True, type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    result = reconcile(args.workspace, args.baseline_database, apply=args.apply)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
