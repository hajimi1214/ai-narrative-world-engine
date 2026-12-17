from __future__ import annotations

import json
import os
import sqlite3
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import String, cast, exists, literal, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from ..api_types import AUTHOR_GUIDED_WORLD_RESOLUTION_CONTRACT_VERSION, AuthorCharacterPayload, AuthorControlReturnPayload, AuthorGuidancePayload, AuthorGuidedRunCreatePayload, AuthorGuidedRunRetryPayload, AuthorGuidedWorldInformationResolutionPayload, BookAutomationSettingsPayload, PlotDirectionPayload, VolumeActionPayload, VolumeContinuePayload, VolumeContractUpdatePayload
from ..author_guided_volume import AuthorGuidedVolumeError, AuthorGuidedVolumeService, _auto_next_volume_missing_fields, _contract_payload, _enum, _volume_payload, _window_payload
from ..execution_trace import stable_fingerprint
from ..character_mind import ContextBudgetController
from ..model_router import ModelRouter
from ..models import AuthorGuidance, AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep, AutoDirectorStepStatus, AutonomousRunStatus, AutonomousStepStatus, AutonomousWorldRun, AutonomousWorldStep, BookCompletionProposal, BookCompletionProposalStatus, BookContract, Chapter, ChapterPlanningWindow, ChapterWindowStatus, ChapterWorldBranch, ChapterWorldBranchStatus, ChapterWriterDraft, Character, ForeshadowingLedger, ForeshadowingStatus, PerformanceStatus, Project, ProjectModelConfig, ResolutionStatus, Scene, SceneExecutionBinding, ScenePerformance, ScenePerformanceTurn, SceneProposal, StoryPlanChapter, VolumeContract, VolumeContractStatus, VolumeContinuitySnapshot, WorldEntity, WorldResolution
from ..author_recovery import budget_usage, configured_token_budget, recovery_payload, revoke_claim, utc_now
from ..settings import get_settings
from ..tidal_echo_connection import DEFAULT_OUTPUT_TOKEN_CAP, preview_capability_reservation, read_additional_spend_summary
from ..world_resolution import AUTHOR_ACCEPTED_UNRESOLVED_MARKER, AUTHOR_ACCEPTED_UNRESOLVED_MODE, AUTHOR_ACCEPTED_UNRESOLVED_REASON, LLMWorldResolver, WorldResolutionContextBuilder
from .common import get_db, require_author_takeover_returned, require_project, require_project_automation_control_returned, validate_pov_character
from .auto_director import _retry_checkpoint, _retry_limit_reached

router = APIRouter(tags=["author-guided-volume"])
WORLD_RESOLUTION_COST_PREFLIGHT_VERSION = "world-resolver-cost-preflight-v1"


def _enum_value(value) -> str | None:
    return getattr(value, "value", value)


def _world_resolution_conflict(code: str) -> HTTPException:
    return HTTPException(status_code=409, detail={"code": code})


def _world_branch_history_is_scoped(db: Session, branch: ChapterWorldBranch, pending_performance_id: str) -> bool:
    """Accept only completed candidate history explicitly attached to this branch."""
    scene_ids = branch.scene_ids or []
    performance_ids = branch.performance_ids or []
    state_overrides = branch.state_overrides or {}
    extra_override_keys = set(state_overrides) - {"author_confirmed_world_contexts"}
    has_candidate_history = bool(
        extra_override_keys or branch.staged_cognition or branch.state_changes or scene_ids or performance_ids
    )
    if not has_candidate_history:
        return not (branch.writer_source_manifest or branch.source_fingerprint)
    if (
        branch.writer_source_manifest
        or branch.source_fingerprint
        or not isinstance(scene_ids, list)
        or not isinstance(performance_ids, list)
        or not scene_ids
        or any(not isinstance(item, str) or not item for item in [*scene_ids, *performance_ids])
        or len(scene_ids) != len(set(scene_ids))
        or len(performance_ids) != len(set(performance_ids))
        or pending_performance_id in performance_ids
        or not isinstance(state_overrides, dict)
        or not isinstance(branch.state_changes or [], list)
        or not isinstance(branch.staged_cognition or {}, dict)
    ):
        return False

    valid_override_collections = {"characters", "world_entities", "story_threads", "project"}
    if extra_override_keys - valid_override_collections:
        return False
    override_targets = set()
    for collection in extra_override_keys:
        records = state_overrides[collection]
        if not isinstance(records, dict):
            return False
        for target_id, record in records.items():
            if not isinstance(record, dict):
                return False
            override_targets.add((collection, target_id))

    target_collection = {
        "CHARACTER": "characters",
        "WORLD_ENTITY": "world_entities",
        "STORY_THREAD": "story_threads",
        "PROJECT": "project",
    }
    changed_targets = set()
    for change in branch.state_changes or []:
        collection = target_collection.get(str(change.get("target_type"))) if isinstance(change, dict) else None
        if (
            not collection
            or not change.get("target_id")
            or change.get("scene_id") not in scene_ids
        ):
            return False
        changed_targets.add((collection, change["target_id"]))
    if changed_targets != override_targets:
        return False

    staged_scenes = (branch.staged_cognition or {}).get("scenes", {})
    if not isinstance(staged_scenes, dict) or set(staged_scenes) - set(scene_ids):
        return False

    scenes = {row.id: row for row in db.scalars(select(Scene).where(Scene.id.in_(scene_ids))).all()}
    performances = {row.id: row for row in db.scalars(
        select(ScenePerformance).where(ScenePerformance.id.in_(performance_ids))
    ).all()}
    bindings = db.scalars(select(SceneExecutionBinding).where(
        SceneExecutionBinding.scene_id.in_(scene_ids),
    )).all()
    bindings_by_scene: dict[str, list[SceneExecutionBinding]] = {}
    for binding in bindings:
        bindings_by_scene.setdefault(binding.scene_id, []).append(binding)

    if len(scenes) != len(scene_ids) or len(performances) != len(performance_ids):
        return False
    for scene_id in scene_ids:
        scene = scenes[scene_id]
        scene_bindings = bindings_by_scene.get(scene_id, [])
        if (
            scene.project_id != branch.project_id
            or scene.world_branch_id != branch.id
            or scene.history_status != "STAGED"
            or len(scene_bindings) != 1
            or scene_bindings[0].project_id != branch.project_id
            or scene_bindings[0].active
        ):
            return False
        binding = scene_bindings[0]
        performance = performances.get(binding.performance_id)
        proposal = db.get(SceneProposal, performance.scene_proposal_id) if performance else None
        if (
            binding.performance_id not in performance_ids
            or not performance
            or performance.project_id != branch.project_id
            or performance.status != PerformanceStatus.COMPLETED
            or not proposal
            or proposal.project_id != branch.project_id
            or (scene.result or {}).get("performance_id") != performance.id
            or (scene.result or {}).get("proposal_id") != proposal.id
        ):
            return False
    return {binding.performance_id for rows in bindings_by_scene.values() for binding in rows} == set(performance_ids)


def _updated_at_is_current(db: Session, column, observed: datetime):
    """Compare SQLite's raw timestamp text without DateTime bind coercion loss."""
    if db.get_bind().dialect.name == "sqlite":
        return cast(column, String) == str(observed)
    return column == observed


def _json_is_current(db: Session, column, observed):
    """Compare JSON snapshots portably, casting PostgreSQL JSON to JSONB."""
    if db.get_bind().dialect.name == "postgresql":
        return cast(column, JSONB) == observed
    return column == observed


def _world_resolution_target(db: Session, run: AutoDirectorRun, *, lock_resolution: bool = True) -> dict:
    """Resolve the one live chapter-world turn this author decision may resume."""
    context = run.context or {}
    chapter_number = int(context.get("current_chapter_number") or 0)
    branch_id = context.get("chapter_world_branch_id")
    if (
        run.run_mode != "AUTHOR_GUIDED_VOLUME"
        or run.status not in {AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED}
        or _enum_value(run.current_stage) not in {AutoDirectorStage.FAILED.value, AutoDirectorStage.BLOCKED.value}
        or run.pause_reason != "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        or bool(run.worker_claim_token)
        or (run.worker_lease_until is not None and run.worker_lease_until > utc_now())
        or chapter_number < 1
        or not branch_id
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    checkpoint = _retry_checkpoint(db, run)
    if (
        not checkpoint
        or context.get("failed_step_id") != checkpoint.id
        or _enum_value(checkpoint.stage) != AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
        or checkpoint.status not in {AutoDirectorStepStatus.FAILED, AutoDirectorStepStatus.BLOCKED}
        or checkpoint.error_code != "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    branch = db.get(ChapterWorldBranch, branch_id)
    chapter = db.get(Chapter, branch.chapter_id) if branch and branch.chapter_id else None
    if (
        not branch
        or branch.project_id != run.project_id
        or branch.run_id != run.id
        or branch.chapter_number != chapter_number
        or not chapter
        or chapter.project_id != run.project_id
        or chapter.number != chapter_number
        or chapter.pending_world_branch_id != branch.id
        or chapter.world_branch_id != branch.id
        # The first chapter's world branch exists before the parent run has a current chapter ID.
        or (run.current_chapter_id is not None and run.current_chapter_id != chapter.id)
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    volume_id = context.get("volume_id")
    volume = db.get(VolumeContract, volume_id) if volume_id else None
    book_contract_id = context.get("book_contract_id")
    book_contract = db.get(BookContract, book_contract_id) if book_contract_id else None
    window_id = context.get("window_id")
    window = db.get(ChapterPlanningWindow, window_id) if window_id else None
    if (
        not book_contract
        or book_contract.project_id != run.project_id
        or book_contract.status != "ACTIVE"
        or not volume
        or volume.project_id != run.project_id
        or volume.book_contract_id != book_contract.id
        or volume.status not in {VolumeContractStatus.ACTIVE, VolumeContractStatus.EXTENDING}
        or not window
        or window.project_id != run.project_id
        or window.volume_id != volume.id
        or not window.start_chapter_number <= chapter_number <= window.end_chapter_number
        or window.status in {ChapterWindowStatus.PLANNING, ChapterWindowStatus.COMPLETED, ChapterWindowStatus.STALE}
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    has_draft = db.scalar(select(ChapterWriterDraft.id).where(
        ChapterWriterDraft.project_id == run.project_id,
        ChapterWriterDraft.chapter_id == chapter.id,
    ).limit(1))
    if (
        chapter.status != "DRAFT"
        or (chapter.content or "").strip()
        or chapter.word_count != 0
        or chapter.current_writer_draft_id
        or chapter.source_scene_ids
        or has_draft
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    if branch.status != ChapterWorldBranchStatus.OPEN:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    from ..chapter_world_branch import ChapterWorldBranchService
    branch_ops = ChapterWorldBranchService()
    computed_branch_fingerprint = branch_ops.fingerprint(branch)
    initial_empty_branch_fingerprint = (
        branch.current_fingerprint == branch.base_world_fingerprint
        and not (branch.state_overrides or {})
        and not (branch.staged_cognition or {})
        and not (branch.state_changes or [])
        and not (branch.scene_ids or [])
        and not (branch.performance_ids or [])
        and not (branch.writer_source_manifest or {})
        and branch.source_fingerprint is None
    )
    # Legacy empty branches stored the base-world fingerprint before candidate state existed.
    if branch.current_fingerprint != computed_branch_fingerprint and not initial_empty_branch_fingerprint:
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")

    children = db.scalars(select(AutonomousWorldRun).where(
        AutonomousWorldRun.project_id == run.project_id,
        AutonomousWorldRun.status == AutonomousRunStatus.PAUSED,
        AutonomousWorldRun.stop_reason == "WORLD_INFORMATION_MISSING",
    )).all()
    matching_children = [item for item in children if (
        (item.config or {}).get("auto_director_run_id") == run.id
        and int((item.config or {}).get("chapter_number") or 0) == chapter_number
        and (item.config or {}).get("chapter_world_branch_id") == branch.id
        and (item.config or {}).get("plan_id") == context.get("plan_id")
    )]
    if len(matching_children) > 1:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_UNIQUE")
    if not matching_children:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    autonomous = matching_children[0]
    plan_chapter_id = (autonomous.config or {}).get("plan_chapter_id") or context.get("plan_chapter_id")
    plan_chapter = db.get(StoryPlanChapter, plan_chapter_id) if plan_chapter_id else None
    if (
        not context.get("plan_id")
        or not plan_chapter
        or plan_chapter.project_id != run.project_id
        or plan_chapter.plan_id != context.get("plan_id")
        or plan_chapter.number != chapter_number
        or (context.get("plan_chapter_id") is not None and context.get("plan_chapter_id") != plan_chapter.id)
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    unresolved_steps = db.scalars(select(AutonomousWorldStep).where(
        AutonomousWorldStep.run_id == autonomous.id,
        AutonomousWorldStep.scene_id.is_(None),
        AutonomousWorldStep.status.in_([
            AutonomousStepStatus.PENDING,
            AutonomousStepStatus.RUNNING,
            AutonomousStepStatus.PAUSED,
            AutonomousStepStatus.BLOCKED,
            AutonomousStepStatus.FAILED,
        ]),
    )).all()
    if len(unresolved_steps) > 1:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_UNIQUE")
    if not unresolved_steps:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    autonomous_step = unresolved_steps[0]
    if (
        autonomous_step.status != AutonomousStepStatus.PAUSED
        or autonomous_step.stop_reason != "WORLD_INFORMATION_MISSING"
        or autonomous_step.performance_id is None
        or autonomous_step.proposal_id is None
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    performance = db.get(ScenePerformance, autonomous_step.performance_id)
    if (
        not performance
        or performance.project_id != run.project_id
        or performance.scene_proposal_id != autonomous_step.proposal_id
        or performance.status != PerformanceStatus.AWAITING_WORLD
        or performance.stop_reason != "WORLD_INFORMATION_MISSING"
        or performance.turn_count < 1
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    turns = db.scalars(select(ScenePerformanceTurn).where(
        ScenePerformanceTurn.project_id == run.project_id,
        ScenePerformanceTurn.performance_id == performance.id,
        ScenePerformanceTurn.sequence == performance.turn_count,
        ScenePerformanceTurn.requires_world_resolution.is_(True),
    )).all()
    if len(turns) > 1:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_UNIQUE")
    if not turns:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    turn = turns[0]
    if (turn.validation_result or {}).get(AUTHOR_ACCEPTED_UNRESOLVED_MARKER, {}).get("authorized") is True:
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    resolution_query = select(WorldResolution).where(
        WorldResolution.project_id == run.project_id,
        WorldResolution.performance_id == performance.id,
        WorldResolution.performance_turn_id == turn.id,
    )
    if lock_resolution:
        resolution_query = resolution_query.with_for_update()
    resolution = db.scalar(resolution_query)
    if resolution and (
        _enum_value(resolution.status) != ResolutionStatus.UNRESOLVED.value
        or _enum_value(resolution.outcome) != "UNRESOLVED"
        or not (resolution.missing_information or [])
        or resolution.objective_facts
        or resolution.state_effects
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    from ..chapter_world_branch import ChapterWorldBranchService
    confirmation_key = ChapterWorldBranchService.world_resolution_confirmation_key(
        performance.id,
        turn.id,
    )
    state_overrides = branch.state_overrides or {}
    if not isinstance(state_overrides, dict):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    confirmations = state_overrides.get("author_confirmed_world_contexts")
    if confirmations is None:
        confirmations = {}
    if not isinstance(confirmations, dict):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
    if confirmation_key in confirmations:
        # Never replace an exact-turn record. Validate its stored identity and
        # fingerprint before returning the stable duplicate response.
        confirmation = confirmations[confirmation_key]
        branch_ops = ChapterWorldBranchService()
        if (
            not isinstance(confirmation, dict)
            or confirmation.get("performance_id") != performance.id
            or confirmation.get("performance_turn_id") != turn.id
            or not branch_ops.has_confirmed_world_resolution_context(branch, performance.id, turn.id)
        ):
            raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
        raise _world_resolution_conflict("WORLD_RESOLUTION_ALREADY_CONFIRMED")
    if not _world_branch_history_is_scoped(db, branch, performance.id):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    fingerprint_input = {
        "parent_run_id": run.id,
        "parent_run_status": _enum_value(run.status),
        "parent_pause_reason": run.pause_reason,
        "chapter_number": chapter_number,
        "chapter": {
            "id": chapter.id,
            "status": chapter.status,
            "content_blank": not bool((chapter.content or "").strip()),
            "word_count": chapter.word_count,
            "current_writer_draft_id": chapter.current_writer_draft_id,
            "pending_world_branch_id": chapter.pending_world_branch_id,
        },
        "book_contract": {
            "id": book_contract.id,
            "status": book_contract.status,
            "version": book_contract.version,
            "fingerprint": book_contract.fingerprint,
        },
        "volume": {
            "id": volume.id,
            "status": _enum_value(volume.status),
            "version": volume.version,
            "fingerprint": volume.fingerprint,
        },
        "window": {
            "id": window.id,
            "status": _enum_value(window.status),
            "start_chapter_number": window.start_chapter_number,
            "end_chapter_number": window.end_chapter_number,
            "plan_fingerprint": window.plan_fingerprint,
            "actual_generated_count": window.actual_generated_count,
        },
        "plan_chapter": {
            "id": plan_chapter.id,
            "plan_id": plan_chapter.plan_id,
            "number": plan_chapter.number,
            "volume_number": plan_chapter.volume_number,
            "arc_number": plan_chapter.arc_number,
            "title": plan_chapter.title,
            "summary": plan_chapter.summary,
            "pov_mode": plan_chapter.pov_mode,
            "pov_character_ref": plan_chapter.pov_character_ref,
            "cast_refs": plan_chapter.cast_refs or [],
            "location": plan_chapter.location,
            "time_anchor": plan_chapter.time_anchor,
            "start_state": plan_chapter.start_state or {},
            "end_state": plan_chapter.end_state or {},
            "objective": plan_chapter.objective,
            "conflict": plan_chapter.conflict,
            "must_events": plan_chapter.must_events or [],
            "forbidden_events": plan_chapter.forbidden_events or [],
            "allowed_reveals": plan_chapter.allowed_reveals or [],
            "forbidden_reveals": plan_chapter.forbidden_reveals or [],
            "foreshadow_create": plan_chapter.foreshadow_create or [],
            "foreshadow_payoff": plan_chapter.foreshadow_payoff or [],
            "character_changes": plan_chapter.character_changes or [],
            "consequences": plan_chapter.consequences or [],
            "scene_beats": plan_chapter.scene_beats or [],
            "target_words": plan_chapter.target_words,
            "pace": plan_chapter.pace,
            "status": plan_chapter.status,
            "locked": plan_chapter.locked,
            "updated_at": plan_chapter.updated_at.isoformat() if plan_chapter.updated_at else None,
        },
        "checkpoint": {
            "id": checkpoint.id,
            "stage": _enum_value(checkpoint.stage),
            "status": _enum_value(checkpoint.status),
            "attempt": checkpoint.attempt,
            "error_code": checkpoint.error_code,
        },
        "parent_run_context": run.context or {},
        "parent_run_settings": run.settings or {},
        "parent_run_current_stage": _enum_value(run.current_stage),
        "parent_run_current_chapter_id": run.current_chapter_id,
        "branch": {
            "id": branch.id,
            "status": _enum_value(branch.status),
            "current_fingerprint": branch.current_fingerprint,
            "computed_fingerprint": computed_branch_fingerprint,
        },
        "autonomous_run": {
            "id": autonomous.id,
            "status": _enum_value(autonomous.status),
            "stop_reason": autonomous.stop_reason,
            "lock_version": autonomous.lock_version,
            "active": autonomous.active,
            "config": autonomous.config or {},
            "scene_budget": autonomous.scene_budget,
            "committed_scene_count": autonomous.committed_scene_count,
        },
        "autonomous_step": {
            "id": autonomous_step.id,
            "status": _enum_value(autonomous_step.status),
            "stage": autonomous_step.stage,
            "stop_reason": autonomous_step.stop_reason,
            "performance_id": autonomous_step.performance_id,
            "proposal_id": autonomous_step.proposal_id,
            "step_input_fingerprint": autonomous_step.step_input_fingerprint,
            "turn_count": autonomous_step.turn_count,
        },
        "performance": {
            "id": performance.id,
            "status": _enum_value(performance.status),
            "stop_reason": performance.stop_reason,
            "turn_count": performance.turn_count,
            "proposal_context_fingerprint": performance.proposal_context_fingerprint,
            "participant_order": performance.participant_order or [],
        },
        "turn": {
            "id": turn.id,
            "sequence": turn.sequence,
            "requires_world_resolution": turn.requires_world_resolution,
            "validation_result": turn.validation_result or {},
        },
        "resolution": None if resolution is None else {
            "id": resolution.id,
            "status": _enum_value(resolution.status),
            "outcome": _enum_value(resolution.outcome),
            "world_context_fingerprint": resolution.world_context_fingerprint,
            "missing_information": resolution.missing_information or [],
            "objective_facts": resolution.objective_facts or [],
            "state_effects": resolution.state_effects or [],
        },
    }
    return {
        "chapter_number": chapter_number,
        "branch": branch,
        "chapter": chapter,
        "volume": volume,
        "book_contract": book_contract,
        "window": window,
        "plan_chapter": plan_chapter,
        "checkpoint": checkpoint,
        "autonomous": autonomous,
        "autonomous_step": autonomous_step,
        "performance": performance,
        "turn": turn,
        "resolution": resolution,
        "branch_fingerprint": branch.current_fingerprint,
        "resolution_fingerprint": stable_fingerprint(
            fingerprint_input,
            "author-world-resolution-snapshot-v1",
        ),
    }


def _world_resolution_checkpoint_payload(db: Session, run: AutoDirectorRun) -> dict | None:
    if run.pause_reason != "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED":
        return None
    try:
        target = _world_resolution_target(db, run)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        return {"available": False, "code": detail.get("code", "WORLD_RESOLUTION_NOT_ELIGIBLE")}
    return {
        "available": True,
        "contract_version": AUTHOR_GUIDED_WORLD_RESOLUTION_CONTRACT_VERSION,
        "decision": "PRESERVE_UNRESOLVED_NOOP",
        "chapter_number": target["chapter_number"],
        "branch_id": target["branch"].id,
        "autonomous_run_id": target["autonomous"].id,
        "performance_id": target["performance"].id,
        "performance_turn_id": target["turn"].id,
        "turn_sequence": target["turn"].sequence,
        "expected_checkpoint_id": target["checkpoint"].id,
        "expected_branch_fingerprint": target["branch_fingerprint"],
        "expected_resolution_fingerprint": target["resolution_fingerprint"],
    }


def _world_resolution_preflight_ledger(project_id: str, **request: object) -> dict:
    unavailable = {"eligible": False, "reason_code": "SPEND_CONTROL_UNAVAILABLE", "in_flight_call": False}
    workspace_value = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    if not workspace_value:
        return unavailable
    workspace = Path(workspace_value).resolve()
    try:
        summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
        if not isinstance(summary, dict) or summary.get("project_id") != project_id:
            return unavailable
        preview = preview_capability_reservation(workspace, project_id=project_id, **request)
        return {
            "eligible": bool(preview.get("eligible")),
            "reason_code": preview.get("reason_code") or "SPEND_CONTROL_UNAVAILABLE",
            "in_flight_call": bool(preview.get("in_flight_call")),
        }
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return unavailable


def _require_retry_spend_clearance(project_id: str) -> None:
    workspace_value = os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    try:
        workspace = Path(workspace_value).resolve() if workspace_value else None
        summary = read_additional_spend_summary(workspace, project_id)
    except Exception:
        summary = None

    in_flight_count = summary.get("in_flight_call_count") if isinstance(summary, dict) else None
    if (
        not isinstance(summary, dict)
        or summary.get("available") is not True
        or summary.get("control_status") != "ACTIVE"
        or summary.get("unknown_usage_reservation_held") is not False
        or type(in_flight_count) is not int
        or in_flight_count != 0
    ):
        raise HTTPException(status_code=409, detail={
            "code": "RETRY_SPEND_RECONCILIATION_REQUIRED",
            "reason_code": summary.get("reason_code") if isinstance(summary, dict) else "SPEND_CONTROL_UNAVAILABLE",
        })


def _world_resolution_cost_preflight_payload(
    reason_code: str,
    *,
    has_claim: bool,
    lease_active: bool,
    in_flight_call: bool = False,
    parameters: dict | None = None,
    eligible: bool = False,
) -> dict:
    base_url = (parameters or {}).get("base_url")
    try:
        parsed_base_url = urlsplit(base_url) if isinstance(base_url, str) else None
        hostname = parsed_base_url.hostname if parsed_base_url else None
        port = parsed_base_url.port if parsed_base_url else None
    except ValueError:
        hostname = None
        port = None
        parsed_base_url = None
    safe_base_url = None
    if parsed_base_url and parsed_base_url.scheme and hostname:
        authority = f"[{hostname}]" if ":" in hostname else hostname
        if port is not None:
            authority += f":{port}"
        safe_base_url = f"{parsed_base_url.scheme}://{authority}"
    return {
        "version": WORLD_RESOLUTION_COST_PREFLIGHT_VERSION,
        "applies_to": "当前暂停运行的第一个待恢复 WORLD resolver 请求；仅为请求前的点时预检。",
        "eligible": eligible,
        "reason_code": reason_code,
        "estimated_input_tokens": (parameters or {}).get("estimated_input_tokens"),
        "provider": (parameters or {}).get("provider"),
        "base_url": safe_base_url,
        "model": (parameters or {}).get("model"),
        "provider_retry_limit": (parameters or {}).get("provider_retry_limit"),
        "max_output_tokens": (parameters or {}).get("max_output_tokens"),
        "has_claim": has_claim,
        "lease_active": lease_active,
        "in_flight_call": in_flight_call,
    }


def _run_payload(db: Session, run: AutoDirectorRun) -> dict:
    steps = db.scalars(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id)).all()
    def metrics(rows):
        unknown_calls = sum(int((item.token_usage or {}).get("unknown_usage_calls") or 0) for item in rows)
        return {"calls": sum(item.calls or 0 for item in rows), "prompt_tokens": sum(item.prompt_tokens or 0 for item in rows), "completion_tokens": sum(item.completion_tokens or 0 for item in rows), "total_tokens": sum(item.total_tokens or 0 for item in rows), "unknown_usage_calls": unknown_calls, "usage_status": "UNKNOWN" if unknown_calls else "CONFIRMED" if any(item.calls for item in rows) else "NOT_SENT", "latency_ms": sum(item.latency_ms or 0 for item in rows), "estimated_cost": None, "cost_status": "UNKNOWN"}
    context = run.context or {}
    current_chapter = context.get("last_adopted_chapter_number") or context.get("current_chapter_number")
    chapter_rows = [item for item in steps if current_chapter is not None and (item.output_payload or {}).get("chapter_number") == current_chapter]
    window_id = context.get("window_id")
    volume_id = context.get("volume_id")
    window_rows = [item for item in steps if (item.output_payload or {}).get("window_id") == window_id]
    volume_rows = [item for item in steps if (item.output_payload or {}).get("volume_id") == volume_id]
    usage_summary = {"chapter": metrics(chapter_rows), "window": metrics(window_rows), "volume": metrics(volume_rows), "book": {**metrics(steps), "reserved_tokens": int((run.context or {}).get("recovery_reserved_tokens") or 0)}}
    contract = db.get(BookContract, context.get("book_contract_id")) if context.get("book_contract_id") else None
    policy = contract.length_policy if contract else {}
    auto_cross = (policy or {}).get("auto_cross_volume")
    if auto_cross is None:
        auto_cross = (policy or {}).get("continuous_volume_progression", False)
    return {"id": run.id, "project_id": run.project_id, "status": _enum(run.status), "run_mode": run.run_mode, "current_stage": _enum(run.current_stage), "pause_reason": run.pause_reason, "next_action": run.next_action, "idempotency_key": run.idempotency_key, "context": run.context or {}, "settings": run.settings or {}, "book_policy": {"auto_cross_volume": bool(auto_cross)}, "token_usage": run.token_usage or {}, "usage_summary": usage_summary, "recovery": recovery_payload(run), "world_resolution_checkpoint": _world_resolution_checkpoint_payload(db, run)}


def _cas_touch(db: Session, model, conditions: list, values: dict | None = None) -> bool:
    """Acquire a write lock and compare the persisted state before authorization."""
    updates = dict(values or {})
    if hasattr(model, "updated_at"):
        updates[model.updated_at] = model.updated_at
    elif not updates:
        # Immutable turn and resolution records do not carry updated_at.
        updates[model.id] = model.id
    result = db.execute(
        update(model)
        .where(*conditions)
        .values(updates)
        .execution_options(synchronize_session=False)
    )
    return result.rowcount == 1


def _queue_world_information_retry(
    db: Session,
    run: AutoDirectorRun,
    target: dict,
    payload: AuthorGuidedWorldInformationResolutionPayload,
) -> dict:
    """Commit the exact author choice and queue the ordinary bounded retry."""
    from ..chapter_world_branch import ChapterWorldBranchService

    checkpoint = target["checkpoint"]
    branch = target["branch"]
    autonomous = target["autonomous"]
    autonomous_step = target["autonomous_step"]
    performance = target["performance"]
    turn = target["turn"]
    resolution = target["resolution"]

    if _retry_limit_reached(run, checkpoint):
        raise _world_resolution_conflict("MAX_RETRIES_REACHED")

    # Each conditional write locks its row on PostgreSQL and serializes SQLite
    # writers. A later mismatch rolls the whole transaction back.
    if not _cas_touch(db, AutoDirectorRun, [
        AutoDirectorRun.id == run.id,
        AutoDirectorRun.project_id == run.project_id,
        AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME",
        AutoDirectorRun.status.in_([AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED, AutoDirectorRunStatus.PAUSED]),
        AutoDirectorRun.pause_reason == "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        AutoDirectorRun.current_stage == run.current_stage,
        AutoDirectorRun.current_chapter_id == run.current_chapter_id,
        _json_is_current(db, AutoDirectorRun.context, run.context or {}),
        _json_is_current(db, AutoDirectorRun.settings, run.settings or {}),
        _updated_at_is_current(db, AutoDirectorRun.updated_at, run.updated_at),
        AutoDirectorRun.worker_claim_token == run.worker_claim_token,
        AutoDirectorRun.worker_lease_until == run.worker_lease_until,
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, BookContract, [
        BookContract.id == target["volume"].book_contract_id,
        BookContract.project_id == run.project_id,
        BookContract.status == "ACTIVE",
        BookContract.version == target["book_contract"].version,
        BookContract.fingerprint == target["book_contract"].fingerprint,
        _updated_at_is_current(db, BookContract.updated_at, target["book_contract"].updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, VolumeContract, [
        VolumeContract.id == target["volume"].id,
        VolumeContract.project_id == run.project_id,
        VolumeContract.status == target["volume"].status,
        VolumeContract.version == target["volume"].version,
        VolumeContract.fingerprint == target["volume"].fingerprint,
        _updated_at_is_current(db, VolumeContract.updated_at, target["volume"].updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, ChapterPlanningWindow, [
        ChapterPlanningWindow.id == target["window"].id,
        ChapterPlanningWindow.project_id == run.project_id,
        ChapterPlanningWindow.status == target["window"].status,
        ChapterPlanningWindow.volume_id == target["window"].volume_id,
        ChapterPlanningWindow.start_chapter_number == target["window"].start_chapter_number,
        ChapterPlanningWindow.end_chapter_number == target["window"].end_chapter_number,
        ChapterPlanningWindow.plan_fingerprint == target["window"].plan_fingerprint,
        ChapterPlanningWindow.actual_generated_count == target["window"].actual_generated_count,
        _updated_at_is_current(db, ChapterPlanningWindow.updated_at, target["window"].updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, StoryPlanChapter, [
        StoryPlanChapter.id == target["plan_chapter"].id,
        StoryPlanChapter.project_id == run.project_id,
        StoryPlanChapter.plan_id == (autonomous.config or {}).get("plan_id"),
        StoryPlanChapter.number == target["chapter_number"],
        StoryPlanChapter.volume_number == target["plan_chapter"].volume_number,
        StoryPlanChapter.arc_number == target["plan_chapter"].arc_number,
        StoryPlanChapter.title == target["plan_chapter"].title,
        StoryPlanChapter.summary == target["plan_chapter"].summary,
        StoryPlanChapter.pov_mode == target["plan_chapter"].pov_mode,
        StoryPlanChapter.pov_character_ref == target["plan_chapter"].pov_character_ref,
        _json_is_current(db, StoryPlanChapter.cast_refs, target["plan_chapter"].cast_refs or []),
        StoryPlanChapter.location == target["plan_chapter"].location,
        StoryPlanChapter.time_anchor == target["plan_chapter"].time_anchor,
        _json_is_current(db, StoryPlanChapter.start_state, target["plan_chapter"].start_state or {}),
        _json_is_current(db, StoryPlanChapter.end_state, target["plan_chapter"].end_state or {}),
        StoryPlanChapter.objective == target["plan_chapter"].objective,
        StoryPlanChapter.conflict == target["plan_chapter"].conflict,
        _json_is_current(db, StoryPlanChapter.must_events, target["plan_chapter"].must_events or []),
        _json_is_current(db, StoryPlanChapter.forbidden_events, target["plan_chapter"].forbidden_events or []),
        _json_is_current(db, StoryPlanChapter.allowed_reveals, target["plan_chapter"].allowed_reveals or []),
        _json_is_current(db, StoryPlanChapter.forbidden_reveals, target["plan_chapter"].forbidden_reveals or []),
        _json_is_current(db, StoryPlanChapter.foreshadow_create, target["plan_chapter"].foreshadow_create or []),
        _json_is_current(db, StoryPlanChapter.foreshadow_payoff, target["plan_chapter"].foreshadow_payoff or []),
        _json_is_current(db, StoryPlanChapter.character_changes, target["plan_chapter"].character_changes or []),
        _json_is_current(db, StoryPlanChapter.consequences, target["plan_chapter"].consequences or []),
        _json_is_current(db, StoryPlanChapter.scene_beats, target["plan_chapter"].scene_beats or []),
        StoryPlanChapter.target_words == target["plan_chapter"].target_words,
        StoryPlanChapter.pace == target["plan_chapter"].pace,
        StoryPlanChapter.status == target["plan_chapter"].status,
        StoryPlanChapter.locked == target["plan_chapter"].locked,
        _updated_at_is_current(db, StoryPlanChapter.updated_at, target["plan_chapter"].updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, Chapter, [
        Chapter.id == target["chapter"].id,
        Chapter.project_id == run.project_id,
        Chapter.number == target["chapter_number"],
        Chapter.pending_world_branch_id == target["branch"].id,
        Chapter.world_branch_id == target["branch"].id,
        Chapter.status == target["chapter"].status,
        Chapter.content == target["chapter"].content,
        Chapter.word_count == target["chapter"].word_count,
        Chapter.current_writer_draft_id == target["chapter"].current_writer_draft_id,
        _json_is_current(db, Chapter.source_scene_ids, target["chapter"].source_scene_ids or []),
        ~exists().where(
            ChapterWriterDraft.project_id == run.project_id,
            ChapterWriterDraft.chapter_id == target["chapter"].id,
        ),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, AutoDirectorStep, [
        AutoDirectorStep.id == checkpoint.id,
        AutoDirectorStep.run_id == run.id,
        AutoDirectorStep.stage == checkpoint.stage,
        AutoDirectorStep.status == checkpoint.status,
        AutoDirectorStep.attempt == checkpoint.attempt,
        AutoDirectorStep.error_code == "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        _updated_at_is_current(db, AutoDirectorStep.updated_at, checkpoint.updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, ChapterWorldBranch, [
        ChapterWorldBranch.id == branch.id,
        ChapterWorldBranch.project_id == run.project_id,
        ChapterWorldBranch.run_id == run.id,
        ChapterWorldBranch.status == ChapterWorldBranchStatus.OPEN,
        ChapterWorldBranch.current_fingerprint == payload.expected_branch_fingerprint,
        _json_is_current(db, ChapterWorldBranch.state_overrides, branch.state_overrides or {}),
        _json_is_current(db, ChapterWorldBranch.staged_cognition, branch.staged_cognition or {}),
        _json_is_current(db, ChapterWorldBranch.state_changes, branch.state_changes or []),
        _json_is_current(db, ChapterWorldBranch.scene_ids, branch.scene_ids or []),
        _json_is_current(db, ChapterWorldBranch.performance_ids, branch.performance_ids or []),
        _json_is_current(db, ChapterWorldBranch.writer_source_manifest, branch.writer_source_manifest or {}),
        ChapterWorldBranch.source_fingerprint == branch.source_fingerprint,
        _updated_at_is_current(db, ChapterWorldBranch.updated_at, branch.updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, AutonomousWorldRun, [
        AutonomousWorldRun.id == autonomous.id,
        AutonomousWorldRun.project_id == run.project_id,
        AutonomousWorldRun.status == AutonomousRunStatus.PAUSED,
        AutonomousWorldRun.stop_reason == "WORLD_INFORMATION_MISSING",
        AutonomousWorldRun.lock_version == autonomous.lock_version,
        _json_is_current(db, AutonomousWorldRun.config, autonomous.config or {}),
    ], {AutonomousWorldRun.lock_version: AutonomousWorldRun.lock_version + 1}):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, AutonomousWorldStep, [
        AutonomousWorldStep.id == autonomous_step.id,
        AutonomousWorldStep.run_id == autonomous.id,
        AutonomousWorldStep.status == AutonomousStepStatus.PAUSED,
        AutonomousWorldStep.stop_reason == "WORLD_INFORMATION_MISSING",
        AutonomousWorldStep.performance_id == performance.id,
        AutonomousWorldStep.proposal_id == autonomous_step.proposal_id,
        AutonomousWorldStep.step_input_fingerprint == autonomous_step.step_input_fingerprint,
        AutonomousWorldStep.scene_id.is_(None),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if not _cas_touch(db, ScenePerformance, [
        ScenePerformance.id == performance.id,
        ScenePerformance.project_id == run.project_id,
        ScenePerformance.status == PerformanceStatus.AWAITING_WORLD,
        ScenePerformance.stop_reason == "WORLD_INFORMATION_MISSING",
        ScenePerformance.turn_count == performance.turn_count,
        _updated_at_is_current(db, ScenePerformance.updated_at, performance.updated_at),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    locked_turn = db.scalar(select(ScenePerformanceTurn).where(
        ScenePerformanceTurn.id == turn.id,
        ScenePerformanceTurn.project_id == run.project_id,
        ScenePerformanceTurn.performance_id == performance.id,
    ).with_for_update().execution_options(populate_existing=True))
    if not locked_turn:
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    turn_conditions = [
        ScenePerformanceTurn.id == turn.id,
        ScenePerformanceTurn.project_id == run.project_id,
        ScenePerformanceTurn.performance_id == performance.id,
        ScenePerformanceTurn.sequence == performance.turn_count,
        ScenePerformanceTurn.requires_world_resolution.is_(True),
        _json_is_current(db, ScenePerformanceTurn.validation_result, turn.validation_result or {}),
    ]
    if resolution is None:
        # The turn row lock blocks a concurrent FK-backed resolution insert on
        # PostgreSQL; SQLite's parent CAS already holds its write transaction.
        # Keep the NOT EXISTS in the CAS itself to reject any row visible at
        # statement time as well.
        turn_conditions.append(~exists().where(
            WorldResolution.project_id == run.project_id,
            WorldResolution.performance_id == performance.id,
            WorldResolution.performance_turn_id == turn.id,
        ))
    if not _cas_touch(db, ScenePerformanceTurn, turn_conditions):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
    if resolution and not _cas_touch(db, WorldResolution, [
        WorldResolution.id == resolution.id,
        WorldResolution.project_id == run.project_id,
        WorldResolution.performance_id == performance.id,
        WorldResolution.performance_turn_id == turn.id,
        WorldResolution.status == ResolutionStatus.UNRESOLVED,
        WorldResolution.outcome == resolution.outcome,
        WorldResolution.world_context_fingerprint == resolution.world_context_fingerprint,
        _json_is_current(db, WorldResolution.missing_information, resolution.missing_information or []),
        _json_is_current(db, WorldResolution.objective_facts, resolution.objective_facts or []),
        _json_is_current(db, WorldResolution.state_effects, resolution.state_effects or []),
    ]):
        raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")

    branch_ops = ChapterWorldBranchService()
    branch_ops.confirm_world_resolution_context(branch, performance.id, turn.id)
    confirmation = (branch.state_overrides or {}).get(
        "author_confirmed_world_contexts", {}
    ).get(branch_ops.world_resolution_confirmation_key(performance.id, turn.id)) or {}
    if (
        confirmation.get("performance_id") != performance.id
        or confirmation.get("performance_turn_id") != turn.id
        or not confirmation.get("context_fingerprint")
        or not branch_ops.has_confirmed_world_resolution_context(branch, performance.id, turn.id)
    ):
        raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")

    guidance_text = payload.chapter_guidance.strip()
    if not guidance_text:
        raise HTTPException(status_code=422, detail={"code": "CHAPTER_GUIDANCE_REQUIRED"})
    guidance = AuthorGuidance(
        project_id=run.project_id,
        volume_id=target["volume"].id,
        window_id=target["window"].id,
        author_note=guidance_text,
        author_locked_constraints=[],
        author_override_reason=None,
        affected_scope="CHAPTER",
        requires_replan=False,
        analysis={
            "source": "AUTHOR_CONFIRMED_UNRESOLVED_WORLD_CONTEXT",
            "decision": payload.decision,
            "chapter_number": target["chapter_number"],
            "chapter_id": target["chapter"].id,
            "branch_id": branch.id,
            "branch_fingerprint": payload.expected_branch_fingerprint,
            "autonomous_run_id": autonomous.id,
            "autonomous_step_id": autonomous_step.id,
            "performance_id": performance.id,
            "performance_turn_id": turn.id,
            "resolution_id": resolution.id if resolution else None,
            "resolution_fingerprint": payload.expected_resolution_fingerprint,
            "checkpoint_id": checkpoint.id,
        },
        status="APPLIED",
    )
    db.add(guidance)

    context = dict(run.context or {})
    chapter_number = target["chapter_number"]
    context["chapter_continuation_guidance"] = guidance_text
    context["chapter_continuation_guidance_chapter"] = chapter_number
    context["author_unresolved_world_resolution_policy"] = {
        "decision": payload.decision,
        "chapter_number": chapter_number,
        "plan_id": (autonomous.config or {}).get("plan_id"),
        "branch_id": branch.id,
        "autonomous_run_id": autonomous.id,
        "performance_id": performance.id,
        "performance_turn_id": turn.id,
        "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
        "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
        "authorized_at": datetime.utcnow().isoformat(),
    }
    revoke_claim(run)
    run.context = {**context, "execute_window": True, "stop_requested": False}
    run.status = AutoDirectorRunStatus.RUNNING
    run.current_stage = checkpoint.stage
    run.pause_reason = None
    run.next_action = "作者已确认保留该回合未决；将按普通重试上限从已保存检查点继续。"
    db.commit()
    db.refresh(run)
    return {
        **_run_payload(db, run),
        "author_guidance_id": guidance.id,
        "world_resolution_decision": payload.decision,
        "world_resolution_performance_id": performance.id,
        "world_resolution_performance_turn_id": turn.id,
    }


def _source_volume_snapshot_payload(db: Session, volume: VolumeContract) -> dict | None:
    snapshot_id = (volume.opening_state or {}).get("source_volume_snapshot_id")
    if not snapshot_id:
        return None
    snapshot = db.get(VolumeContinuitySnapshot, snapshot_id)
    source_volume = db.get(VolumeContract, snapshot.volume_id) if snapshot else None
    if (not snapshot or snapshot.project_id != volume.project_id or not source_volume
            or source_volume.project_id != volume.project_id
            or source_volume.volume_number + 1 != volume.volume_number
            or source_volume.status != VolumeContractStatus.SEALED
            or source_volume.sealed_snapshot_id != snapshot.id):
        return {"id": snapshot_id, "available": False}
    timeline = snapshot.timeline_end or {}
    return {
        "id": snapshot.id,
        "available": True,
        "volume_id": snapshot.volume_id,
        "version": snapshot.snapshot_version,
        "summary": snapshot.summary,
        "source_fingerprint": snapshot.source_fingerprint,
        "formal_world_fingerprint": timeline.get("formal_world_fingerprint"),
        "chapter_start": timeline.get("chapter_start"),
        "chapter_end": timeline.get("chapter_end"),
        "adopted_chapter_count": len(timeline.get("adopted_chapters") or []),
        "confirmed_fact_count": len(snapshot.confirmed_facts or []),
        "character_count": len(snapshot.character_states or {}),
        "active_thread_count": len(snapshot.active_threads or []),
        "next_volume_hooks": snapshot.next_volume_hooks or [],
    }


def _volume_or_404(db: Session, project_id: str, volume_id: str) -> VolumeContract:
    require_project(db, project_id)
    volume = db.get(VolumeContract, volume_id)
    if not volume or volume.project_id != project_id:
        raise HTTPException(status_code=404, detail="Volume not found")
    return volume


def _ensure_auto_cross_volume_uses_original_run(volume: VolumeContract) -> None:
    checkpoint = (volume.opening_state or {}).get("auto_cross_volume_checkpoint") or {}
    if checkpoint.get("run_id"):
        raise HTTPException(status_code=409, detail={
            "code": "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED",
            "message": "请从原自动运行检查点继续，以保留当前运行与预算。",
            "run_id": checkpoint.get("run_id"),
        })


def _wake_volume_run(db: Session, project_id: str, volume_id: str) -> AutoDirectorRun | None:
    """Find only a run owned by this volume; never wake a sibling volume."""
    return db.scalar(select(AutoDirectorRun).where(
        AutoDirectorRun.project_id == project_id,
        AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME",
        AutoDirectorRun.status.in_([
            AutoDirectorRunStatus.CREATED, AutoDirectorRunStatus.RUNNING,
            AutoDirectorRunStatus.PAUSED, AutoDirectorRunStatus.FAILED,
            AutoDirectorRunStatus.BLOCKED,
        ]),
        AutoDirectorRun.context["volume_id"].as_string() == volume_id,
    ).order_by(AutoDirectorRun.updated_at.desc(), AutoDirectorRun.id.desc()).with_for_update())


def _resume_volume_run(db: Session, project_id: str, volume_id: str) -> AutoDirectorRun | None:
    """Apply the shared checkpoint retry policy before changing volume/window state."""
    run = _wake_volume_run(db, project_id, volume_id)
    if not run:
        return run

    require_author_takeover_returned(run)
    if run.status == AutoDirectorRunStatus.RUNNING:
        return run

    checkpoint = _retry_checkpoint(db, run)
    if run.status == AutoDirectorRunStatus.BLOCKED and checkpoint is None:
        return run
    if checkpoint is not None or run.status in {AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED}:
        retry_author_guided_run(project_id, run.id, db)
        # The retry route commits internally, so reacquire the shared project lock
        # before the caller mutates volume or planning-window state.
        require_project_automation_control_returned(db, project_id)
    elif run.status == AutoDirectorRunStatus.PAUSED:
        # Deliberate author pauses and safe budget pauses have no failed
        # checkpoint; resume without spending a recovery attempt.
        revoke_claim(run)
        context = dict(run.context or {})
        if run.pause_reason in {"WINDOW_COMPLETE", "RUN_CHAPTER_BUDGET_REACHED"}:
            context["adopted_this_run"] = 0
            context["generated_this_run"] = 0
            context["processed_this_run"] = 0
            context["run_budget_reached"] = False
        resume_stage = context.get("resume_stage")
        if run.current_stage == AutoDirectorStage.PAUSED and resume_stage:
            try:
                run.current_stage = AutoDirectorStage(resume_stage)
            except ValueError:
                run.current_stage = AutoDirectorStage.VOLUME_ACTIVE
        run.context = {**context, "execute_window": True, "stop_requested": False}
        run.status = AutoDirectorRunStatus.RUNNING
        run.pause_reason = None
        run.next_action = "正在继续当前卷窗口。"
    db.flush()
    return run


def _require_volume_automation_control_returned(db: Session, project_id: str) -> None:
    # Serialize every volume restart against project-wide takeovers and new run creation.
    require_project_automation_control_returned(db, project_id)


def _run_for_volume(db: Session, project_id: str, volume: VolumeContract) -> AutoDirectorRun | None:
    """Create an idempotent worker run when an author starts a later volume."""
    run = _wake_volume_run(db, project_id, volume.id)
    if run:
        return run
    contract = db.get(BookContract, volume.book_contract_id) if volume.book_contract_id else None
    if not contract:
        return None
    if contract.status == "COMPLETED":
        raise HTTPException(status_code=409, detail={"code": "BOOK_ALREADY_COMPLETED"})
    source = db.scalar(select(AutoDirectorRun).where(
        AutoDirectorRun.project_id == project_id,
        AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME",
        AutoDirectorRun.context["book_contract_id"].as_string() == contract.id,
    ).order_by(AutoDirectorRun.updated_at.desc(), AutoDirectorRun.id.desc()))
    if not source:
        return None
    require_author_takeover_returned(source)
    key = f"author-volume-{contract.id}-volume-{volume.volume_number}"
    existing = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.idempotency_key == key))
    if existing:
        if existing.status == AutoDirectorRunStatus.COMPLETED:
            raise HTTPException(status_code=409, detail={"code": "BOOK_ALREADY_COMPLETED"})
        return existing
    context = dict(source.context or {})
    request = dict(context.get("request") or source.settings or {})
    active_window = db.scalar(select(ChapterPlanningWindow).where(
        ChapterPlanningWindow.project_id == project_id,
        ChapterPlanningWindow.volume_id == volume.id,
        ChapterPlanningWindow.status.in_([ChapterWindowStatus.PLANNING, ChapterWindowStatus.ACTIVE, ChapterWindowStatus.EXTENDING]),
    ).order_by(ChapterPlanningWindow.created_at.desc()))
    run = AutoDirectorRun(
        project_id=project_id,
        idempotency_key=key,
        status=AutoDirectorRunStatus.RUNNING,
        current_stage=AutoDirectorStage.VOLUME_ACTIVE,
        run_mode="AUTHOR_GUIDED_VOLUME",
        settings=dict(source.settings or {}),
        context={
            "request": request,
            "book_contract_id": contract.id,
            "current_volume_number": volume.volume_number,
            "volume_id": volume.id,
            "window_id": active_window.id if active_window else None,
            "current_chapter_number": active_window.start_chapter_number if active_window else None,
            "execute_window": True,
        },
    )
    db.add(run)
    db.flush()
    return run


def _ensure_volume_run_can_resume(run: AutoDirectorRun | None) -> None:
    """Surface a blocked checkpoint before activating its volume or window."""
    if run and run.status == AutoDirectorRunStatus.BLOCKED:
        code = run.pause_reason or "AUTHOR_RUN_BLOCKED"
        raise HTTPException(status_code=409, detail={
            "code": code,
            "message": run.next_action or "当前失败检查点已阻塞；请接管处理后再继续当前卷。",
            "run_id": run.id,
        })


def _apply_token_budget_increase(db: Session, run: AutoDirectorRun | None, payload: VolumeContinuePayload | None) -> None:
    if not run or run.pause_reason != "TOKEN_BUDGET_EXCEEDED":
        return
    requested = payload.operational_token_budget if payload else None
    if requested is None:
        raise HTTPException(status_code=409, detail={
            "code": "TOKEN_BUDGET_INCREASE_REQUIRED",
            "message": "本次 token 预算已耗尽。请填写更高的新预算后再继续；运行会从已保存检查点恢复。",
            "used_tokens": budget_usage(run),
            "confirmed_tokens": max(int(run.total_tokens or 0), int((run.token_usage or {}).get("total_tokens", 0) or 0)),
            "reserved_tokens": int((run.context or {}).get("recovery_reserved_tokens") or 0),
            "current_budget": configured_token_budget(run),
        })
    used = budget_usage(run)
    settings = dict(run.settings or {})
    current_budget = configured_token_budget(run)
    if requested <= max(used, current_budget):
        raise HTTPException(status_code=422, detail={
            "code": "TOKEN_BUDGET_MUST_INCREASE",
            "message": "新 token 预算必须高于当前预算以及已确认用量和预留量。",
            "used_tokens": used,
            "current_budget": current_budget,
        })
    settings["operational_token_budget"] = requested
    settings["max_tokens"] = requested
    run.settings = settings
    context = dict(run.context or {})
    request = dict(context.get("request") or {})
    request["operational_token_budget"] = requested
    policy = dict(request.get("length_policy") or {})
    policy["operational_token_budget"] = requested
    request["length_policy"] = policy
    context["request"] = request
    run.context = context
    run.next_action = f"Token 预算已提高到 {requested:,}；正在从已保存检查点继续。"


@router.post("/projects/{project_id}/author-guided-volume/runs", status_code=status.HTTP_201_CREATED)
def create_author_guided_run(project_id: str, payload: AuthorGuidedRunCreatePayload, db: Session = Depends(get_db)):
    project = require_project(db, project_id)
    data = payload.model_dump()
    key = payload.idempotency_key or f"author-volume-{project_id}"
    existing = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.idempotency_key == key))
    if existing:
        return _run_payload(db, existing)
    require_project_automation_control_returned(db, project_id)
    validate_pov_character(db, project_id, payload.pov_character_id)
    contract = AuthorGuidedVolumeService().ensure_contract(db, project, data)
    volume = AuthorGuidedVolumeService().ensure_volume(db, project, contract, data.get("volume") or {})
    auto_cross_volume = bool(data.get("auto_cross_volume") or (data.get("length_policy") or {}).get("auto_cross_volume") or data.get("continuous_volume_progression") or (data.get("length_policy") or {}).get("continuous_volume_progression"))
    run = AutoDirectorRun(project_id=project_id, idempotency_key=key, status=AutoDirectorRunStatus.RUNNING, current_stage=AutoDirectorStage.BOOK_CONTRACT, run_mode="AUTHOR_GUIDED_VOLUME", settings=data, context={"request": data, "book_contract_id": contract.id, "volume_id": volume.id, "current_volume_number": volume.volume_number, "execute_window": payload.continuous_chapter_progression or auto_cross_volume})
    db.add(run); db.commit(); db.refresh(run)
    return _run_payload(db, run)


@router.get("/projects/{project_id}/book-contract/automation")
def get_book_automation_settings(project_id: str, db: Session = Depends(get_db)):
    project = require_project(db, project_id)
    contract = db.scalar(select(BookContract).where(BookContract.project_id == project.id))
    if not contract:
        raise HTTPException(status_code=404, detail={"code": "BOOK_CONTRACT_NOT_FOUND"})
    return {"auto_cross_volume": bool((contract.length_policy or {}).get("auto_cross_volume", False))}


@router.patch("/projects/{project_id}/book-contract/automation")
def update_book_automation_settings(project_id: str, payload: BookAutomationSettingsPayload, db: Session = Depends(get_db)):
    project = require_project(db, project_id)
    contract = db.scalar(select(BookContract).where(BookContract.project_id == project.id).with_for_update())
    if not contract:
        raise HTTPException(status_code=404, detail={"code": "BOOK_CONTRACT_NOT_FOUND"})
    contract = AuthorGuidedVolumeService().set_auto_cross_volume(db, contract, payload.auto_cross_volume)
    db.commit()
    return {"contract": _contract_payload(contract), "auto_cross_volume": bool((contract.length_policy or {}).get("auto_cross_volume", False))}


@router.get("/projects/{project_id}/author-guided-volume/runs/{run_id}")
def get_author_guided_run(project_id: str, run_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id); run = db.get(AutoDirectorRun, run_id)
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME": raise HTTPException(status_code=404, detail="Author-guided run not found")
    return _run_payload(db, run)


@router.get("/projects/{project_id}/author-guided-volume/runs/{run_id}/status")
def get_author_guided_run_status(project_id: str, run_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id)
    run = db.execute(select(
        AutoDirectorRun.id,
        AutoDirectorRun.project_id,
        AutoDirectorRun.status,
        AutoDirectorRun.current_stage,
        AutoDirectorRun.pause_reason,
        AutoDirectorRun.worker_claim_token,
        AutoDirectorRun.worker_lease_until,
        Chapter.number,
        AutoDirectorRun.context["current_chapter_number"].as_integer().label("context_chapter_number"),
        AutoDirectorRun.context["failed_step_id"].as_string().label("failed_step_id"),
    ).outerjoin(
        Chapter,
        (Chapter.id == AutoDirectorRun.current_chapter_id)
        & (Chapter.project_id == project_id),
    ).where(
        AutoDirectorRun.id == run_id,
        AutoDirectorRun.project_id == project_id,
        AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME",
    )).first()
    if not run:
        raise HTTPException(status_code=404, detail="Author-guided run not found")

    checkpoint_attempt = None
    run_status = _enum(run.status)
    if run_status in {AutoDirectorRunStatus.FAILED.value, AutoDirectorRunStatus.BLOCKED.value}:
        checkpoint_attempt = db.scalar(select(AutoDirectorStep.attempt).where(
            AutoDirectorStep.id == run.failed_step_id,
            AutoDirectorStep.run_id == run_id,
            AutoDirectorStep.stage == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            AutoDirectorStep.status.in_([
                AutoDirectorStepStatus.FAILED,
                AutoDirectorStepStatus.BLOCKED,
            ]),
        ))
    elif (
        run_status == AutoDirectorRunStatus.RUNNING.value
        and _enum(run.current_stage) == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
    ):
        checkpoint_attempt = db.scalar(select(AutoDirectorStep.attempt).where(
            AutoDirectorStep.run_id == run_id,
            AutoDirectorStep.stage == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            AutoDirectorStep.status.in_([
                AutoDirectorStepStatus.PENDING,
                AutoDirectorStepStatus.RUNNING,
            ]),
        ).order_by(
            AutoDirectorStep.updated_at.desc(),
            AutoDirectorStep.created_at.desc(),
            AutoDirectorStep.id.desc(),
        ).limit(1))

    world_resolution_checkpoint = None
    if run.pause_reason == "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED":
        checkpoint_run = db.get(AutoDirectorRun, run_id)
        if checkpoint_run:
            world_resolution_checkpoint = _world_resolution_checkpoint_payload(db, checkpoint_run)

    return {
        "id": run.id,
        "project_id": run.project_id,
        "status": run_status,
        "current_stage": _enum(run.current_stage),
        "pause_reason": run.pause_reason,
        "current_chapter_number": run.number or run.context_chapter_number,
        "checkpoint_attempt": checkpoint_attempt,
        "has_claim": bool(run.worker_claim_token),
        "lease_active": bool(run.worker_lease_until and run.worker_lease_until > utc_now()),
        "world_resolution_checkpoint": world_resolution_checkpoint,
    }


def _world_resolution_cost_preflight(db: Session, project_id: str, run: AutoDirectorRun) -> dict:
    """Evaluate the exact pending resolver request against the current spend gate."""
    has_claim = bool(run.worker_claim_token)
    lease_active = bool(run.worker_lease_until and run.worker_lease_until > utc_now())
    try:
        target = _world_resolution_target(db, run, lock_resolution=False)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        spend = _world_resolution_preflight_ledger(project_id)
        return _world_resolution_cost_preflight_payload(
            detail.get("code", "WORLD_RESOLUTION_NOT_ELIGIBLE"),
            has_claim=has_claim,
            lease_active=lease_active,
            in_flight_call=spend["in_flight_call"],
        )

    if _enum_value(target["autonomous"].resolver_mode) != "LLM":
        spend = _world_resolution_preflight_ledger(project_id)
        return _world_resolution_cost_preflight_payload(
            "WORLD_RESOLVER_PROVIDER_NOT_REQUIRED",
            has_claim=has_claim,
            lease_active=lease_active,
            in_flight_call=spend["in_flight_call"],
            eligible=not has_claim and not lease_active and not spend["in_flight_call"],
        )

    try:
        proposal = db.get(SceneProposal, target["autonomous_step"].proposal_id)
        turn = target["turn"]
        request = turn.world_resolution_request
        if not proposal or proposal.project_id != project_id or not isinstance(request, dict):
            raise ValueError("WORLD_RESOLUTION_PREFLIGHT_CONTEXT_UNAVAILABLE")
        if request.get("target_character_id"):
            character = db.get(Character, request["target_character_id"])
            if (
                not character
                or character.project_id != project_id
                or character.id not in (target["performance"].active_participant_ids or [])
            ):
                raise ValueError("WORLD_RESOLUTION_PREFLIGHT_CONTEXT_UNAVAILABLE")
        if request.get("target_entity_id"):
            entity = db.get(WorldEntity, request["target_entity_id"])
            if not entity or entity.project_id != project_id:
                raise ValueError("WORLD_RESOLUTION_PREFLIGHT_CONTEXT_UNAVAILABLE")

        from ..chapter_world_branch import ChapterWorldBranchService

        ChapterWorldBranchService().activate(db, target["branch"])
        context = WorldResolutionContextBuilder().build(
            db,
            target["performance"],
            turn,
            proposal,
            request,
        )
        messages = LLMWorldResolver.messages_for_context(context)
        estimated_input_tokens = max(1, int(ContextBudgetController.estimate_tokens(messages)))
        settings = get_settings()
        route = ModelRouter().resolve(db, project_id, settings, "WORLD")
        model_config = db.scalar(select(ProjectModelConfig).where(
            ProjectModelConfig.project_id == project_id,
        ))
        provider_retry_limit = max(0, min(int(model_config.max_retries if model_config else 0), 3))
        max_output_tokens = min(
            int(settings.ai_max_output_tokens or DEFAULT_OUTPUT_TOKEN_CAP),
            DEFAULT_OUTPUT_TOKEN_CAP,
        )
        if provider_retry_limit < 0 or max_output_tokens <= 0:
            raise ValueError("WORLD_RESOLUTION_PREFLIGHT_PARAMETERS_INVALID")
    except (AttributeError, KeyError, LookupError, TypeError, ValueError):
        spend = _world_resolution_preflight_ledger(project_id)
        return _world_resolution_cost_preflight_payload(
            "WORLD_RESOLUTION_PREFLIGHT_CONTEXT_UNAVAILABLE",
            has_claim=has_claim,
            lease_active=lease_active,
            in_flight_call=spend["in_flight_call"],
        )

    parameters = {
        "provider": route.provider,
        "base_url": route.base_url,
        "model": route.model,
        "provider_retry_limit": provider_retry_limit,
        "estimated_input_tokens": estimated_input_tokens,
        "max_output_tokens": max_output_tokens,
    }
    spend = _world_resolution_preflight_ledger(project_id, **parameters)
    reason_code = spend["reason_code"]
    return _world_resolution_cost_preflight_payload(
        reason_code,
        has_claim=has_claim,
        lease_active=lease_active,
        in_flight_call=spend["in_flight_call"],
        parameters=parameters,
        eligible=spend["eligible"] and not has_claim and not lease_active and not spend["in_flight_call"],
    )


@router.get("/projects/{project_id}/author-guided-volume/runs/{run_id}/resolve-world-information/preflight")
def preflight_author_guided_world_information_cost(
    project_id: str,
    run_id: str,
    db: Session = Depends(get_db),
):
    """Preview one exact pending resolver request without queuing or reserving it."""
    require_project(db, project_id)
    run = db.get(AutoDirectorRun, run_id)
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME":
        raise HTTPException(status_code=404, detail="Author-guided run not found")
    try:
        require_project_automation_control_returned(db, project_id, for_update=False)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        if detail.get("code") != "AUTHOR_CONTROL_RETURN_REQUIRED":
            raise
        return _world_resolution_cost_preflight_payload(
            detail["code"],
            has_claim=bool(run.worker_claim_token),
            lease_active=bool(run.worker_lease_until and run.worker_lease_until > utc_now()),
        )
    return _world_resolution_cost_preflight(db, project_id, run)


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/resolve-world-information")
def resolve_author_guided_world_information(
    project_id: str,
    run_id: str,
    payload: AuthorGuidedWorldInformationResolutionPayload,
    db: Session = Depends(get_db),
):
    """Authorize one unresolved world turn, then queue the normal bounded retry."""
    if payload.contract_version != AUTHOR_GUIDED_WORLD_RESOLUTION_CONTRACT_VERSION:
        raise _world_resolution_conflict("WORLD_RESOLUTION_CONTRACT_UNSUPPORTED")

    require_project_automation_control_returned(db, project_id)
    run = db.scalar(select(AutoDirectorRun).where(
        AutoDirectorRun.id == run_id,
        AutoDirectorRun.project_id == project_id,
    ).with_for_update())
    if not run or run.run_mode != "AUTHOR_GUIDED_VOLUME":
        raise HTTPException(status_code=404, detail="Author-guided run not found")
    require_author_takeover_returned(run)

    requested_branch = db.get(ChapterWorldBranch, payload.branch_id)
    if (
        requested_branch
        and requested_branch.project_id == project_id
        and requested_branch.run_id == run.id
    ):
        from ..chapter_world_branch import ChapterWorldBranchService
        requested_state_overrides = requested_branch.state_overrides or {}
        confirmations = (
            requested_state_overrides.get("author_confirmed_world_contexts") or {}
            if isinstance(requested_state_overrides, dict)
            else {}
        )
        confirmation_key = ChapterWorldBranchService.world_resolution_confirmation_key(
            payload.performance_id,
            payload.performance_turn_id,
        )
        policy = (run.context or {}).get("author_unresolved_world_resolution_policy") or {}
        has_exact_confirmation = isinstance(confirmations, dict) and confirmation_key in confirmations
        if has_exact_confirmation:
            confirmation = confirmations[confirmation_key]
            if (
                not isinstance(confirmation, dict)
                or confirmation.get("performance_id") != payload.performance_id
                or confirmation.get("performance_turn_id") != payload.performance_turn_id
                or not ChapterWorldBranchService().has_confirmed_world_resolution_context(
                    requested_branch,
                    payload.performance_id,
                    payload.performance_turn_id,
                )
            ):
                db.rollback()
                raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
        if has_exact_confirmation or (
            policy.get("performance_id") == payload.performance_id
            and policy.get("performance_turn_id") == payload.performance_turn_id
        ):
            db.rollback()
            raise _world_resolution_conflict("WORLD_RESOLUTION_ALREADY_CONFIRMED")

    try:
        target = _world_resolution_target(db, run)
        if payload.branch_id != target["branch"].id or payload.chapter_number != target["chapter_number"]:
            raise _world_resolution_conflict("WORLD_RESOLUTION_NOT_ELIGIBLE")
        if (
            payload.expected_checkpoint_id != target["checkpoint"].id
            or payload.autonomous_run_id != target["autonomous"].id
            or payload.performance_id != target["performance"].id
            or payload.performance_turn_id != target["turn"].id
            or (payload.turn_sequence is not None and payload.turn_sequence != target["turn"].sequence)
            or payload.expected_branch_fingerprint != target["branch_fingerprint"]
            or payload.expected_resolution_fingerprint != target["resolution_fingerprint"]
        ):
            raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE")
        spend_preflight = _world_resolution_cost_preflight(db, project_id, run)
        if (
            spend_preflight.get("version") != WORLD_RESOLUTION_COST_PREFLIGHT_VERSION
            or spend_preflight.get("eligible") is not True
        ):
            db.rollback()
            raise _world_resolution_conflict("WORLD_RESOLUTION_SPEND_PREFLIGHT_BLOCKED")
        return _queue_world_information_retry(db, run, target, payload)
    except HTTPException:
        db.rollback()
        raise
    except OperationalError as exc:
        db.rollback()
        if _sqlite_lock_conflict(exc):
            raise _world_resolution_conflict("WORLD_RESOLUTION_SNAPSHOT_STALE") from exc
        raise
    except Exception:
        db.rollback()
        raise


@router.get("/projects/{project_id}/author-guided-volume/runs")
def list_author_guided_runs(project_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id)
    runs = db.scalars(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME").order_by(AutoDirectorRun.updated_at.desc())).all()
    return [_run_payload(db, run) for run in runs]


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/continue")
def continue_author_guided_run(project_id: str, run_id: str, payload: VolumeContinuePayload | None = None, db: Session = Depends(get_db)):
    require_project_automation_control_returned(db, project_id)
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id).with_for_update())
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME": raise HTTPException(status_code=404, detail="Author-guided run not found")
    require_author_takeover_returned(run)
    if run.status == AutoDirectorRunStatus.RUNNING:
        return _run_payload(db, run)
    revoke_claim(run)
    if run.pause_reason == "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED":
        checkpoint = dict((run.context or {}).get("auto_cross_volume_checkpoint") or {})
        next_volume = db.get(VolumeContract, checkpoint.get("next_volume_id")) if checkpoint.get("next_volume_id") else None
        source_volume = db.get(VolumeContract, checkpoint.get("source_volume_id")) if checkpoint.get("source_volume_id") else None
        source_snapshot = db.get(VolumeContinuitySnapshot, checkpoint.get("source_snapshot_id")) if checkpoint.get("source_snapshot_id") else None
        if (not checkpoint or checkpoint.get("run_id") != run.id or not next_volume
                or next_volume.project_id != project_id or not source_volume
                or source_volume.project_id != project_id or not source_snapshot
                or source_snapshot.project_id != project_id or source_snapshot.volume_id != source_volume.id
                or source_volume.status != VolumeContractStatus.SEALED
                or source_volume.sealed_snapshot_id != source_snapshot.id
                or (next_volume.opening_state or {}).get("source_volume_snapshot_id") != source_snapshot.id):
            raise HTTPException(status_code=409, detail={"code": "VOLUME_NEXT_SOURCE_SNAPSHOT_STALE", "message": "承接快照与原运行检查点不一致，无法恢复自动跨卷。"})
        missing_fields = _auto_next_volume_missing_fields(next_volume)
        if missing_fields:
            raise HTTPException(status_code=409, detail={
                "code": "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED",
                "message": "请补齐下一卷目标、核心冲突和结束状态后继续。",
                "missing_fields": missing_fields,
                "volume_id": next_volume.id,
            })
        run.status = AutoDirectorRunStatus.RUNNING
        run.current_stage = AutoDirectorStage.CHAPTER_WINDOW_EXECUTION
        run.pause_reason = None
        run.next_action = f"下一卷规划已补齐，正在从第 {source_volume.volume_number} 卷封存检查点继续。"
        run.context = {**(run.context or {}), "execute_window": True, "stop_requested": False}
        db.commit()
        return _run_payload(db, run)
    if _retry_checkpoint(db, run) is not None:
        return retry_author_guided_run(project_id, run_id, db)
    _apply_token_budget_increase(db, run, payload)
    context = dict(run.context or {})
    if run.status == AutoDirectorRunStatus.PAUSED and run.pause_reason in {"WINDOW_COMPLETE", "RUN_CHAPTER_BUDGET_REACHED"}:
        context["adopted_this_run"] = 0
        context["generated_this_run"] = 0
        context["processed_this_run"] = 0
        context["run_budget_reached"] = False
    run.status = AutoDirectorRunStatus.RUNNING; run.current_stage = AutoDirectorStage.VOLUME_ACTIVE; run.pause_reason = None; run.next_action = "正在继续当前卷窗口。"
    run.context = {**context, "execute_window": True, "stop_requested": False}
    db.commit(); return _run_payload(db, run)


def _authorize_one_shot_retry_overage(
    db: Session,
    run: AutoDirectorRun,
    checkpoint: AutoDirectorStep | None,
    payload: AuthorGuidedRunRetryPayload | None,
) -> dict | None:
    """Validate a narrowly scoped author override without changing retry settings."""
    if not payload:
        return None
    if payload.authorization != "MODEL_OUTPUT_INVALID" or not checkpoint:
        return None

    configured_maximum = (run.settings or {}).get("max_retries", 2)
    maximum = int(configured_maximum if configured_maximum is not None else 2)
    budget_retries = int((checkpoint.token_usage or {}).get("budget_extension_retries", 0) or 0)
    context = run.context or {}
    chapter_number = int(context.get("current_chapter_number") or 0)
    branch_id = context.get("chapter_world_branch_id")
    branch = db.get(ChapterWorldBranch, branch_id) if branch_id else None
    chapter = db.get(Chapter, branch.chapter_id) if branch and branch.chapter_id else None

    active_claim = bool(run.worker_claim_token) or bool(
        run.worker_lease_until and run.worker_lease_until > utc_now()
    )
    prior_overrides = context.get("one_shot_retry_overrides") or []
    chapter_has_draft = bool(
        chapter
        and db.scalar(select(ChapterWriterDraft.id).where(
            ChapterWriterDraft.chapter_id == chapter.id,
        ).limit(1))
    )
    valid = bool(
        run.status in {AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED}
        and run.current_stage in {AutoDirectorStage.FAILED, AutoDirectorStage.BLOCKED}
        and run.pause_reason in {"MODEL_OUTPUT_INVALID", "MAX_RETRIES_REACHED"}
        and run.run_mode == "AUTHOR_GUIDED_VOLUME"
        and not active_claim
        and checkpoint.stage == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION
        and checkpoint.status == AutoDirectorStepStatus.FAILED
        and checkpoint.error_code == "MODEL_OUTPUT_INVALID"
        and budget_retries == 0
        and checkpoint.attempt - budget_retries == maximum + 1
        and chapter_number >= 1
        and branch is not None
        and branch.project_id == run.project_id
        and branch.run_id == run.id
        and branch.chapter_number == chapter_number
        and branch.status == ChapterWorldBranchStatus.OPEN
        and not (branch.scene_ids or [])
        and not (branch.performance_ids or [])
        and not (branch.state_changes or [])
        and not (branch.state_overrides or {})
        and not (branch.staged_cognition or {})
        and chapter is not None
        and chapter.project_id == run.project_id
        and chapter.number == chapter_number
        and chapter.active
        and chapter.pending_world_branch_id == branch.id
        and chapter.content is None
        and chapter.current_writer_draft_id is None
        and chapter.quality_approved_at is None
        and not chapter_has_draft
        and not prior_overrides
    )
    if not valid:
        return None

    return {
        "checkpoint_id": checkpoint.id,
        "checkpoint_attempt": checkpoint.attempt,
        "configured_max_retries": maximum,
        "reason": payload.authorization,
        "authorized_at": utc_now().isoformat(),
        "state_before_retry": {
            "run_status": getattr(run.status, "value", run.status),
            "run_stage": getattr(run.current_stage, "value", run.current_stage),
            "pause_reason": run.pause_reason,
            "chapter_number": chapter_number,
            "branch_status": getattr(branch.status, "value", branch.status),
            "branch_scene_count": len(branch.scene_ids or []),
            "branch_performance_count": len(branch.performance_ids or []),
            "branch_state_change_count": len(branch.state_changes or []),
            "chapter_draft_present": chapter_has_draft,
        },
    }


def _sqlite_lock_conflict(error: OperationalError) -> bool:
    code = getattr(error.orig, "sqlite_errorcode", None)
    if code is None:
        return False
    primary_code = code & 0xFF
    return primary_code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}


def _queue_one_shot_retry_overage(
    db: Session,
    run: AutoDirectorRun,
    checkpoint: AutoDirectorStep,
    audit: dict,
) -> AutoDirectorRun:
    """Consume the one-shot authorization only if its entire snapshot is current."""
    previous_context = dict(run.context or {})
    previous_settings = dict(run.settings or {})
    chapter_number = int(previous_context.get("current_chapter_number") or 0)
    branch_id = previous_context.get("chapter_world_branch_id")
    branch = db.get(ChapterWorldBranch, branch_id) if branch_id else None
    chapter = db.get(Chapter, branch.chapter_id) if branch and branch.chapter_id else None
    if not branch or not chapter:
        db.rollback()
        raise HTTPException(status_code=409, detail={"code": "ONE_SHOT_RETRY_OVERRIDE_STALE"})

    dialect_name = db.get_bind().dialect.name

    def json_equals(column, value):
        if dialect_name == "postgresql":
            return cast(column, JSONB) == cast(literal(value, type_=column.type), JSONB)
        return column == value

    new_context = dict(previous_context)
    new_context["one_shot_retry_overrides"] = [
        *(previous_context.get("one_shot_retry_overrides") or []), audit,
    ]
    new_context.update({"execute_window": True, "stop_requested": False})

    checkpoint_is_current = select(1).where(
        AutoDirectorStep.id == checkpoint.id,
        AutoDirectorStep.run_id == run.id,
        AutoDirectorStep.stage == checkpoint.stage,
        AutoDirectorStep.status == AutoDirectorStepStatus.FAILED,
        AutoDirectorStep.attempt == checkpoint.attempt,
        AutoDirectorStep.error_code == "MODEL_OUTPUT_INVALID",
        json_equals(AutoDirectorStep.token_usage, checkpoint.token_usage or {}),
    ).exists()
    branch_is_empty_and_current = select(1).where(
        ChapterWorldBranch.id == branch.id,
        ChapterWorldBranch.project_id == run.project_id,
        ChapterWorldBranch.run_id == run.id,
        ChapterWorldBranch.chapter_id == chapter.id,
        ChapterWorldBranch.chapter_number == chapter_number,
        ChapterWorldBranch.status == ChapterWorldBranchStatus.OPEN,
        json_equals(ChapterWorldBranch.scene_ids, []),
        json_equals(ChapterWorldBranch.performance_ids, []),
        json_equals(ChapterWorldBranch.state_changes, []),
        json_equals(ChapterWorldBranch.state_overrides, {}),
        json_equals(ChapterWorldBranch.staged_cognition, {}),
    ).exists()
    chapter_is_empty_and_current = select(1).where(
        Chapter.id == chapter.id,
        Chapter.project_id == run.project_id,
        Chapter.number == chapter_number,
        Chapter.active.is_(True),
        Chapter.pending_world_branch_id == branch.id,
        Chapter.content.is_(None),
        Chapter.current_writer_draft_id.is_(None),
        Chapter.quality_approved_at.is_(None),
    ).exists()
    no_chapter_draft_exists = ~select(1).where(
        ChapterWriterDraft.chapter_id == chapter.id,
    ).exists()
    expected_lease = (
        AutoDirectorRun.worker_lease_until.is_(None)
        if run.worker_lease_until is None
        else AutoDirectorRun.worker_lease_until == run.worker_lease_until
    )
    statement = (
        update(AutoDirectorRun)
        .where(
            AutoDirectorRun.id == run.id,
            AutoDirectorRun.project_id == run.project_id,
            AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME",
            AutoDirectorRun.status == run.status,
            AutoDirectorRun.current_stage == run.current_stage,
            AutoDirectorRun.pause_reason == run.pause_reason,
            json_equals(AutoDirectorRun.settings, previous_settings),
            json_equals(AutoDirectorRun.context, previous_context),
            AutoDirectorRun.worker_claim_token.is_(None),
            expected_lease,
            checkpoint_is_current,
            branch_is_empty_and_current,
            chapter_is_empty_and_current,
            no_chapter_draft_exists,
        )
        .values(
            context=new_context,
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=checkpoint.stage,
            pause_reason=None,
            next_action="已授权一次性人工超限重试，已加入作者卷级队列。",
        )
        .execution_options(synchronize_session=False)
    )
    try:
        result = db.execute(statement)
        if result.rowcount != 1:
            db.rollback()
            raise HTTPException(status_code=409, detail={"code": "ONE_SHOT_RETRY_OVERRIDE_STALE"})
        db.commit()
    except OperationalError as exc:
        db.rollback()
        if _sqlite_lock_conflict(exc):
            raise HTTPException(status_code=409, detail={"code": "ONE_SHOT_RETRY_OVERRIDE_STALE"}) from exc
        raise

    db.refresh(run)
    return run


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/retry")
def retry_author_guided_run(project_id: str, run_id: str, db: Session = Depends(get_db), payload: AuthorGuidedRunRetryPayload | None = None):
    require_project_automation_control_returned(db, project_id)
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id, AutoDirectorRun.project_id == project_id).with_for_update())
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME":
        raise HTTPException(status_code=404, detail="Author-guided run not found")
    require_author_takeover_returned(run)
    if run.status == AutoDirectorRunStatus.COMPLETED:
        raise HTTPException(status_code=409, detail={"code": "RUN_ALREADY_COMPLETED"})
    if run.pause_reason == "TOKEN_BUDGET_EXCEEDED":
        raise HTTPException(status_code=409, detail={"code": "TOKEN_BUDGET_INCREASE_REQUIRED", "message": "Token 预算已用尽；请在卷导演页提高预算后继续。"})
    if run.pause_reason == "WINDOW_COMPLETE" and (run.context or {}).get("window_complete"):
        return _run_payload(db, run)
    if run.status == AutoDirectorRunStatus.RUNNING:
        return _run_payload(db, run)
    _require_retry_spend_clearance(project_id)
    checkpoint = _retry_checkpoint(db, run)
    if _retry_limit_reached(run, checkpoint):
        if payload:
            audit = _authorize_one_shot_retry_overage(db, run, checkpoint, payload)
            if audit is None:
                raise HTTPException(status_code=409, detail={"code": "ONE_SHOT_RETRY_OVERRIDE_NOT_ALLOWED"})
            run = _queue_one_shot_retry_overage(db, run, checkpoint, audit)
            return _run_payload(db, run)
        run.status = AutoDirectorRunStatus.BLOCKED; run.current_stage = AutoDirectorStage.BLOCKED; run.pause_reason = "MAX_RETRIES_REACHED"; run.next_action = "请接管运行或重新规划。"
    else:
        context = dict(run.context or {})
        if run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED":
            context["adopted_this_run"] = 0
            context["generated_this_run"] = 0
            context["processed_this_run"] = 0
            context["run_budget_reached"] = False
        run.status = AutoDirectorRunStatus.RUNNING; run.context = {**context, "execute_window": True, "stop_requested": False}; run.pause_reason = None; run.next_action = "已加入作者卷级队列，等待 worker 重试。"
        if checkpoint:
            run.current_stage = checkpoint.stage
    db.commit(); return _run_payload(db, run)


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/takeover")
def takeover_author_guided_run(project_id: str, run_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id)
    db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id).with_for_update())
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME":
        raise HTTPException(status_code=404, detail="Author-guided run not found")
    revoke_claim(run)
    context = dict(run.context or {})
    context.pop("author_control_returned_at", None)
    context.pop("author_control_return_confirmation", None)
    context["author_control_return_required"] = True
    if run.current_stage != AutoDirectorStage.PAUSED:
        context["resume_stage"] = _enum(run.current_stage)
    run.context = {**context, "stop_requested": True}
    run.status = AutoDirectorRunStatus.PAUSED; run.current_stage = AutoDirectorStage.PAUSED; run.pause_reason = "AUTHOR_TAKEOVER"; run.next_action = "作者已接管，可从现有检查点进入手动工作台。"
    db.commit(); return _run_payload(db, run)


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/return-control")
def return_author_guided_run_control(project_id: str, run_id: str, payload: AuthorControlReturnPayload, db: Session = Depends(get_db)):
    require_project(db, project_id)
    db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id).with_for_update())
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME":
        raise HTTPException(status_code=404, detail="Author-guided run not found")
    takeover_pending = run.pause_reason == "AUTHOR_TAKEOVER" or (run.context or {}).get("author_control_return_required") is True
    if run.status != AutoDirectorRunStatus.PAUSED or not takeover_pending:
        raise HTTPException(status_code=409, detail={"code": "AUTHOR_TAKEOVER_NOT_ACTIVE"})
    context = dict(run.context or {})
    if (context.get("author_control_return_required") or not context.get("author_control_returned_at")
            or context.get("author_control_return_confirmation") != payload.confirmation):
        context["author_control_returned_at"] = datetime.utcnow().isoformat(timespec="microseconds") + "Z"
        context["author_control_return_confirmation"] = payload.confirmation
        context["author_control_return_required"] = False
        run.context = context
        run.next_action = "作者已明确交还控制权；运行仍保持暂停，可从保存的检查点继续。"
        db.commit()
    return _run_payload(db, run)


@router.post("/projects/{project_id}/author-guided-volume/runs/{run_id}/pause")
def pause_author_guided_run(project_id: str, run_id: str, payload: VolumeActionPayload, db: Session = Depends(get_db)):
    require_project(db, project_id)
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id).with_for_update())
    if not run or run.project_id != project_id or run.run_mode != "AUTHOR_GUIDED_VOLUME": raise HTTPException(status_code=404, detail="Author-guided run not found")
    if run.pause_reason == "AUTHOR_TAKEOVER":
        return _run_payload(db, run)
    revoke_claim(run)
    run.context = {**(run.context or {}), "resume_stage": _enum(run.current_stage), "stop_requested": True}
    run.status = AutoDirectorRunStatus.PAUSED; run.current_stage = AutoDirectorStage.PAUSED; run.pause_reason = payload.reason or "AUTHOR_PAUSED"; run.next_action = "作者可以继续当前卷或接管修改。"
    db.commit(); return _run_payload(db, run)


@router.get("/projects/{project_id}/volumes")
def list_volumes(project_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id)
    service = AuthorGuidedVolumeService()
    volumes = db.scalars(select(VolumeContract).where(VolumeContract.project_id == project_id).order_by(VolumeContract.volume_number)).all()
    return [
        {
            **_volume_payload(volume),
            "source_snapshot": _source_volume_snapshot_payload(db, volume),
            "progress": service.progress(db, volume),
            "windows": [
                _window_payload(item)
                for item in db.scalars(
                    select(ChapterPlanningWindow)
                    .where(ChapterPlanningWindow.volume_id == volume.id)
                    .order_by(ChapterPlanningWindow.created_at)
                ).all()
            ],
        }
        for volume in volumes
    ]


@router.post("/projects/{project_id}/volumes/{volume_id}/next")
def prepare_next_volume(project_id: str, volume_id: str, db: Session = Depends(get_db)):
    current = _volume_or_404(db, project_id, volume_id)
    if current.status != VolumeContractStatus.SEALED: raise HTTPException(status_code=409, detail={"code": "CURRENT_VOLUME_NOT_SEALED"})
    successor = db.scalar(select(VolumeContract).where(
        VolumeContract.project_id == project_id,
        VolumeContract.volume_number == current.volume_number + 1,
    ))
    if successor:
        _ensure_auto_cross_volume_uses_original_run(successor)
    contract = db.get(BookContract, current.book_contract_id); project = db.get(Project, project_id)
    next_start = (current.actual_chapter_end or current.estimated_chapter_end or current.actual_chapter_start or 0) + 1
    next_volume = AuthorGuidedVolumeService().ensure_volume(db, project, contract, {"title": f"第 {current.volume_number + 1} 卷", "estimated_chapter_start": next_start, "opening_state": {"source_volume_snapshot_id": current.sealed_snapshot_id}}, current.volume_number + 1)
    if next_volume.estimated_chapter_start is None:
        next_volume.estimated_chapter_start = next_start
    window = AuthorGuidedVolumeService().ensure_window(db, project, next_volume)
    db.commit(); return {"volume": _volume_payload(next_volume), "window": _window_payload(window), "source_snapshot_id": current.sealed_snapshot_id}


@router.post("/projects/{project_id}/volumes/{volume_id}/start")
def start_volume(project_id: str, volume_id: str, payload: VolumeContinuePayload | None = None, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    _require_volume_automation_control_returned(db, project_id)
    _ensure_auto_cross_volume_uses_original_run(volume)
    if volume.status == VolumeContractStatus.SEALED: raise HTTPException(status_code=409, detail={"code": "VOLUME_SEALED"})
    _apply_token_budget_increase(db, _wake_volume_run(db, project_id, volume.id), payload)
    run = _resume_volume_run(db, project_id, volume.id) or _run_for_volume(db, project_id, volume)
    _ensure_volume_run_can_resume(run)
    volume.status = VolumeContractStatus.ACTIVE
    window = AuthorGuidedVolumeService().ensure_window(db, db.get(Project, project_id), volume)
    db.commit(); return {"volume": _volume_payload(volume), "window": _window_payload(window)}


@router.post("/projects/{project_id}/volumes/{volume_id}/continue")
def continue_volume(project_id: str, volume_id: str, payload: VolumeContinuePayload | None = None, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    _require_volume_automation_control_returned(db, project_id)
    _ensure_auto_cross_volume_uses_original_run(volume)
    if volume.status == VolumeContractStatus.SEALED: raise HTTPException(status_code=409, detail={"code": "VOLUME_SEALED"})
    run = _wake_volume_run(db, project_id, volume.id) or _run_for_volume(db, project_id, volume)
    _apply_token_budget_increase(db, run, payload)
    run = _resume_volume_run(db, project_id, volume.id) or _run_for_volume(db, project_id, volume)
    _ensure_volume_run_can_resume(run)
    window = AuthorGuidedVolumeService().ensure_window(db, db.get(Project, project_id), volume, author_note=payload.author_note if payload else None)
    db.commit(); return {"volume": _volume_payload(volume), "window": _window_payload(window)}


@router.post("/projects/{project_id}/volumes/{volume_id}/extend")
def extend_volume(project_id: str, volume_id: str, payload: VolumeContinuePayload | None = None, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    _require_volume_automation_control_returned(db, project_id)
    _ensure_auto_cross_volume_uses_original_run(volume)
    if volume.status == VolumeContractStatus.SEALED: raise HTTPException(status_code=409, detail={"code": "VOLUME_SEALED"})
    _apply_token_budget_increase(db, _wake_volume_run(db, project_id, volume.id), payload)
    run = _resume_volume_run(db, project_id, volume.id)
    _ensure_volume_run_can_resume(run)
    volume.status = VolumeContractStatus.EXTENDING
    window = AuthorGuidedVolumeService().ensure_window(db, db.get(Project, project_id), volume, author_note=payload.author_note if payload else None, size=payload.window_size if payload else None)
    db.commit(); return {"volume": _volume_payload(volume), "window": _window_payload(window), "extended": True}


@router.post("/projects/{project_id}/volumes/{volume_id}/pause")
def pause_volume(project_id: str, volume_id: str, payload: VolumeActionPayload, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    run = _wake_volume_run(db, project_id, volume.id)
    if run and run.status in {AutoDirectorRunStatus.CREATED, AutoDirectorRunStatus.RUNNING}:
        revoke_claim(run)
        context = dict(run.context or {})
        if run.current_stage != AutoDirectorStage.PAUSED:
            context["resume_stage"] = _enum(run.current_stage)
        context["stop_requested"] = True
        run.context = context
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.pause_reason = payload.reason or "AUTHOR_PAUSED"
        run.next_action = "作者已暂停当前卷；继续时将从已保存的检查点恢复。"
        window = db.get(ChapterPlanningWindow, context.get("window_id")) if context.get("window_id") else None
        if window and window.project_id == project_id and window.volume_id == volume.id and window.status == ChapterWindowStatus.ACTIVE:
            window.status = ChapterWindowStatus.PLANNING
            window.author_note = payload.reason or window.author_note
    db.commit()
    return {"volume": _volume_payload(volume), "paused": bool(run and run.status == AutoDirectorRunStatus.PAUSED), "reason": payload.reason, "run": _run_payload(db, run) if run else None}


@router.post("/projects/{project_id}/volumes/{volume_id}/seal")
def seal_volume(project_id: str, volume_id: str, payload: VolumeActionPayload, db: Session = Depends(get_db)):
    try:
        volume = AuthorGuidedVolumeService().seal(db, _volume_or_404(db, project_id, volume_id), payload.author_confirmed)
        db.commit(); return {"volume": _volume_payload(volume), "snapshot_id": volume.sealed_snapshot_id}
    except AuthorGuidedVolumeError as exc:
        db.rollback(); raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@router.post("/projects/{project_id}/volumes/{volume_id}/unseal")
def unseal_volume(project_id: str, volume_id: str, payload: VolumeActionPayload, db: Session = Depends(get_db)):
    try:
        volume = AuthorGuidedVolumeService().unseal(db, _volume_or_404(db, project_id, volume_id), payload.reason or "作者解封")
        db.commit(); return {"volume": _volume_payload(volume), "audit": True}
    except AuthorGuidedVolumeError as exc:
        db.rollback(); raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


def _current_snapshot(db: Session, volume: VolumeContract) -> VolumeContinuitySnapshot | None:
    if volume.sealed_snapshot_id:
        snapshot = db.get(VolumeContinuitySnapshot, volume.sealed_snapshot_id)
        if snapshot and snapshot.project_id == volume.project_id and snapshot.volume_id == volume.id:
            return snapshot
    return db.scalar(select(VolumeContinuitySnapshot).where(
        VolumeContinuitySnapshot.project_id == volume.project_id,
        VolumeContinuitySnapshot.volume_id == volume.id,
    ).order_by(VolumeContinuitySnapshot.snapshot_version.desc(), VolumeContinuitySnapshot.id.desc()).limit(1))


@router.get("/projects/{project_id}/volumes/{volume_id}/snapshot")
def get_volume_snapshot(project_id: str, volume_id: str, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id); snapshot = _current_snapshot(db, volume)
    if not snapshot: raise HTTPException(status_code=404, detail="Volume snapshot not found")
    return {key: getattr(snapshot, key) for key in ("id", "project_id", "book_contract_id", "volume_id", "snapshot_version", "summary", "confirmed_facts", "character_states", "relationship_changes", "timeline_end", "location_states", "item_states", "active_threads", "unresolved_foreshadowings", "paid_off_foreshadowings", "forbidden_future_reveals", "next_volume_hooks", "source_fingerprint")}


@router.get("/projects/{project_id}/volumes/{volume_id}/continuity")
def get_volume_continuity(project_id: str, volume_id: str, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id); snapshot = _current_snapshot(db, volume)
    return {"volume": _volume_payload(volume), "snapshot": {key: getattr(snapshot, key) for key in ("id", "snapshot_version", "summary", "confirmed_facts", "character_states", "relationship_changes", "timeline_end", "location_states", "item_states", "active_threads", "unresolved_foreshadowings", "paid_off_foreshadowings", "forbidden_future_reveals", "next_volume_hooks", "source_fingerprint")} if snapshot else None}


@router.get("/projects/{project_id}/foreshadowings")
def list_foreshadowings(project_id: str, db: Session = Depends(get_db)):
    require_project(db, project_id)
    return [{"id": item.id, "foreshadow_ref": item.foreshadow_ref, "title": item.title, "description": item.description, "source_volume_id": item.source_volume_id, "source_chapter_id": item.source_chapter_id, "status": _enum(item.status), "earliest_payoff_volume": item.earliest_payoff_volume, "target_payoff_volume": item.target_payoff_volume, "allowed_reveal_level": item.allowed_reveal_level, "related_character_ids": item.related_character_ids, "related_fact_ids": item.related_fact_ids, "aliases": item.aliases} for item in db.scalars(select(ForeshadowingLedger).where(ForeshadowingLedger.project_id == project_id).order_by(ForeshadowingLedger.created_at)).all()]


@router.post("/projects/{project_id}/volumes/{volume_id}/foreshadowings")
def seed_foreshadowing(project_id: str, volume_id: str, payload: dict, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    ref = str(payload.get("foreshadow_ref") or "").strip(); title = str(payload.get("title") or "").strip()
    if not ref or not title: raise HTTPException(status_code=422, detail={"code": "FORESHADOW_REF_AND_TITLE_REQUIRED"})
    existing = db.scalar(select(ForeshadowingLedger).where(ForeshadowingLedger.project_id == project_id, ForeshadowingLedger.foreshadow_ref == ref))
    if existing: return {"id": existing.id, "status": _enum(existing.status), "idempotent": True}
    item = ForeshadowingLedger(project_id=project_id, foreshadow_ref=ref, title=title, description=payload.get("description"), source_volume_id=volume.id, status=ForeshadowingStatus.SEEDED, earliest_payoff_volume=payload.get("earliest_payoff_volume"), target_payoff_volume=payload.get("target_payoff_volume"), allowed_reveal_level=payload.get("allowed_reveal_level"), related_character_ids=payload.get("related_character_ids") or [], related_fact_ids=payload.get("related_fact_ids") or [], aliases=payload.get("aliases") or [], fingerprint=str(payload.get("fingerprint") or ref))
    db.add(item); db.commit(); return {"id": item.id, "status": _enum(item.status), "foreshadow_ref": item.foreshadow_ref}


@router.post("/projects/{project_id}/foreshadowings/{foreshadow_id}/status")
def update_foreshadowing_status(project_id: str, foreshadow_id: str, payload: dict, db: Session = Depends(get_db)):
    require_project(db, project_id)
    item = db.get(ForeshadowingLedger, foreshadow_id)
    if not item or item.project_id != project_id:
        raise HTTPException(status_code=404, detail="Foreshadowing not found")
    try:
        next_status = ForeshadowingStatus(str(payload.get("status") or "").upper())
        AuthorGuidedVolumeService().update_foreshadowing(db, item, next_status, volume_id=payload.get("volume_id"), chapter_id=payload.get("chapter_id"))
        db.commit()
        return {"id": item.id, "status": _enum(item.status), "fingerprint": item.fingerprint}
    except (ValueError, AuthorGuidedVolumeError) as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail={"code": getattr(exc, "code", "FORESHADOWING_STATUS_INVALID"), "message": str(exc)}) from exc


@router.post("/projects/{project_id}/volumes/{volume_id}/guidance")
def add_guidance(project_id: str, volume_id: str, payload: AuthorGuidancePayload, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    if volume.status == VolumeContractStatus.SEALED: raise HTTPException(status_code=409, detail={"code": "VOLUME_SEALED"})
    guidance = AuthorGuidedVolumeService().record_guidance(db, volume, payload.model_dump())
    run = _wake_volume_run(db, project_id, volume.id)
    continuation_guidance_applied = False
    if (
        run
        and run.status in {AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED, AutoDirectorRunStatus.PAUSED}
        and run.pause_reason == "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        and str(payload.affected_scope or "WINDOW").upper() in {"WINDOW", "CHAPTER"}
    ):
        context = dict(run.context or {})
        chapter_number = int(context.get("current_chapter_number") or 0)
        if chapter_number:
            context["chapter_continuation_guidance"] = payload.author_note
            context["chapter_continuation_guidance_chapter"] = chapter_number
            run.context = context
            continuation_guidance_applied = True
    db.commit(); return {"id": guidance.id, "analysis": guidance.analysis, "requires_replan": guidance.requires_replan, "affected_scope": guidance.affected_scope, "status": guidance.status, "continuation_guidance_applied": continuation_guidance_applied}


@router.post("/projects/{project_id}/volumes/{volume_id}/characters", status_code=status.HTTP_201_CREATED)
def add_author_character(project_id: str, volume_id: str, payload: AuthorCharacterPayload, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    if volume.status == VolumeContractStatus.SEALED:
        raise HTTPException(status_code=409, detail={"code": "VOLUME_SEALED"})
    character, guidance = AuthorGuidedVolumeService().add_character(db, project_id, volume, payload.model_dump())
    db.commit()
    return {"character": {"id": character.id, "name": character.name, "profile": character.profile, "goals": character.goals, "narrative_relevance": character.narrative_relevance}, "guidance": {"id": guidance.id, "analysis": guidance.analysis, "requires_replan": guidance.requires_replan}}


@router.patch("/projects/{project_id}/volumes/{volume_id}/contract")
def update_volume_contract(project_id: str, volume_id: str, payload: VolumeContractUpdatePayload, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    try:
        guidance = AuthorGuidedVolumeService().update_volume_contract(db, volume, payload.model_dump(exclude_none=True))
        db.commit()
        return {"volume": _volume_payload(volume), "guidance": {"id": guidance.id, "analysis": guidance.analysis, "requires_replan": guidance.requires_replan}}
    except AuthorGuidedVolumeError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@router.post("/projects/{project_id}/volumes/{volume_id}/plot-direction")
def update_plot_direction(project_id: str, volume_id: str, payload: PlotDirectionPayload, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id)
    contract = db.get(BookContract, volume.book_contract_id)
    if not contract:
        raise HTTPException(status_code=409, detail={"code": "BOOK_CONTRACT_MISSING"})
    try:
        guidance = AuthorGuidedVolumeService().update_plot_direction(db, contract, volume, payload.model_dump())
        db.commit()
        return {"guidance_id": guidance.id, "contract": _contract_payload(contract), "analysis": guidance.analysis, "requires_replan": guidance.requires_replan}
    except AuthorGuidedVolumeError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@router.get("/projects/{project_id}/volumes/{volume_id}/completion-proposal")
def completion_proposal(project_id: str, volume_id: str, db: Session = Depends(get_db)):
    volume = _volume_or_404(db, project_id, volume_id); contract = db.get(BookContract, volume.book_contract_id)
    if not contract: raise HTTPException(status_code=409, detail={"code": "BOOK_CONTRACT_MISSING"})
    proposal = AuthorGuidedVolumeService().completion_proposal(db, contract, volume); db.commit()
    main_conflict_status = dict(proposal.main_conflict_status or {})
    main_conflict_status.pop("_validation", None)
    return {"id": proposal.id, "status": _enum(proposal.status), "reason": proposal.reason, "unresolved_threads": proposal.unresolved_threads, "unresolved_foreshadowings": proposal.unresolved_foreshadowings, "protagonist_arc_status": proposal.protagonist_arc_status, "main_conflict_status": main_conflict_status, "ending_requirements": proposal.ending_requirements, "evidence_chapter_ids": proposal.evidence_chapter_ids}


@router.post("/projects/{project_id}/completion-proposals/{proposal_id}/confirm")
def confirm_completion(project_id: str, proposal_id: str, payload: VolumeActionPayload, db: Session = Depends(get_db)):
    require_project(db, project_id); proposal = db.get(BookCompletionProposal, proposal_id)
    if not proposal or proposal.project_id != project_id: raise HTTPException(status_code=404, detail="Completion proposal not found")
    if not payload.author_confirmed or proposal.status != BookCompletionProposalStatus.PROPOSED: raise HTTPException(status_code=409, detail={"code": "AUTHOR_CONFIRMATION_REQUIRED"})
    contract = db.get(BookContract, proposal.book_contract_id) if proposal.book_contract_id else None
    if not contract:
        raise HTTPException(status_code=409, detail={"code": "BOOK_CONTRACT_MISSING"})
    if not AuthorGuidedVolumeService().completion_proposal_is_current(db, contract, proposal):
        raise HTTPException(status_code=409, detail={"code": "COMPLETION_PROPOSAL_STALE"})
    allow_auto_complete = bool((contract.length_policy or {}).get("allow_auto_complete", False))
    if not allow_auto_complete:
        proposal.status = BookCompletionProposalStatus.AUTHOR_CONFIRMED
        db.commit()
        return {"id": proposal.id, "status": _enum(proposal.status), "book_completed": False, "next_action": "作者已确认完结建议；系统保持开放，未启用自动完结。"}
    proposal.status = BookCompletionProposalStatus.COMPLETED
    contract.status = "COMPLETED"
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.run_mode == "AUTHOR_GUIDED_VOLUME", AutoDirectorRun.context["book_contract_id"].as_string() == contract.id).order_by(AutoDirectorRun.updated_at.desc()))
    if run:
        run.status = AutoDirectorRunStatus.COMPLETED
        run.current_stage = AutoDirectorStage.BOOK_COMPLETED
        run.pause_reason = None
        run.next_action = "作者已确认，书籍已按合同条件完成。"
        run.completed_at = datetime.utcnow()
    db.commit()
    return {"id": proposal.id, "status": _enum(proposal.status), "book_completed": True, "next_action": "书籍已按作者配置完成。"}
