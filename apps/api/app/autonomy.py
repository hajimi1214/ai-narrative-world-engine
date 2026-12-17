"""Bounded orchestration of the frozen Director -> Performance -> Commit pipeline."""
from __future__ import annotations

from datetime import datetime
from enum import Enum
from decimal import Decimal
import json
from pathlib import Path
import traceback
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from .character_mind import CharacterDecisionConstraintChecker
from .director import DirectorCandidateEngine, DirectorConstraintChecker, DirectorContextBuilder, DirectorProposalFactory, StoryGravityContextBuilder, StoryGravityEngine
from .models import (AutonomousRunStatus, AutonomousStepStatus, AutonomousWorldRun, AutonomousWorldStep, CharacterDecision, CharacterDecisionStatus, DecisionType, DirectorDecisionLog, ExecutionStage, ExecutionStatus, PerformanceMode, PerformanceStatus, ProposalStatus, Project, RecoveryCandidate, Scene, SceneProposal, ScenePerformance, ScenePerformanceTurn, ResolverMode, StateDeltaBatch, StateDeltaItem, WorldResolution)
from .performance import TurnScheduler
from .scene_commit import SceneCommitService
from .chapter_world_branch import ChapterWorldBranchService
from .versioning import WorldSnapshotBuilder
from .retcon_apply import RetconPendingReplayGuard
from .world_resolution import (
    AUTHOR_ACCEPTED_UNRESOLVED_MARKER,
    AUTHOR_ACCEPTED_UNRESOLVED_MODE,
    AUTHOR_ACCEPTED_UNRESOLVED_REASON,
    WorldResolutionContextBuilder,
    is_author_accepted_unresolved_noop,
)
from .author_recovery import LostRunClaim
from .state_delta import StateDeltaCandidateBuilder
from .state_delta_validation import StateDeltaValidator
from .execution_trace import ExecutionTraceRecorder, stable_fingerprint
from .model_router import ModelRouter
from .settings import get_settings
from .ai.factory import get_model_provider
from .runtime import PerformanceRuntimeService, RuntimeFailure, WorldResolutionRuntimeService, persisted_turns
from .planning import chapter_task_context, event_match, task_event_specs, normalize_event_text, next_chapter_task_context


def _safe_exception_detail(exc: Exception) -> dict[str, Any]:
    frames = traceback.extract_tb(exc.__traceback__)[-8:]
    return {
        "message": str(exc)[:500],
        "exception_type": type(exc).__name__,
        "frames": [
            {"file": Path(frame.filename).name, "function": frame.name, "line": frame.lineno}
            for frame in frames
        ],
    }


class AutonomousWorldLoopService:
    terminal = {AutonomousRunStatus.COMPLETED, AutonomousRunStatus.FAILED, AutonomousRunStatus.CANCELLED, AutonomousRunStatus.BLOCKED}
    runnable_pause_reasons = {"QUIESCENT", "TURN_LIMIT", "INSUFFICIENT_ACTIVE_PARTICIPANTS"}
    default_stagnation_limit = 3
    failure_injector = None

    @staticmethod
    def _activate_chapter_branch(db: Session, run: AutonomousWorldRun):
        branch_id = (run.config or {}).get("chapter_world_branch_id")
        if not branch_id:
            return None
        from .models import AutoDirectorRun, ChapterWorldBranch
        branch = db.scalar(select(ChapterWorldBranch).where(
            ChapterWorldBranch.id == branch_id,
        ).execution_options(populate_existing=True))
        if not branch or branch.project_id != run.project_id:
            raise ValueError("CHAPTER_WORLD_BRANCH_NOT_FOUND")
        parent_run_id = (run.config or {}).get("auto_director_run_id")
        if (
            not parent_run_id
            or branch.run_id != parent_run_id
            or not db.info.get("author_progression_guard")
            or db.scalar(select(AutoDirectorRun.project_id).where(
                AutoDirectorRun.id == parent_run_id,
            )) != run.project_id
        ):
            raise ValueError("CHAPTER_WORLD_BRANCH_SCOPE_MISMATCH")
        ChapterWorldBranchService().activate(db, branch)
        return branch

    @staticmethod
    def _scene_beat_actor_evidence(
        db: Session,
        performances: list[ScenePerformance],
        turns: list[ScenePerformanceTurn],
    ) -> set[tuple[str, str]]:
        proposal_ids = {
            item.scene_proposal_id for item in performances if item.scene_proposal_id
        }
        proposals = db.scalars(
            select(SceneProposal).where(SceneProposal.id.in_(proposal_ids))
        ).all() if proposal_ids else []
        proposal_by_id = {item.id: item for item in proposals}
        performance_by_id = {item.id: item for item in performances}
        evidence: set[tuple[str, str]] = set()
        for turn in turns:
            performance = performance_by_id.get(turn.performance_id)
            proposal = proposal_by_id.get(performance.scene_proposal_id) if performance else None
            if (
                not performance
                or not proposal
                or proposal.project_id != performance.project_id
                or turn.project_id != performance.project_id
                or turn.actor_character_id not in (proposal.participants or [])
                or turn.actor_character_id not in (performance.participant_order or [])
            ):
                continue
            for reference in turn.scene_beat_refs or []:
                if isinstance(reference, str) and reference:
                    evidence.add((reference, turn.actor_character_id))
        return evidence

    @staticmethod
    def _focus_uncovered_scene_beats(
        task: dict[str, Any],
        completed_refs: set[str],
        completed_actor_refs: set[tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        specs = task_event_specs(task, "scene_beats")
        if not specs:
            return task

        completed_actor_refs = completed_actor_refs or set()

        def covered(spec: dict[str, Any]) -> bool:
            references = [
                reference
                for reference in (spec.get("event_ref"), spec.get("label"), *(spec.get("aliases") or []))
                if isinstance(reference, str) and reference
            ]
            actor_ref = spec.get("responsible_actor_ref")
            if "responsible_actor_ref" in spec:
                return isinstance(actor_ref, str) and any(
                    (reference, actor_ref) in completed_actor_refs for reference in references
                )
            return any(reference in completed_refs for reference in references)

        uncovered = [
            spec for spec in specs
            if not covered(spec)
        ]
        focused_specs = uncovered
        responsible_actors = [
            spec.get("responsible_actor_ref")
            for spec in uncovered
            if isinstance(spec.get("responsible_actor_ref"), str)
            and spec.get("responsible_actor_ref")
        ]
        if responsible_actors:
            # Keep participant scheduling local to one explicit beat owner.
            focused_specs = [
                spec for spec in uncovered
                if spec.get("responsible_actor_ref") == responsible_actors[0]
            ]
        focused = dict(task)
        has_actor_contract = any("responsible_actor_ref" in spec for spec in specs)
        if has_actor_contract:
            focused["event_contracts"] = {
                **(task.get("event_contracts") or {}),
                "scene_beats": specs,
            }
        focused["scene_beats"] = [spec.get("label") or spec.get("event_ref") for spec in focused_specs]
        focused["focus_scene_beat_refs"] = [
            str(reference)
            for spec in focused_specs
            for reference in (spec.get("event_ref"), spec.get("label"), *(spec.get("aliases") or []))
            if isinstance(reference, str) and reference
        ]
        if has_actor_contract:
            focused["focus_scene_beat_actor_refs"] = responsible_actors[:1]
        else:
            focused.pop("focus_scene_beat_actor_refs", None)
        return focused

    @staticmethod
    def _validate_chapter_task(
        db: Session,
        performance: ScenePerformance,
        proposal: SceneProposal,
        *,
        prior_performance_ids: list[str] | None = None,
        require_complete: bool = True,
    ) -> tuple[bool, dict[str, Any]]:
        task = (proposal.entry_state or {}).get("planning_task") or {}
        if not task:
            return True, {"status": "NOT_APPLICABLE"}
        aggregate_chapter = prior_performance_ids is not None
        if aggregate_chapter:
            performance_ids = list(dict.fromkeys([*prior_performance_ids, performance.id]))
            performances = db.scalars(select(ScenePerformance).where(
                ScenePerformance.id.in_(performance_ids),
                ScenePerformance.project_id == performance.project_id,
            ).order_by(ScenePerformance.created_at, ScenePerformance.id)).all()
            ordered_performance_ids = [item.id for item in performances]
            turns = db.scalars(select(ScenePerformanceTurn).where(
                ScenePerformanceTurn.performance_id.in_(ordered_performance_ids),
            ).order_by(ScenePerformanceTurn.created_at, ScenePerformanceTurn.sequence, ScenePerformanceTurn.id)).all() if ordered_performance_ids else []
        else:
            ordered_performance_ids = [performance.id]
            performances = [performance]
            turns = db.scalars(select(ScenePerformanceTurn).where(
                ScenePerformanceTurn.performance_id == performance.id,
            ).order_by(ScenePerformanceTurn.sequence)).all()
        evidence_text = [
            (turn.observable_action or "") + "\n" + (turn.spoken_content or "")
            for turn in turns
        ]
        pov_id = task.get("pov_character_ref")
        turn_by_id = {turn.id: turn for turn in turns} if aggregate_chapter else {}
        if turns and aggregate_chapter:
            resolutions = db.scalars(select(WorldResolution).where(
                WorldResolution.performance_turn_id.in_([turn.id for turn in turns]),
                WorldResolution.status == "VALID",
            ).order_by(WorldResolution.created_at, WorldResolution.id)).all()
            for resolution in resolutions:
                turn = turn_by_id.get(resolution.performance_turn_id)
                if not turn:
                    continue
                recipients = set(resolution.recipient_character_ids or [])
                if resolution.public_observation and (
                    not pov_id or pov_id in recipients
                ):
                    evidence_text.append(resolution.public_observation)
                if resolution.actor_observation and (
                    not pov_id or (turn.actor_character_id == pov_id and pov_id in recipients)
                ):
                    evidence_text.append(resolution.actor_observation)
        text = "\n".join(evidence_text)
        beat_refs = {str(ref) for turn in turns for ref in (turn.scene_beat_refs or [])}
        scene_beat_specs = task_event_specs(task, "scene_beats")
        has_beat_actor_contract = any("responsible_actor_ref" in spec for spec in scene_beat_specs)
        beat_actor_refs = AutonomousWorldLoopService._scene_beat_actor_evidence(
            db, performances, turns,
        ) if has_beat_actor_contract else set()
        matched_by: dict[str, str] = {}
        missing = []
        for spec in task_event_specs(task, "must_events"):
            matched = event_match(spec, beat_refs, text)
            if matched: matched_by[spec["event_ref"]] = matched
            else: missing.append(spec["label"])
        forbidden = []
        for spec in task_event_specs(task, "forbidden_events"):
            matched = event_match(spec, beat_refs, text)
            if matched: forbidden.append(spec["label"]); matched_by[spec["event_ref"]] = matched
        uncovered_beats = []
        uncovered_scene_beat_actors = []
        for spec in scene_beat_specs:
            responsible_actor_ref = spec.get("responsible_actor_ref")
            if "responsible_actor_ref" in spec:
                references = {
                    reference
                    for reference in (spec.get("event_ref"), spec.get("label"), *(spec.get("aliases") or []))
                    if isinstance(reference, str) and reference
                }
                matched = (
                    "ACTOR_SCENE_BEAT_REF"
                    if isinstance(responsible_actor_ref, str) and any(
                        (reference, responsible_actor_ref) in beat_actor_refs for reference in references
                    )
                    else None
                )
                if not matched:
                    uncovered_scene_beat_actors.append({
                        "event_ref": spec["event_ref"],
                        "responsible_actor_ref": responsible_actor_ref,
                    })
            else:
                matched = event_match(spec, beat_refs, text)
            if matched: matched_by[spec["event_ref"]] = matched
            else: uncovered_beats.append(spec["label"])
        required_actor_missing = bool(uncovered_scene_beat_actors)
        complete = not missing and not uncovered_beats and not required_actor_missing
        status = "BLOCKED" if forbidden else "PASS" if complete else "IN_PROGRESS"
        report = {
            "status": status,
            "chapter_complete": require_complete and not required_actor_missing,
            "performance_ids": ordered_performance_ids,
            "matched_by": matched_by,
            "missing_must_events": missing,
            "forbidden_events": forbidden,
            "uncovered_scene_beats": uncovered_beats,
            "task_fingerprint": (proposal.expected_progress or {}).get("task_fingerprint"),
        }
        if has_beat_actor_contract:
            report["uncovered_scene_beat_actors"] = uncovered_scene_beat_actors
        # Keep ordinary chapter requirements in progress for Writer and review.
        # Explicit beat actors are also checked at the final chapter boundary,
        # because prose or another character's beat ref cannot prove that role's action.
        final_actor_contract_failed = require_complete and required_actor_missing
        return not forbidden and not final_actor_contract_failed, report

    @staticmethod
    def _author_accepts_unresolved_noop(db, runtime_run, turn, resolution) -> bool:
        """Match a one-chapter author opt-in to this exact branch resolution."""
        if not turn or not resolution:
            return False
        from .chapter_world_branch import ChapterWorldBranchService
        from .models import AutoDirectorRun, AutoDirectorRunStatus, ChapterWorldBranch

        config = runtime_run.config or {}
        parent_run_id = config.get("auto_director_run_id")
        chapter_number = config.get("chapter_number")
        plan_id = config.get("plan_id")
        branch_id = config.get("chapter_world_branch_id")
        if not parent_run_id or not chapter_number or not plan_id or not branch_id:
            return False
        parent_run = db.get(AutoDirectorRun, parent_run_id)
        policy = (parent_run.context or {}).get("author_unresolved_world_resolution_policy") if parent_run else None
        branch = db.get(ChapterWorldBranch, branch_id)
        active_branch = ChapterWorldBranchService.active(db)
        exact_author_guided_confirmation = (
            parent_run is not None
            and parent_run.run_mode == "AUTHOR_GUIDED_VOLUME"
            and ChapterWorldBranchService().has_confirmed_world_resolution_context(
                branch,
                resolution.performance_id,
                turn.id,
            )
        )
        if (
            not parent_run
            or parent_run.status != AutoDirectorRunStatus.RUNNING
            or parent_run.project_id != runtime_run.project_id
            or parent_run.run_mode not in {"AUTHOR_GUIDED_VOLUME", "FULL_AUTO"}
            or not isinstance(policy, dict)
            or policy.get("mode") != AUTHOR_ACCEPTED_UNRESOLVED_MODE
            or policy.get("reason_code") != AUTHOR_ACCEPTED_UNRESOLVED_REASON
            or policy.get("chapter_number") != chapter_number
            or policy.get("plan_id") != plan_id
            or policy.get("branch_id") != branch_id
            or (
                parent_run.run_mode == "AUTHOR_GUIDED_VOLUME"
                and (
                    policy.get("autonomous_run_id") != runtime_run.id
                    or policy.get("performance_id") != resolution.performance_id
                    or policy.get("performance_turn_id") != turn.id
                    or turn.performance_id != resolution.performance_id
                    or not exact_author_guided_confirmation
                )
            )
            or not branch
            or branch.run_id != parent_run.id
            or branch.project_id != runtime_run.project_id
            or branch.chapter_number != chapter_number
            or not active_branch
            or active_branch.id != branch.id
        ):
            return False
        if (
            getattr(resolution.status, "value", resolution.status) != "UNRESOLVED"
            or not (resolution.missing_information or [])
            or resolution.objective_facts
            or resolution.state_effects
        ):
            return False
        turn.validation_result = {
            **(turn.validation_result or {}),
            AUTHOR_ACCEPTED_UNRESOLVED_MARKER: {
                "authorized": True,
                "auto_director_run_id": parent_run.id,
                "plan_id": plan_id,
                "chapter_number": chapter_number,
                "branch_id": branch.id,
                "performance_id": resolution.performance_id,
                "performance_turn_id": turn.id,
                "resolution_id": resolution.id,
                "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
                "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
            },
        }
        return is_author_accepted_unresolved_noop(turn, resolution)

    def _fingerprint(self, db: Session, project_id: str) -> tuple[int, str]:
        sequence = db.scalar(select(func.max(Scene.sequence)).where(Scene.project_id == project_id, Scene.history_status == "ACTIVE")) or 0
        payload, _ = WorldSnapshotBuilder().build(db, project_id)
        return sequence, stable_fingerprint(self._canonical(payload), "world-snapshot-v1")

    def _history_fingerprint(self, db: Session, project_id: str) -> str:
        # DirectorContext's gravity fingerprint is the existing structured,
        # current-history authority; summaries and writer text are not inputs.
        return DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"]

    @staticmethod
    def _canonical(value: Any) -> Any:
        if isinstance(value, Enum):
            return value.value
        if isinstance(value, datetime):
            return value.isoformat()
        if isinstance(value, dict):
            return {str(key): AutonomousWorldLoopService._canonical(item) for key, item in sorted(value.items(), key=lambda item: str(item[0]))}
        if isinstance(value, list):
            return [AutonomousWorldLoopService._canonical(item) for item in value]
        if isinstance(value, tuple):
            return [AutonomousWorldLoopService._canonical(item) for item in value]
        if isinstance(value, bool) or isinstance(value, str) or value is None:
            return value
        if isinstance(value, (int, float, Decimal)):
            normalized = Decimal(str(value)).normalize()
            return format(normalized, "f")
        return str(value)

    def _run_fingerprint(self, run: AutonomousWorldRun, steps: list[AutonomousWorldStep] | None = None) -> str:
        return stable_fingerprint({
            "project_id": run.project_id,
            "config": run.config or {},
            "scene_budget": run.scene_budget,
            "max_turns_per_scene": run.max_turns_per_scene,
            "performance_mode": getattr(run.performance_mode, "value", run.performance_mode),
            "resolver_mode": getattr(run.resolver_mode, "value", run.resolver_mode),
            "start_sequence": run.start_sequence,
            "last_committed_sequence": run.last_committed_sequence,
            "current_world_fingerprint": run.current_world_fingerprint,
            "current_history_fingerprint": run.current_history_fingerprint,
            "status": getattr(run.status, "value", run.status),
            "steps": [{"ordinal": step.ordinal, "candidate_key": step.candidate_key, "output": step.step_output_fingerprint} for step in (steps or []) if getattr(step.status, "value", step.status) == "COMMITTED"],
        }, "autonomous-run-v1")

    def _refresh_run_fingerprint(self, db: Session, run: AutonomousWorldRun) -> None:
        steps = db.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
        run.autonomous_run_fingerprint = self._run_fingerprint(run, steps)

    def create_run(self, db: Session, project_id: str, *, scene_budget: int, max_turns_per_scene: int = 6, performance_mode: str = "HEURISTIC", resolver_mode: str = "HEURISTIC", config: dict[str, Any] | None = None, client_request_id: str | None = None) -> AutonomousWorldRun:
        if scene_budget <= 0 or max_turns_per_scene <= 0:
            raise ValueError("INVALID_AUTONOMY_BUDGET")
        project = db.scalar(select(Project).where(Project.id == project_id).with_for_update())
        if not project:
            raise LookupError("PROJECT_NOT_FOUND")
        RetconPendingReplayGuard().assert_progression_allowed(db, project_id)
        if client_request_id:
            prior = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.project_id == project_id, AutonomousWorldRun.client_request_id == client_request_id).order_by(AutonomousWorldRun.created_at.desc(), AutonomousWorldRun.id.desc()))
            if prior:
                if (prior.scene_budget, prior.max_turns_per_scene, getattr(prior.performance_mode, "value", prior.performance_mode), getattr(prior.resolver_mode, "value", prior.resolver_mode), prior.config or {}) != (scene_budget, max_turns_per_scene, performance_mode, resolver_mode, config or {}):
                    raise ValueError("AUTONOMY_REQUEST_MISMATCH")
                return prior
        if db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.project_id == project_id, AutonomousWorldRun.active.is_(True))):
            raise ValueError("AUTONOMY_RUN_ACTIVE")
        sequence, fingerprint = self._fingerprint(db, project_id)
        history = self._history_fingerprint(db, project_id)
        run = AutonomousWorldRun(project_id=project_id, status=AutonomousRunStatus.CREATED, active=True, scene_budget=scene_budget, max_turns_per_scene=max_turns_per_scene, performance_mode=PerformanceMode(performance_mode), resolver_mode=ResolverMode(resolver_mode), start_sequence=sequence, start_world_fingerprint=fingerprint, current_world_fingerprint=fingerprint, start_history_fingerprint=history, current_history_fingerprint=history, autonomous_run_fingerprint="", config=config or {}, client_request_id=client_request_id)
        db.add(run); db.flush()
        self._refresh_run_fingerprint(db, run)
        return run

    def pause(self, db: Session, run_id: str, reason: str = "PAUSED") -> AutonomousWorldRun:
        run = self._progression_run(db, run_id)
        if run.status in self.terminal: raise ValueError("AUTONOMY_RUN_NOT_PAUSABLE")
        run.status = AutonomousRunStatus.PAUSED; run.stop_reason = reason; run.active = True; self._refresh_run_fingerprint(db, run); db.flush(); return run

    def resume(self, db: Session, run_id: str) -> AutonomousWorldRun:
        run = self._progression_run(db, run_id)
        self._activate_chapter_branch(db, run)
        if run.status in self.terminal: raise ValueError("AUTONOMY_RUN_NOT_RESUMABLE")
        RetconPendingReplayGuard().assert_progression_allowed(db, run.project_id)
        sequence, fingerprint = self._fingerprint(db, run.project_id)
        history = self._history_fingerprint(db, run.project_id)
        expected_sequence = run.last_committed_sequence if run.last_committed_sequence is not None else run.start_sequence
        if fingerprint != run.current_world_fingerprint or history != run.current_history_fingerprint or sequence != expected_sequence:
            run.status = AutonomousRunStatus.BLOCKED; run.stop_reason = "AUTONOMY_BASELINE_CHANGED"; run.active = False; self._refresh_run_fingerprint(db, run); raise ValueError("AUTONOMY_BASELINE_CHANGED")
        run.status = AutonomousRunStatus.RUNNING; run.stop_reason = None; run.last_error_code = None; run.started_at = run.started_at or datetime.utcnow(); self._refresh_run_fingerprint(db, run); db.flush(); return run

    def cancel(self, db: Session, run_id: str) -> AutonomousWorldRun:
        run = self._progression_run(db, run_id)
        if run.status == AutonomousRunStatus.BLOCKED:
            # Normalize legacy rows that predate the terminal-active invariant.
            run.active = False; run.completed_at = run.completed_at or datetime.utcnow(); self._refresh_run_fingerprint(db, run); db.flush(); return run
        if run.status in self.terminal: return run
        run.status = AutonomousRunStatus.CANCELLED; run.active = False; run.stop_reason = "CANCELLED"; run.completed_at = datetime.utcnow(); self._refresh_run_fingerprint(db, run); db.flush(); return run

    def get_status(self, db: Session, run_id: str) -> dict[str, Any]:
        run = self._run(db, run_id)
        step = db.scalar(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal.desc()))
        return {"run": self.run_payload(run), "current_step": self.step_payload(step) if step else None}

    @staticmethod
    def _lock_project_for_progression(db: Session, project_id: str) -> None:
        from .auto_director_worker import AutoDirectorWorker

        with db.no_autoflush:
            project = db.scalar(select(Project.id).where(Project.id == project_id).with_for_update())
            if not project:
                raise LookupError("PROJECT_NOT_FOUND")
            # Column reads bypass stale identity-map values after a scene commit
            # or rollback and share the worker's explicit-control-return policy.
            if AutoDirectorWorker._project_requires_control_return(db, project_id):
                raise ValueError("AUTHOR_CONTROL_RETURN_REQUIRED")

    def advance(self, db: Session, run_id: str, *, max_scenes: int = 1, request_key: str = "default", request_offset: int = 0, usage_collector=None) -> dict[str, Any]:
        def commit_scene_transaction():
            usage_flush = db.info.get("author_scene_usage_flush")
            if usage_flush:
                usage_flush(db)
            fence = db.info.get("author_commit_fence")
            if fence:
                fence(db)
            db.commit()

        run = self._progression_run(db, run_id)
        progression_guard = db.info.get("author_progression_guard")
        if not progression_guard:
            project_id = run.project_id
            progression_guard = lambda session: self._lock_project_for_progression(session, project_id)
        if max_scenes < 1 or max_scenes > 20: raise ValueError("INVALID_ADVANCE_LIMIT")
        RetconPendingReplayGuard().assert_progression_allowed(db, run.project_id)
        steps: list[AutonomousWorldStep] = []
        any_existing = False
        for offset in range(request_offset, request_offset + max_scenes):
            # The previous scene transaction commits and releases its lock.
            # Re-read all request state for every offset, including retries.
            if progression_guard:
                progression_guard(db)
            run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run_id).with_for_update())
            if not run:
                raise LookupError("AUTONOMY_RUN_NOT_FOUND")
            if not progression_guard:
                db.scalar(select(Project).where(Project.id == run.project_id).with_for_update())
            step = db.scalar(select(AutonomousWorldStep).where(
                AutonomousWorldStep.run_id == run_id,
                AutonomousWorldStep.request_key == request_key,
                AutonomousWorldStep.request_offset == offset,
            ).with_for_update())
            if step is not None:
                any_existing = True
                if step.status in {AutonomousStepStatus.COMMITTED, AutonomousStepStatus.BLOCKED, AutonomousStepStatus.FAILED, AutonomousStepStatus.CANCELLED}:
                    steps.append(step)
                    if step.status != AutonomousStepStatus.COMMITTED:
                        break
                    commit_scene_transaction()
                    continue
                if step.status == AutonomousStepStatus.PAUSED:
                    if run.status != AutonomousRunStatus.RUNNING:
                        steps.append(step)
                        break
                    try:
                        step = self.continue_step(db, run, step, usage_collector=usage_collector)
                    except (LostRunClaim, OperationalError):
                        db.rollback()
                        raise
                    except Exception as exc:
                        db.rollback()
                        if progression_guard:
                            progression_guard(db)
                        failed_run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run_id).with_for_update())
                        if failed_run:
                            failed_run.status = AutonomousRunStatus.PAUSED
                            failed_run.active = True
                            failed_run.stop_reason = "AUTONOMY_SCENE_FAILED"
                            failed_run.last_error_code = str(exc)
                            failed_run.last_error_detail = _safe_exception_detail(exc)
                            self._refresh_run_fingerprint(db, failed_run)
                            commit_scene_transaction()
                        raise ValueError(f"AUTONOMY_SCENE_FAILED:{exc}") from exc
                    steps.append(step)
                    db.flush(); commit_scene_transaction()
                    if progression_guard:
                        progression_guard(db)
                    run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run_id).with_for_update())
                    if step.status != AutonomousStepStatus.COMMITTED or run.status != AutonomousRunStatus.RUNNING:
                        break
                    continue
            if step is None and any_existing and run.status != AutonomousRunStatus.RUNNING:
                # The original request already ended at a durable run boundary
                # (for example STAGNATION_GUARD). A retry returns its existing
                # prefix instead of treating the missing next offset as a new
                # progression error.
                break
            if run.status in self.terminal:
                # A clipped retry of a completed request returns its existing
                # offsets and stops at the first offset that never existed.
                if not steps:
                    raise ValueError(run.stop_reason or "AUTONOMY_RUN_NOT_RUNNING")
                break
            if run.status == AutonomousRunStatus.CREATED:
                run.status = AutonomousRunStatus.RUNNING; run.started_at = run.started_at or datetime.utcnow(); db.flush()
            if run.status != AutonomousRunStatus.RUNNING:
                raise ValueError(run.stop_reason or "AUTONOMY_RUN_NOT_RUNNING")
            if run.committed_scene_count >= run.scene_budget:
                break
            try:
                step = self.advance_one_scene(db, run, request_key, offset, usage_collector=usage_collector)
            except (LostRunClaim, OperationalError):
                db.rollback()
                raise
            except Exception as exc:
                # Earlier offsets were committed already.  Roll back only this
                # Scene's transaction, then durably record a resumable pause.
                db.rollback()
                if progression_guard:
                    progression_guard(db)
                failed_run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run_id).with_for_update())
                if failed_run:
                    failed_run.status = AutonomousRunStatus.PAUSED
                    failed_run.active = True
                    failed_run.stop_reason = "AUTONOMY_SCENE_FAILED"
                    failed_run.last_error_code = str(exc)
                    failed_run.last_error_detail = _safe_exception_detail(exc)
                    self._refresh_run_fingerprint(db, failed_run)
                    commit_scene_transaction()
                raise ValueError(f"AUTONOMY_SCENE_FAILED:{exc}") from exc
            steps.append(step)
            # Each scene is a durable unit. A later scene can fail without
            # rolling back an already committed scene.
            db.flush(); commit_scene_transaction()
            if progression_guard:
                progression_guard(db)
            run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run_id).with_for_update())
            if step.status != AutonomousStepStatus.COMMITTED or run.status != AutonomousRunStatus.RUNNING:
                break
        if run.committed_scene_count >= run.scene_budget and run.status == AutonomousRunStatus.RUNNING:
            run.status = AutonomousRunStatus.COMPLETED; run.active = False; run.stop_reason = "SCENE_BUDGET_REACHED"; run.completed_at = datetime.utcnow()
        self._refresh_run_fingerprint(db, run)
        db.flush()
        if run.status in self.terminal:
            commit_scene_transaction()
        return {"run": self.run_payload(run), "steps": [self.step_payload(step) for step in steps], "existing": any_existing}

    def continue_step(self, db: Session, run: AutonomousWorldRun, step: AutonomousWorldStep, *, usage_collector=None) -> AutonomousWorldStep:
        """Resume a paused step without regenerating proposal/performance."""
        run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run.id).with_for_update())
        branch = self._activate_chapter_branch(db, run)
        project = db.scalar(select(Project).where(Project.id == run.project_id).with_for_update())
        if not project or run.status != AutonomousRunStatus.RUNNING:
            raise ValueError("AUTONOMY_RUN_NOT_RUNNING")
        if not step.proposal_id or not step.performance_id:
            raise ValueError("AUTONOMY_STEP_ARTIFACT_MISSING")
        proposal, performance = db.get(SceneProposal, step.proposal_id), db.get(ScenePerformance, step.performance_id)
        if not proposal or not performance:
            raise ValueError("AUTONOMY_STEP_ARTIFACT_MISSING")
        if self._fingerprint(db, run.project_id)[1] != step.world_fingerprint_before and not step.scene_id:
            raise ValueError("AUTONOMY_BASELINE_CHANGED")
        current = DirectorContextBuilder().build(
            db,
            run.project_id,
            planning_task=(proposal.entry_state or {}).get("planning_task"),
        )
        if current["current_history_fingerprint"] != run.current_history_fingerprint:
            raise ValueError("AUTONOMY_BASELINE_CHANGED")
        # Recovery adoption appends runtime audit rows while preserving the
        # formal world/current history.  Keep the same proposal/performance,
        # but align their derived context token with that recovered runtime.
        proposal.context_fingerprint = current["fingerprint"]
        performance.proposal_context_fingerprint = current["fingerprint"]
        if not self._drive_performance(db, run, step, performance, proposal, usage_collector=usage_collector):
            return step
        task = (proposal.entry_state or {}).get("planning_task") or {}
        has_beat_actor_contract = any(
            "responsible_actor_ref" in spec
            for spec in task_event_specs(task, "scene_beats")
        )
        if branch or has_beat_actor_contract:
            if branch:
                prior_performance_ids = [
                    performance_id
                    for performance_id in (branch.performance_ids or [])
                    if performance_id != performance.id
                ]
            else:
                prior_performance_ids = db.scalars(select(AutonomousWorldStep.performance_id).join(
                    ScenePerformance, ScenePerformance.id == AutonomousWorldStep.performance_id,
                ).join(SceneProposal, SceneProposal.id == ScenePerformance.scene_proposal_id).where(
                    AutonomousWorldStep.run_id == run.id,
                    AutonomousWorldStep.project_id == run.project_id,
                    AutonomousWorldStep.status == AutonomousStepStatus.COMMITTED,
                    AutonomousWorldStep.performance_id.is_not(None),
                    AutonomousWorldStep.performance_id != performance.id,
                    ScenePerformance.project_id == run.project_id,
                    SceneProposal.project_id == run.project_id,
                    SceneProposal.entry_state["planning_task"]["chapter_plan_id"].as_string() == task.get("chapter_plan_id"),
                )).all()
            task_valid, task_report = self._validate_chapter_task(
                db,
                performance,
                proposal,
                prior_performance_ids=prior_performance_ids,
                require_complete=run.committed_scene_count + 1 >= run.scene_budget,
            )
            proposal.expected_progress = {
                **(proposal.expected_progress or {}),
                "forbidden_event_check": task_report,
                "task_validation": task_report,
            }
            if not task_valid:
                reason = (
                    "CHAPTER_FORBIDDEN_EVENT_DETECTED"
                    if task_report.get("forbidden_events")
                    else "CHAPTER_TASK_CONTRACT_FAILED"
                )
                return self._blocked(step, run, reason, stage="TASK_VALIDATION")
        performance_stop_reason = performance.stop_reason
        result = SceneCommitService().stage(db, run.project_id, performance.id) if branch else SceneCommitService().commit(db, run.project_id, performance.id)
        if self.failure_injector:
            self.failure_injector("AFTER_SCENE_COMMIT_BEFORE_STEP_FINALIZATION", run, step)
        _, after = self._fingerprint(db, run.project_id)
        scene_commit = getattr(result, "commit", None)
        checkpoint = getattr(result, "checkpoint", None)
        step.status = AutonomousStepStatus.COMMITTED; step.stage = "STAGED" if branch else "COMMITTED"; step.stop_reason = performance_stop_reason; step.scene_commit_id = scene_commit.id if scene_commit else None; step.scene_id = result.scene.id; step.checkpoint_id = checkpoint.id if checkpoint else None; step.scene_sequence_after = result.scene.sequence; step.world_fingerprint_after = after; step.turn_count = performance.turn_count; step.resolution_count = db.scalar(select(func.count(WorldResolution.id)).where(WorldResolution.performance_id == performance.id)) or 0; step.delta_batch_ids = [batch.id for batch in result.batches]; step.step_output_fingerprint = stable_fingerprint({"scene_id": result.scene.id, "sequence": result.scene.sequence, "commit": scene_commit.commit_fingerprint if scene_commit else None, "checkpoint": checkpoint.checkpoint_fingerprint if checkpoint else None, "branch_fingerprint": branch.current_fingerprint if branch else None, "world": after}, "autonomous-step-output-v1"); step.completed_at = datetime.utcnow(); run.committed_scene_count += 1
        if not branch:
            run.last_committed_sequence = result.scene.sequence
        run.current_world_fingerprint = after; run.current_history_fingerprint = self._history_fingerprint(db, run.project_id); run.stop_reason = None
        self._refresh_run_fingerprint(db, run)
        self._apply_stagnation_guard(db, run)
        return step

    def advance_one_scene(self, db: Session, run: AutonomousWorldRun, request_key: str, request_offset: int, *, usage_collector=None) -> AutonomousWorldStep:
        RetconPendingReplayGuard().assert_progression_allowed(db, run.project_id)
        run = db.scalar(select(AutonomousWorldRun).where(AutonomousWorldRun.id == run.id).with_for_update())
        branch = self._activate_chapter_branch(db, run)
        project = db.scalar(select(Project).where(Project.id == run.project_id).with_for_update())
        if not project or run.status != AutonomousRunStatus.RUNNING:
            raise ValueError("AUTONOMY_RUN_NOT_RUNNING")
        sequence, before = self._fingerprint(db, run.project_id)
        ordinal = (db.scalar(select(func.max(AutonomousWorldStep.ordinal)).where(AutonomousWorldStep.run_id == run.id)) or 0) + 1
        step = AutonomousWorldStep(project_id=run.project_id, run_id=run.id, ordinal=ordinal, status=AutonomousStepStatus.RUNNING, request_key=request_key, request_offset=request_offset, stage="DIRECTOR", scene_sequence_before=sequence, world_fingerprint_before=before, started_at=datetime.utcnow())
        db.add(step); db.flush()
        trace = ExecutionTraceRecorder().start(db, project_id=run.project_id, stage=ExecutionStage.AUTONOMOUS_LOOP, source_type="AUTONOMOUS_WORLD_RUN", source_id=run.id, input_fingerprint=before)
        try:
            configured_task = (run.config or {}).get("planning_task")
            planning_task = None
            prior_performance_ids = list(branch.performance_ids or []) if branch else []
            if configured_task is not None:
                planning_task = {
                    **configured_task,
                    "plan_id": (run.config or {}).get("plan_id"),
                    "chapter_plan_id": (run.config or {}).get("plan_chapter_id"),
                    "chapter_number": (run.config or {}).get("chapter_number"),
                }
            elif branch:
                planning_task = chapter_task_context(db, run.project_id, branch.chapter_number, required=True)
            else:
                implicit_task = next_chapter_task_context(db, run.project_id)
                if implicit_task and any(
                    "responsible_actor_ref" in spec
                    for spec in task_event_specs(implicit_task, "scene_beats")
                ):
                    planning_task = implicit_task
            if planning_task is not None:
                has_beat_actor_contract = any(
                    "responsible_actor_ref" in spec
                    for spec in task_event_specs(planning_task, "scene_beats")
                )
                if branch:
                    prior_performance_ids = list(branch.performance_ids or [])
                elif has_beat_actor_contract:
                    prior_performance_ids = db.scalars(select(AutonomousWorldStep.performance_id).join(
                        ScenePerformance, ScenePerformance.id == AutonomousWorldStep.performance_id,
                    ).join(SceneProposal, SceneProposal.id == ScenePerformance.scene_proposal_id).where(
                        AutonomousWorldStep.run_id == run.id,
                        AutonomousWorldStep.project_id == run.project_id,
                        AutonomousWorldStep.status == AutonomousStepStatus.COMMITTED,
                        AutonomousWorldStep.performance_id.is_not(None),
                        ScenePerformance.project_id == run.project_id,
                        SceneProposal.project_id == run.project_id,
                        SceneProposal.entry_state["planning_task"]["chapter_plan_id"].as_string() == planning_task.get("chapter_plan_id"),
                    )).all()
                else:
                    prior_performance_ids = []
                prior_performances = db.scalars(select(ScenePerformance).where(
                    ScenePerformance.id.in_(prior_performance_ids),
                    ScenePerformance.project_id == run.project_id,
                )).all() if prior_performance_ids else []
                prior_turns = db.scalars(select(ScenePerformanceTurn).where(
                    ScenePerformanceTurn.performance_id.in_([item.id for item in prior_performances]),
                )).all() if prior_performances else []
                completed_refs = {
                    str(reference)
                    for turn in prior_turns
                    for reference in (turn.scene_beat_refs or [])
                    if isinstance(reference, str) and reference
                }
                completed_actor_refs = self._scene_beat_actor_evidence(
                    db, prior_performances, prior_turns,
                ) if has_beat_actor_contract else set()
                if branch or has_beat_actor_contract:
                    planning_task = self._focus_uncovered_scene_beats(
                        planning_task,
                        completed_refs,
                        completed_actor_refs,
                    )
            context = DirectorContextBuilder().build(db, run.project_id, planning_task=planning_task)
            gravity_context = StoryGravityContextBuilder().build(
                db,
                run.project_id,
                planning_task=planning_task,
            )
            gravity = StoryGravityEngine().build(gravity_context)
            candidate_engine = DirectorCandidateEngine()
            candidates = candidate_engine.generate(gravity_context, gravity)
            if planning_task:
                candidates = candidate_engine.apply_planning_task_scope(
                    candidates,
                    gravity_context,
                    gravity,
                    planning_task,
                )
            checker = DirectorConstraintChecker(); selected = None; report = None
            for candidate in candidates:
                proposal_data = DirectorProposalFactory().create(run.project_id, context, gravity, candidate)
                transient = SceneProposal(project_id=run.project_id, context_fingerprint=context["fingerprint"], **proposal_data)
                current_report = checker.validate(db, context, transient)
                if current_report.valid: selected, report = candidate, current_report; break
            if not selected:
                ExecutionTraceRecorder().block(trace, "NO_VALID_DIRECTOR_CANDIDATE")
                return self._blocked(step, run, "NO_VALID_DIRECTOR_CANDIDATE")
            if getattr(selected.proposal_type, "value", selected.proposal_type) == "NEW_THREAD":
                ExecutionTraceRecorder().block(trace, "AUTONOMY_AUTHOR_INTERVENTION_REQUIRED")
                return self._blocked(step, run, "AUTONOMY_AUTHOR_INTERVENTION_REQUIRED")
            proposal_data = DirectorProposalFactory().create(run.project_id, context, gravity, selected)
            proposal = SceneProposal(project_id=run.project_id, context_fingerprint=context["fingerprint"], status=ProposalStatus.APPROVED, **proposal_data)
            if (run.config or {}).get("auto_director_run_id"):
                proposal.entry_state = {**(proposal.entry_state or {}), "auto_director_run_id": (run.config or {}).get("auto_director_run_id")}
            db.add(proposal); db.flush()
            task = (proposal.entry_state or {}).get("planning_task") or {}
            task_text = json.dumps({"objective": task.get("objective"), "conflict": task.get("conflict"), "must_events": task.get("must_events", []), "forbidden_events": task.get("forbidden_events", []), "scene_beats": task.get("scene_beats", []), "end_state": task.get("end_state", {})}, ensure_ascii=False, sort_keys=True, default=str)
            if task and proposal.expected_progress.get("task_fingerprint") != __import__("hashlib").sha256(json.dumps(task, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest()[:120]:
                return self._blocked(step, run, "CHAPTER_TASK_FINGERPRINT_INVALID")
            step.step_input_fingerprint = stable_fingerprint({"run_id": run.id, "ordinal": ordinal, "world": before, "sequence": sequence, "gravity": gravity.gravity_fingerprint, "candidate": selected.candidate_key, "config": run.config or {}, "task": task_text}, "autonomous-step-input-v1")
            db.add(DirectorDecisionLog(project_id=run.project_id, context_version=context["version"], proposal_id=proposal.id, decision_type=DecisionType.DRY_RUN, brief_reason="Autonomous Story Gravity selection.", validation_result=report.as_dict()))
            db.add(DirectorDecisionLog(project_id=run.project_id, context_version=context["version"], proposal_id=proposal.id, decision_type=DecisionType.APPROVE, brief_reason="Explicit Autonomous Run approval.", validation_result=report.as_dict()))
            performance = ScenePerformance(project_id=run.project_id, scene_proposal_id=proposal.id, take_number=1, proposal_context_fingerprint=context["fingerprint"], mode=run.performance_mode, participant_order=list(proposal.participants or []), active_participant_ids=list(proposal.participants or []), max_turns=run.max_turns_per_scene, turn_count=0)
            if not performance.active_participant_ids: return self._blocked(step, run, "NO_RUNNABLE_SCENE_PARTICIPANT")
            db.add(performance); db.flush(); step.proposal_id = proposal.id; step.performance_id = performance.id; step.director_context_fingerprint = context["fingerprint"]; step.gravity_fingerprint = gravity.gravity_fingerprint; step.candidate_key = selected.candidate_key; step.stage = "PERFORMANCE"
            if not self._drive_performance(db, run, step, performance, proposal, usage_collector=usage_collector):
                return step
            if performance.turn_count == 0:
                return self._blocked(step, run, "EMPTY_PERFORMANCE", stage="PERFORMANCE")
            chapter_complete = run.committed_scene_count + 1 >= run.scene_budget
            task_valid, task_report = self._validate_chapter_task(
                db,
                performance,
                proposal,
                prior_performance_ids=prior_performance_ids,
                require_complete=chapter_complete,
            )
            proposal.expected_progress = {**(proposal.expected_progress or {}), "forbidden_event_check": task_report, "task_validation": task_report}
            if not task_valid:
                self._blocked(step, run, "CHAPTER_TASK_CONTRACT_FAILED", stage="TASK_VALIDATION")
                return step
            performance_stop_reason = performance.stop_reason
            result = SceneCommitService().stage(db, run.project_id, performance.id) if branch else SceneCommitService().commit(db, run.project_id, performance.id)
            if self.failure_injector:
                self.failure_injector("AFTER_SCENE_COMMIT_BEFORE_STEP_FINALIZATION", run, step)
            _, after = self._fingerprint(db, run.project_id)
            history_after = self._history_fingerprint(db, run.project_id)
            scene_commit = getattr(result, "commit", None)
            checkpoint = getattr(result, "checkpoint", None)
            step.status = AutonomousStepStatus.COMMITTED; step.stage = "STAGED" if branch else "COMMITTED"; step.stop_reason = performance_stop_reason; step.scene_commit_id = scene_commit.id if scene_commit else None; step.scene_id = result.scene.id; step.checkpoint_id = checkpoint.id if checkpoint else None; step.scene_sequence_after = result.scene.sequence; step.world_fingerprint_after = after; step.turn_count = performance.turn_count; step.resolution_count = db.scalar(select(func.count(WorldResolution.id)).where(WorldResolution.performance_id == performance.id)) or 0; step.delta_batch_ids = [batch.id for batch in result.batches]; step.step_output_fingerprint = stable_fingerprint({"scene_id": result.scene.id, "sequence": result.scene.sequence, "commit": scene_commit.commit_fingerprint if scene_commit else None, "checkpoint": checkpoint.checkpoint_fingerprint if checkpoint else None, "branch_fingerprint": branch.current_fingerprint if branch else None, "world": after}, "autonomous-step-output-v1"); step.completed_at = datetime.utcnow(); run.committed_scene_count += 1
            if not branch:
                run.last_committed_sequence = result.scene.sequence
            run.current_world_fingerprint = after; run.current_history_fingerprint = history_after; run.status = AutonomousRunStatus.RUNNING; run.stop_reason = None
            self._refresh_run_fingerprint(db, run)
            ExecutionTraceRecorder().succeed(trace, output_fingerprint=step.step_output_fingerprint)
            self._apply_stagnation_guard(db, run)
            return step
        except Exception as exc:
            step.status = AutonomousStepStatus.FAILED; step.error_code = str(exc); step.error_detail = {"message": str(exc)}; step.stage = "FAILED"; run.status = AutonomousRunStatus.PAUSED; run.stop_reason = str(exc); run.last_error_code = str(exc); run.last_error_detail = {"message": str(exc)}; ExecutionTraceRecorder().fail(trace, str(exc)); raise

    def _record_recovery(self, step, candidate_id: str | None) -> None:
        if candidate_id and candidate_id not in (step.recovery_candidate_ids or []):
            step.recovery_candidate_ids = [*(step.recovery_candidate_ids or []), candidate_id]

    def _drive_performance(self, db, run, step, performance, proposal, *, usage_collector=None) -> bool:
        """Bounded persisted scene state machine; no local turn list is authority."""
        turn_runtime, world_runtime = PerformanceRuntimeService(), WorldResolutionRuntimeService()
        while True:
            db.flush(); db.refresh(performance)
            # A recovered valid resolution may already exist while its Delta
            # candidate was never derived. Reconcile it before another turn.
            valid_resolutions = db.scalars(select(WorldResolution).where(WorldResolution.performance_id == performance.id, WorldResolution.status == "VALID")).all()
            for resolution in valid_resolutions:
                existing_batch = db.scalar(select(StateDeltaBatch).where(StateDeltaBatch.source_resolution_id == resolution.id))
                if existing_batch and getattr(existing_batch.status, "value", existing_batch.status) == "REJECTED":
                    self._blocked(step, run, "STATE_DELTA_REJECTED", stage="STATE_DELTA"); return False
                if not existing_batch:
                    batch, _, _ = StateDeltaCandidateBuilder().derive(db, run.project_id, resolution.id)
                    validation = StateDeltaValidator().validate(db, run.project_id, batch.id)
                    report = validation.report or {}
                    if not report.get("valid", not any(item.get("severity") == "BLOCKING" for item in report.get("issues", []))):
                        self._blocked(step, run, "STATE_DELTA_REJECTED", stage="STATE_DELTA"); return False
            if getattr(performance.status, "value", performance.status) in {"READY", "RUNNING"}:
                try:
                    result = turn_runtime.step(db, run.project_id, performance, proposal, usage_collector=usage_collector)
                except RuntimeFailure as exc:
                    step.error_code = exc.code; step.error_detail = exc.detail or {}; step.stage = "PERFORMANCE"
                    run.last_error_code = exc.code
                    run.last_error_detail = exc.detail or {}
                    self._blocked(step, run, exc.code, stage="PERFORMANCE")
                    return False
                self._record_recovery(step, result.get("recovery_candidate_id"))
                if performance.status == PerformanceStatus.RUNNING:
                    continue
            if performance.status == PerformanceStatus.AWAITING_WORLD:
                try:
                    result = world_runtime.resolve(db, run.project_id, performance, proposal, run.resolver_mode, usage_collector=usage_collector)
                except RuntimeFailure as exc:
                    step.error_code = exc.code; step.error_detail = exc.detail or {}; step.stage = "WORLD_RESOLUTION"
                    run.last_error_code = exc.code
                    run.last_error_detail = exc.detail or {}
                    self._blocked(step, run, exc.code, stage="WORLD_RESOLUTION")
                    return False
                resolution = result["resolution"]
                self._record_recovery(step, result.get("recovery_candidate_id"))
                if resolution.status == "UNRESOLVED" or getattr(resolution.status, "value", resolution.status) == "UNRESOLVED":
                    unresolved_turn = db.get(ScenePerformanceTurn, resolution.performance_turn_id)
                    if not self._author_accepts_unresolved_noop(db, run, unresolved_turn, resolution):
                        self._blocked(step, run, "WORLD_INFORMATION_MISSING", stage="WORLD_RESOLUTION"); return False
                    candidate_id = result.get("recovery_candidate_id")
                    if candidate_id:
                        from .models import RecoveryCandidateStatus
                        candidate = db.get(RecoveryCandidate, candidate_id)
                        if candidate and candidate.project_id == run.project_id:
                            candidate.status = RecoveryCandidateStatus.ABORTED.value
                    # The unresolved record remains an audit artifact. Its
                    # authorization marker makes it non-pending, while the
                    # performance continues without deriving a state delta.
                    performance.status = PerformanceStatus.RUNNING
                    performance.stop_reason = None
                    db.flush()
                    continue
                if getattr(resolution.status, "value", resolution.status) == "REJECTED":
                    self._blocked(step, run, "WORLD_RESOLUTION_REJECTED", stage="WORLD_RESOLUTION"); return False
                batch, _, _ = StateDeltaCandidateBuilder().derive(db, run.project_id, resolution.id)
                validation = StateDeltaValidator().validate(db, run.project_id, batch.id)
                report = validation.report or {}
                if not report.get("valid", not any(item.get("severity") == "BLOCKING" for item in report.get("issues", []))):
                    self._blocked(step, run, "STATE_DELTA_REJECTED", stage="STATE_DELTA"); return False
                continue
            if performance.status == PerformanceStatus.PAUSED:
                if performance.stop_reason in self.runnable_pause_reasons:
                    return True
                self._blocked(step, run, performance.stop_reason or "CHARACTER_DECISION_REJECTED", stage="PERFORMANCE")
                return False
            self._blocked(step, run, performance.stop_reason or "PERFORMANCE_NOT_RUNNABLE", stage="PERFORMANCE")
            return False

    def _apply_stagnation_guard(self, db: Session, run: AutonomousWorldRun) -> None:
        """Operational guard only: never changes a candidate or forces a character action."""
        if run.committed_scene_count >= run.scene_budget:
            return
        limit = int((run.config or {}).get("stagnation_limit", self.default_stagnation_limit))
        if limit <= 0:
            return
        recent = db.scalars(select(AutonomousWorldStep).where(
            AutonomousWorldStep.run_id == run.id,
            AutonomousWorldStep.status == AutonomousStepStatus.COMMITTED,
        ).order_by(AutonomousWorldStep.ordinal.desc()).limit(limit)).all()
        if len(recent) < limit or len({item.candidate_key for item in recent}) != 1:
            return
        for step in recent:
            if step.delta_batch_ids and db.scalar(select(func.count(StateDeltaItem.id)).where(StateDeltaItem.batch_id.in_(step.delta_batch_ids))) :
                return
        if not all(item.stop_reason in {"QUIESCENT", "TURN_LIMIT"} for item in recent):
            return
        run.status = AutonomousRunStatus.PAUSED
        run.stop_reason = "STAGNATION_GUARD"
        run.active = True
        self._refresh_run_fingerprint(db, run)

    def _blocked(self, step, run, reason, stage="BLOCKED"):
        blocked = reason == "STATE_DELTA_REJECTED"
        step.status = AutonomousStepStatus.BLOCKED if blocked else AutonomousStepStatus.PAUSED
        step.stage = stage; step.stop_reason = reason; step.completed_at = datetime.utcnow()
        run.status = AutonomousRunStatus.BLOCKED if blocked else AutonomousRunStatus.PAUSED
        run.active = not blocked
        run.stop_reason = reason
        return step

    def _run(self, db, run_id):
        run = db.get(AutonomousWorldRun, run_id)
        if not run: raise LookupError("AUTONOMY_RUN_NOT_FOUND")
        return run

    def _progression_run(self, db: Session, run_id: str) -> AutonomousWorldRun:
        ownership = db.execute(select(
            AutonomousWorldRun.project_id,
            AutonomousWorldRun.config,
        ).where(AutonomousWorldRun.id == run_id)).one_or_none()
        if not ownership:
            raise LookupError("AUTONOMY_RUN_NOT_FOUND")
        project_id, config = ownership
        managed = bool((config or {}).get("auto_director_run_id"))
        guard = db.info.get("author_progression_guard")
        if managed and not guard:
            raise ValueError("AUTONOMY_RUN_CONTROLLED_BY_AUTO_DIRECTOR")
        if guard:
            guard(db)
        else:
            self._lock_project_for_progression(db, project_id)
        run = db.scalar(select(AutonomousWorldRun).where(
            AutonomousWorldRun.id == run_id,
            AutonomousWorldRun.project_id == project_id,
        ).with_for_update().execution_options(populate_existing=True))
        if not run:
            raise LookupError("AUTONOMY_RUN_NOT_FOUND")
        return run

    @staticmethod
    def run_payload(run):
        return {"id": run.id, "project_id": run.project_id, "status": getattr(run.status, "value", run.status), "active": run.active, "scene_budget": run.scene_budget, "committed_scene_count": run.committed_scene_count, "max_turns_per_scene": run.max_turns_per_scene, "performance_mode": getattr(run.performance_mode, "value", run.performance_mode), "resolver_mode": getattr(run.resolver_mode, "value", run.resolver_mode), "start_sequence": run.start_sequence, "last_committed_sequence": run.last_committed_sequence, "current_world_fingerprint": run.current_world_fingerprint, "current_history_fingerprint": run.current_history_fingerprint, "autonomous_run_fingerprint": run.autonomous_run_fingerprint, "stop_reason": run.stop_reason, "last_error_code": run.last_error_code}

    @staticmethod
    def step_payload(step):
        if not step: return None
        return {"id": step.id, "ordinal": step.ordinal, "status": getattr(step.status, "value", step.status), "stage": step.stage, "candidate_key": step.candidate_key, "proposal_id": step.proposal_id, "performance_id": step.performance_id, "scene_id": step.scene_id, "scene_commit_id": step.scene_commit_id, "checkpoint_id": step.checkpoint_id, "turn_count": step.turn_count, "resolution_count": step.resolution_count, "world_before": step.world_fingerprint_before, "world_after": step.world_fingerprint_after, "step_input_fingerprint": step.step_input_fingerprint, "step_output_fingerprint": step.step_output_fingerprint, "stop_reason": step.stop_reason, "error_code": step.error_code}
