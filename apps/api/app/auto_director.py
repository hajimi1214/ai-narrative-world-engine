"""Book-level orchestration for the local single-user author workflow.

This module coordinates existing creation, planning, writer and quality services.
It deliberately keeps their domain rules in their own modules.
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path
import traceback
from typing import Any

from sqlalchemy import select, func, text
from sqlalchemy.orm import Session

from .ai.errors import (
    COST_BUDGET_EXCEEDED,
    MODEL_CREDENTIAL_INVALID,
    MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
    ModelProviderError,
)
from .ai.factory import get_model_provider
from .ai.provider import classify_usage
from .api_types import AutoDirectorRunCreatePayload
from .creation import generate_creation_directions
from .model_router import ModelRouter, ProviderCredentialResolver
from .planning import chapter_task_context, chapter_task_quality_errors, generate_plan, persist_plan, refresh_plan_state_boundary_audit, validate_plan_references
from .planning import _default_chapter
from .llm_actor import _extract_single_json_object
from .quality import QualityGateService, QualityRepairService
from .settings import get_settings
from .writer import WriterProjectionService
from .autonomy import AutonomousWorldLoopService
from .narrative_structure import NarrativeStructureConfig
from .live_execution import live_execution_broker
from .author_recovery import is_transient, provider_failure
from .models import (
    AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep,
    AutoDirectorStepStatus, Chapter, ChapterWriterDraft, ChapterQualityAssessment, ChapterQualityFinding,
    Project, ProjectModelConfig, StoryPlan, StoryPlanChapter, StoryPlanVolume, StoryPlanArc, StoryPlanStatus, WriterDraftStatus, Character,
    WorldEntity, StoryThread, CanonFact, StoryArc, EntityType, CanonType, AutonomousRunStatus, AutonomousWorldRun,
    AutonomousStepStatus, AutonomousWorldStep, CharacterDecision, CharacterDecisionStatus, RecoveryCandidate, RecoveryCandidateStatus, ResolutionStatus, ScenePerformanceTurn, WorldResolution,
    Scene, SceneProposal, ScenePerformance, PerformanceStatus, ProposalStatus, ResolverMode,
)

QUALITY_REVIEW_CHECKPOINT_PROTOCOL = "quality-review-v2-persisted-world-observation"
RESUMABLE_AUTONOMY_SCENE_FAILURES = {
    "AUTONOMY_SCENE_FAILED",
    "MODEL_AUTH_FAILED",
    MODEL_CREDENTIAL_INVALID,
    MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
    "MODEL_OUTPUT_INVALID",
    "MODEL_PROVIDER_NOT_CONFIGURED",
    "MODEL_PROVIDER_UNSUPPORTED",
    COST_BUDGET_EXCEEDED,
    "TOKEN_BUDGET_EXCEEDED",
}


def score_direction(direction: dict[str, Any]) -> tuple[float, dict[str, Any]]:
    """Score only parsed direction fields; prose and model metadata are ignored."""
    protagonist = direction.get("protagonist") or {}
    promises = [str(item).strip() for item in direction.get("first_ten_chapter_promises") or [] if str(item).strip()]
    boundaries = [str(item).strip() for item in direction.get("world_boundaries") or [] if str(item).strip()]
    foreshadowing = [str(item).strip() for item in direction.get("foreshadowing_directions") or [] if str(item).strip()]
    forbidden_events = [str(item).strip() for item in direction.get("forbidden_events") or [] if str(item).strip()]
    allowed_reveals = {str(item).strip() for item in direction.get("allowed_reveals") or [] if str(item).strip()}
    forbidden_reveals = {str(item).strip() for item in direction.get("forbidden_reveals") or [] if str(item).strip()}
    fields = {
        "premise": bool(str(direction.get("premise") or "").strip()),
        "goal_cost": bool(str(protagonist.get("desire") or "").strip() and str(protagonist.get("cost") or "").strip()),
        "volume_goal": bool(str(direction.get("first_volume_goal") or "").strip()),
        "promises": len(promises) >= 3,
        "world_boundaries": len(boundaries) >= 1,
        "foreshadowing": len(foreshadowing) >= 1,
        "conflict": bool(str(direction.get("core_conflict") or "").strip()),
        "chapter_tasks_generatable": bool(str(direction.get("first_volume_goal") or "").strip() and len(promises) >= 3),
    }
    invalid = [key for key, value in fields.items() if not value]
    conflicts = sorted(allowed_reveals.intersection(forbidden_reveals))
    empty_list_items = sum(1 for key in ("world_boundaries", "first_ten_chapter_promises", "foreshadowing_directions", "forbidden_events") for item in direction.get(key, []) if not str(item).strip())
    score = max(0.0, sum(1 for value in fields.values() if value) * 100 / len(fields) - len(forbidden_events) * 5 - len(conflicts) * 10 - empty_list_items * 2)
    return score, {"checks": fields, "invalid_fields": invalid, "forbidden_event_count": len(forbidden_events), "empty_list_item_count": empty_list_items, "conflicting_references": conflicts, "valid": not invalid and not conflicts and not empty_list_items}


def fingerprint(value: Any) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, default=str).encode()
    return hashlib.sha256(raw).hexdigest()[:120]


def enum_value(value: Any) -> str:
    return value.value if hasattr(value, "value") else str(value)


def _safe_style_guide(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    safe = {key: value[key] for key in ("tone", "pov", "audience", "genre") if isinstance(value.get(key), str) and value[key].strip()}
    for key in ("style_samples", "forbidden_content"):
        if isinstance(value.get(key), list):
            safe[key] = list(dict.fromkeys(item.strip() for item in value[key] if isinstance(item, str) and item.strip()))
    return safe


def _merge_forbidden_events(events: Any, forbidden: list[str]) -> list[Any]:
    merged = list(events) if isinstance(events, list) else []
    return merged + [item for item in forbidden if item not in merged]


class AutoDirectorError(RuntimeError):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        super().__init__(message or code)


def _merge_request_ids(existing: Any, incoming: Any) -> list[str]:
    merged: list[str] = []
    for value in (existing, incoming):
        values = [value] if isinstance(value, str) else value if isinstance(value, (list, tuple)) else []
        for item in values:
            if isinstance(item, str):
                request_id = item.strip()
                if request_id and request_id not in merged:
                    merged.append(request_id)
    return merged


class _UsageTrackingProvider:
    """Delegates a model provider while exposing the last real ModelResult."""

    def __init__(self, provider, guard=None, on_usage=None):
        self.provider = provider
        self.name = getattr(provider, "name", None)
        self.last_result = None
        self.last_error: ModelProviderError | None = None
        self.results = []
        self.errors = []
        self.guard = guard
        self.on_usage = on_usage

    def configure_generation_options(self, **options: Any) -> None:
        configure = getattr(self.provider, "configure_generation_options", None)
        if configure is not None:
            configure(**options)

    def generate(self, messages, model):
        if self.guard:
            try:
                self.guard(messages, model)
            except ModelProviderError as exc:
                exc.accounted_calls = 0
                raise
        try:
            result = self.provider.generate(messages, model)
        except ModelProviderError as exc:
            self.last_error = exc
            self.errors.append(exc)
            if self.on_usage:
                self.on_usage(exc)
            raise
        self.last_error = None
        self.last_result = result
        self.results.append(result)
        if self.on_usage:
            self.on_usage(result)
        return result


class AutoDirectorAdoptionService:
    """Narrow policy boundary for automatic formal adoption."""

    def adopt(self, db: Session, draft: ChapterWriterDraft, assessment: ChapterQualityAssessment) -> None:
        chapter = db.get(Chapter, draft.chapter_id)
        if not chapter:
            raise AutoDirectorError("AUTO_ADOPTION_CHAPTER_NOT_FOUND")
        if enum_value(draft.status) == "ADOPTED" and chapter.current_writer_draft_id == draft.id:
            return
        if chapter.current_writer_draft_id and chapter.current_writer_draft_id != draft.id:
            current = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
            if current and enum_value(current.status) == "ADOPTED":
                raise AutoDirectorError("AUTO_ADOPTION_EXISTING_ADOPTED_DRAFT")
        if enum_value(draft.status) != "VALIDATED":
            raise AutoDirectorError("AUTO_ADOPTION_DRAFT_NOT_VALIDATED")
        # Candidate drafts are intentionally assessed as inactive until their
        # first formal adoption. The auto-director is the owner of that
        # transition, so lineage and PASS status are the relevant checks here.
        if enum_value(assessment.status) != "PASS":
            raise AutoDirectorError("AUTO_ADOPTION_QUALITY_NOT_PASS")
        if assessment.stale_at is not None or chapter.current_quality_assessment_id not in {None, assessment.id}:
            raise AutoDirectorError("AUTO_ADOPTION_ASSESSMENT_STALE")
        if draft.content_fingerprint != assessment.content_fingerprint or draft.chapter_source_fingerprint != assessment.chapter_source_fingerprint or draft.writer_context_fingerprint != assessment.writer_context_fingerprint:
            raise AutoDirectorError("AUTO_ADOPTION_FINGERPRINT_MISMATCH")
        report = draft.validation_report or {}
        if report.get("valid") is False:
            raise AutoDirectorError("AUTO_ADOPTION_DRAFT_VALIDATION_FAILED")
        task = (draft.source_manifest or {}).get("planning_task") or {}
        from .quality import QualityAssessmentAudit, validate_required_event_evidence
        evidence_issues = validate_required_event_evidence(
            draft.content or "", task, assessment.critic_report, draft.content_fingerprint,
        )
        if evidence_issues:
            raise AutoDirectorError("AUTO_ADOPTION_REQUIRED_EVENT_EVIDENCE_INVALID")
        QualityAssessmentAudit().audit(db, assessment.id)
        latest_assessment = db.scalar(select(ChapterQualityAssessment).where(ChapterQualityAssessment.chapter_id == chapter.id).order_by(ChapterQualityAssessment.version.desc(), ChapterQualityAssessment.id.desc()))
        if not latest_assessment or latest_assessment.id != assessment.id:
            raise AutoDirectorError("AUTO_ADOPTION_ASSESSMENT_STALE")
        freshness = __import__("app.quality", fromlist=["QualityAssessmentFreshnessChecker"]).QualityAssessmentFreshnessChecker().check(db, assessment, require_current=False)
        if not freshness.get("fresh"):
            raise AutoDirectorError("AUTO_ADOPTION_ASSESSMENT_STALE", str(freshness.get("reasons") or []))
        findings = db.scalars(select(ChapterQualityFinding).where(ChapterQualityFinding.assessment_id == assessment.id)).all()
        if any(enum_value(item.severity) == "BLOCKING" for item in findings):
            raise AutoDirectorError("AUTO_ADOPTION_BLOCKING_FINDING")


class AutoDirectorOrchestrator:
    @staticmethod
    def _max_repairs(run: AutoDirectorRun) -> int:
        configured = (run.settings or {}).get("max_repairs")
        return min(2, max(0, int(2 if configured is None else configured)))

    @staticmethod
    def _writer_checkpoint_input(
        chapter_id: str,
        plan_id: str,
        chapter_source_fingerprint: str,
        writer_context_fingerprint: str,
    ) -> dict[str, str]:
        return {
            "chapter_id": chapter_id,
            "plan_id": plan_id,
            "chapter_source_fingerprint": chapter_source_fingerprint,
            "writer_context_fingerprint": writer_context_fingerprint,
        }

    @staticmethod
    def _writer_request_key(
        run_id: str,
        chapter_number: int,
        chapter_source_fingerprint: str,
        writer_context_fingerprint: str,
        attempt: int,
    ) -> str:
        source_key = fingerprint({
            "chapter_source_fingerprint": chapter_source_fingerprint,
            "writer_context_fingerprint": writer_context_fingerprint,
        })[:16]
        return f"{run_id}-chapter-{chapter_number}-writer-{source_key}-attempt-{attempt}"

    @staticmethod
    def _writer_pov_character_override(
        request: dict[str, Any],
        planning_task: dict[str, Any],
        foundation: dict[str, Any],
    ) -> str | None:
        # Let WriterPOVResolver resolve the immutable plan reference. It may
        # be a character ID or a unique legacy display-name reference.
        if planning_task.get("pov_character_ref"):
            return request.get("pov_character_id")
        foundation_character_ids = foundation.get("character_ids") or []
        return request.get("pov_character_id") or next(iter(foundation_character_ids), None)

    @staticmethod
    def _runtime_chapter_task(run: AutoDirectorRun, planning_task: dict[str, Any]) -> dict[str, Any]:
        context = run.context or {}
        guidance = context.get("chapter_continuation_guidance")
        guidance_chapter = context.get("chapter_continuation_guidance_chapter")
        if guidance_chapter is not None and guidance_chapter != planning_task.get("chapter_number"):
            guidance = None
        required_participants = [
            str(item)
            for item in context.get("chapter_continuation_required_participant_ids", [])
            if isinstance(item, str) and item
        ]
        if not guidance and not required_participants:
            return planning_task
        task = dict(planning_task)
        if guidance:
            task["author_guidance"] = guidance
        if required_participants:
            task["author_required_participant_refs"] = required_participants
            task["cast_refs"] = list(dict.fromkeys([
                *(task.get("cast_refs") or []),
                *required_participants,
            ]))
        return task

    @staticmethod
    def _pending_world_information_resolved(db: Session, step: AutonomousWorldStep | None) -> bool:
        if not step or not step.performance_id:
            return False
        pending_turn_id = db.scalar(
            select(ScenePerformanceTurn.id)
            .where(
                ScenePerformanceTurn.performance_id == step.performance_id,
                ScenePerformanceTurn.requires_world_resolution.is_(True),
            )
            .order_by(ScenePerformanceTurn.sequence.desc())
            .limit(1)
        )
        if not pending_turn_id:
            return False
        return db.scalar(select(WorldResolution.id).where(
            WorldResolution.performance_turn_id == pending_turn_id,
            WorldResolution.status == ResolutionStatus.VALID,
        )) is not None

    @staticmethod
    def _pending_world_resolution_turn_id(db: Session, step: AutonomousWorldStep | None) -> str | None:
        if not step or not step.performance_id:
            return None
        performance = db.get(ScenePerformance, step.performance_id)
        if not performance or performance.turn_count < 1:
            return None
        return db.scalar(select(ScenePerformanceTurn.id).where(
            ScenePerformanceTurn.performance_id == performance.id,
            ScenePerformanceTurn.sequence == performance.turn_count,
            ScenePerformanceTurn.requires_world_resolution.is_(True),
        ).limit(1))

    @staticmethod
    def _pending_character_decision_resolved(db: Session, step: AutonomousWorldStep | None) -> bool:
        if not step or not step.performance_id:
            return False
        performance = db.get(ScenePerformance, step.performance_id)
        if not performance:
            return False
        if performance.status in {PerformanceStatus.RUNNING, PerformanceStatus.AWAITING_WORLD}:
            return performance.stop_reason is None
        if performance.status != PerformanceStatus.PAUSED or performance.stop_reason != "TURN_LIMIT":
            return False
        for candidate_id in reversed(step.recovery_candidate_ids or []):
            candidate = db.get(RecoveryCandidate, candidate_id)
            if (
                not candidate
                or candidate.status != RecoveryCandidateStatus.ADOPTED.value
                or candidate.adopted_resource_type != "SCENE_PERFORMANCE_TURN"
            ):
                continue
            turn = db.get(ScenePerformanceTurn, candidate.adopted_resource_id)
            decision = db.get(CharacterDecision, turn.character_decision_id) if turn else None
            if (
                turn
                and turn.performance_id == performance.id
                and decision
                and decision.status == CharacterDecisionStatus.VALID
                and (turn.validation_result or {}).get("decision", {}).get("valid") is True
                and (turn.validation_result or {}).get("action", {}).get("valid") is True
            ):
                return True
        return False

    @staticmethod
    def _resumable_autonomy_scene_failure(autonomous: AutonomousWorldRun, step: AutonomousWorldStep | None) -> bool:
        return bool(
            autonomous.status == AutonomousRunStatus.PAUSED
            and autonomous.stop_reason in RESUMABLE_AUTONOMY_SCENE_FAILURES
            and step is not None
            and step.performance_id
            and step.scene_id is None
            and step.status == AutonomousStepStatus.PAUSED
        )

    @staticmethod
    def _recovered_quality_checkpoint(db: Session, run: AutoDirectorRun, chapter: Chapter, fallback: ChapterQualityAssessment) -> ChapterQualityAssessment:
        saved = (run.context or {}).get("quality_repair_checkpoint") or {}
        candidate_assessments: list[ChapterQualityAssessment] = []
        if saved.get("chapter_id") == chapter.id and saved.get("assessment_id"):
            saved_assessment = db.get(ChapterQualityAssessment, saved["assessment_id"])
            if saved_assessment:
                candidate_assessments.append(saved_assessment)
        else:
            review_steps = db.scalars(
                select(AutoDirectorStep).where(
                    AutoDirectorStep.run_id == run.id,
                    AutoDirectorStep.stage == AutoDirectorStage.QUALITY_REVIEW,
                    AutoDirectorStep.status == AutoDirectorStepStatus.COMMITTED,
                ).order_by(AutoDirectorStep.completed_at, AutoDirectorStep.created_at, AutoDirectorStep.id)
            ).all()
            for step in reversed(review_steps):
                assessment_id = (step.output_payload or {}).get("assessment_id")
                assessment = db.get(ChapterQualityAssessment, assessment_id) if assessment_id else None
                if assessment:
                    candidate_assessments.append(assessment)
        for assessment in candidate_assessments:
            draft = db.get(ChapterWriterDraft, assessment.writer_draft_id)
            if (
                assessment.chapter_id == chapter.id
                and assessment.project_id == chapter.project_id
                and draft
                and draft.project_id == chapter.project_id
                and draft.chapter_id == chapter.id
                and enum_value(draft.origin) == "QUALITY_REPAIR"
                and enum_value(draft.status) in {WriterDraftStatus.VALIDATED.value, WriterDraftStatus.ADOPTED.value}
            ):
                return assessment
        return fallback

    @staticmethod
    def _quality_repair_review_target(db: Session, run: AutoDirectorRun, chapter: Chapter) -> tuple[ChapterWriterDraft, ChapterQualityAssessment] | None:
        saved = (run.context or {}).get("quality_repair_checkpoint") or {}
        if saved.get("chapter_id") != chapter.id:
            return None
        draft = db.get(ChapterWriterDraft, saved.get("draft_id")) if saved.get("draft_id") else None
        assessment = db.get(ChapterQualityAssessment, saved.get("assessment_id")) if saved.get("assessment_id") else None
        if (
            not draft
            or not assessment
            or draft.project_id != chapter.project_id
            or draft.chapter_id != chapter.id
            or assessment.project_id != chapter.project_id
            or assessment.chapter_id != chapter.id
            or assessment.writer_draft_id != draft.id
            or enum_value(draft.origin) != "QUALITY_REPAIR"
            or enum_value(draft.status) not in {WriterDraftStatus.VALIDATED.value, WriterDraftStatus.ADOPTED.value}
            or enum_value(assessment.status) != "REPAIR_REQUIRED"
        ):
            return None
        return draft, assessment

    @staticmethod
    def _quality_request_key(run_id: str, chapter_number: int, draft_id: str, content_fingerprint: str | None, attempt: int, *, repair: bool = False) -> str:
        content_identity = (content_fingerprint or fingerprint({"draft_id": draft_id}))[:32]
        stage = "quality-repair" if repair else "quality"
        return f"{run_id}-{stage}-{chapter_number}-{QUALITY_REVIEW_CHECKPOINT_PROTOCOL}-{content_identity}-attempt-{attempt}"

    def _quality_repair_count(self, db: Session, run: AutoDirectorRun, chapter_id: str) -> int:
        count = 0
        for step in self._steps(db, run):
            if step.stage != AutoDirectorStage.QUALITY_REPAIR or step.status != AutoDirectorStepStatus.COMMITTED:
                continue
            payload = step.output_payload or {}
            draft_id = payload.get("draft_id") or payload.get("rejected_draft_id")
            draft = db.get(ChapterWriterDraft, draft_id) if draft_id else None
            if draft and draft.chapter_id == chapter_id:
                count += 1
        return count

    def _quality_repair_checkpoint(self, db: Session, run: AutoDirectorRun, assessment: ChapterQualityAssessment) -> tuple[AutoDirectorStep, int]:
        repair_count = self._quality_repair_count(db, run, assessment.chapter_id)
        step = self._step(db, run, AutoDirectorStage.QUALITY_REPAIR, {"assessment_id": assessment.id})
        project_config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == run.project_id))
        project_repair_limit = int(project_config.max_repair_attempts if project_config else 1)
        if (
            step.status == AutoDirectorStepStatus.COMMITTED
            and (
                (step.output_payload or {}).get("debt") == "MAX_REPAIRS_REACHED"
                or (step.output_payload or {}).get("rejected_draft_id")
            )
            and repair_count < self._max_repairs(run)
        ):
            step = self._step(
                db,
                run,
                AutoDirectorStage.QUALITY_REPAIR,
                {
                    "assessment_id": assessment.id,
                    "repair_budget_recovery": self._max_repairs(run),
                    "project_repair_limit": project_repair_limit,
                    "repair_attempt_limit": min(self._max_repairs(run), project_repair_limit),
                    "completed_repairs": repair_count,
                },
            )
        return step, repair_count

    @staticmethod
    def _routed_provider(db: Session, project_id: str, settings, route, key: str | None):
        config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == project_id))
        return get_model_provider(
            settings, route.provider, route.base_url, key,
            timeout_seconds=config.request_timeout_seconds if config else None,
            max_retries=config.max_retries if config else 0,
            rate_limit_per_minute=config.rate_limit_per_minute if config else 0,
        )

    @classmethod
    def _pending_usage_callback(cls, db: Session, run: AutoDirectorRun):
        def record(event: Any) -> None:
            metrics = cls._tracked_metrics(event)
            db.info["auto_pending_total_tokens"] = int(db.info.get("auto_pending_total_tokens") or 0) + int(metrics["tokens"] or 0)
            unknown_calls = int((metrics.get("usage") or {}).get("unknown_usage_calls") or 0)
            if unknown_calls:
                from .author_recovery import unknown_call_reserve
                db.info["auto_pending_reserved_tokens"] = int(db.info.get("auto_pending_reserved_tokens") or 0) + unknown_call_reserve(run) * unknown_calls
            db.info.setdefault("auto_pending_usage_events", []).append(metrics)
        return record

    @classmethod
    def _persist_usage_metrics(cls, db: Session, run: AutoDirectorRun, step: AutoDirectorStep, metrics: dict[str, Any]) -> None:
        cls._merge_step_usage(step, metrics)
        cls._add_usage_metrics(run, metrics, db=db)

    @classmethod
    def _persist_pending_failure_usage(cls, db: Session, run: AutoDirectorRun, stage: str) -> None:
        events = list(db.info.get("auto_pending_usage_events") or [])
        if not events:
            return
        metrics = cls._tracked_metrics(events)
        step_id = (run.context or {}).get("active_step_id") or (run.context or {}).get("failed_step_id")
        step = db.get(AutoDirectorStep, step_id) if step_id else None
        if step and step.run_id == run.id:
            cls._merge_step_usage(step, metrics)
        cls._add_usage_metrics(run, metrics, db=db)
        run.context = {**(run.context or {}), "last_failed_usage": {**metrics, "stage": stage}}

    @staticmethod
    def _chapter_limit(payload: dict[str, Any]) -> int:
        target = int(payload.get("target_chapters") or 10)
        maximum = payload.get("max_chapters")
        return min(target, int(maximum)) if maximum is not None else target

    @staticmethod
    def _model_tokens(result: Any) -> int:
        return int(AutoDirectorOrchestrator._model_usage(result)["total_tokens"])

    @staticmethod
    def _model_usage(result: Any) -> dict[str, Any]:
        calls = getattr(result, "attempts", None)
        if calls is None:
            calls = getattr(result, "accounted_calls", 1)
        return classify_usage(getattr(result, "usage", None), calls)

    @classmethod
    def _tracked_metrics(cls, *trackers: Any) -> dict[str, Any]:
        results, errors, supplied_metrics = [], [], []
        for tracker in trackers:
            if tracker is None:
                continue
            if isinstance(tracker, list):
                items = tracker
            elif hasattr(tracker, "results") and hasattr(tracker, "errors"):
                results.extend(tracker.results)
                errors.extend(tracker.errors)
                continue
            else:
                items = [tracker]
            for item in items:
                if isinstance(item, dict) and "calls" in item:
                    supplied_metrics.append(item)
                elif isinstance(item, BaseException):
                    errors.append(item)
                else:
                    results.append(item)
        details = [cls._model_usage(item) for item in [*results, *errors]]
        details.extend(
            {
                "prompt_tokens": int(item["usage"].get("prompt_tokens", 0) or 0) if isinstance(item.get("usage"), dict) else int(item.get("prompt_tokens", 0) or 0),
                "completion_tokens": int(item["usage"].get("completion_tokens", 0) or 0) if isinstance(item.get("usage"), dict) else int(item.get("completion_tokens", 0) or 0),
                "total_tokens": int(item["usage"].get("total_tokens", 0) or 0) if isinstance(item.get("usage"), dict) else int(item.get("total_tokens", item.get("tokens", 0)) or 0),
                "unknown_usage_calls": int(item["usage"].get("unknown_usage_calls", 0) or 0) if isinstance(item.get("usage"), dict) else int(item.get("unknown_usage_calls", 0) or 0),
                "usage_status": (item.get("usage") or {}).get("usage_status", "UNKNOWN") if isinstance(item.get("usage"), dict) else item.get("usage_status", "UNKNOWN"),
            }
            for item in supplied_metrics
        )
        usage = {
            key: sum(int(item.get(key, 0) or 0) for item in details)
            for key in ("prompt_tokens", "completion_tokens", "total_tokens", "unknown_usage_calls")
        }
        tracked_items = [*results, *errors]
        providers = {
            str(item.get("provider")) if isinstance(item, dict) else str(getattr(item, "provider", ""))
            for item in [*tracked_items, *supplied_metrics]
            if (item.get("provider") if isinstance(item, dict) else getattr(item, "provider", None))
        }
        models = {
            str(item.get("model")) if isinstance(item, dict) else str(getattr(item, "model", ""))
            for item in [*tracked_items, *supplied_metrics]
            if (item.get("model") if isinstance(item, dict) else getattr(item, "model", None))
        }
        calls = sum(int(getattr(result, "attempts", 1) or 0) for result in results)
        calls += sum(int(getattr(error, "accounted_calls", 1) or 0) for error in errors)
        calls += sum(int(item.get("calls", 0) or 0) for item in supplied_metrics)
        usage["usage_status"] = "UNKNOWN" if usage["unknown_usage_calls"] else "CONFIRMED" if calls else "NOT_SENT"
        latency = sum(int(getattr(result, "latency_ms", 0) or 0) for result in results)
        latency += sum(int(item.get("latency_ms", 0) or 0) for item in supplied_metrics)
        request_ids = []
        for item in [*tracked_items, *supplied_metrics]:
            request_id = item.get("request_id") if isinstance(item, dict) else getattr(item, "request_id", None)
            additional_ids = item.get("request_ids", []) if isinstance(item, dict) else []
            if isinstance(additional_ids, str):
                additional_ids = [additional_ids]
            request_ids = _merge_request_ids(request_ids, [request_id, *additional_ids])
        return {"calls": calls, "latency_ms": latency, "tokens": usage["total_tokens"], "usage": usage, "provider": ",".join(sorted(providers)) or None, "model": ",".join(sorted(models)) or None, "request_ids": request_ids}

    @staticmethod
    def _steps(db: Session, run: AutoDirectorRun) -> list[AutoDirectorStep]:
        return db.scalars(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id)).all()

    @staticmethod
    def _live_begin(run: AutoDirectorRun, label: str, stage: str, *, provider: str | None = None, model: str | None = None) -> str:
        return live_execution_broker.begin(
            project_id=run.project_id,
            trace_id=f"auto-director:{run.id}:{stage}:{datetime.utcnow().timestamp()}",
            label=label,
            provider=provider,
            model=model,
            stage=stage,
        )

    @staticmethod
    def _live_complete(session_id: str, message: str) -> None:
        live_execution_broker.complete(session_id, message)

    @staticmethod
    def _live_fail(session_id: str, exc: Exception) -> None:
        code = str(getattr(exc, "code", None) or getattr(exc, "error_code", None) or "AUTO_DIRECTOR_STAGE_FAILED")
        status = getattr(exc, "upstream_status", None)
        message = f"模型请求未完成{f'（HTTP {status}）' if status else ''}，可重试当前阶段。"
        live_execution_broker.fail(session_id, code, message)

    def _check_budget(self, run: AutoDirectorRun) -> None:
        from .author_recovery import budget_usage, configured_token_budget
        limit = configured_token_budget(run)
        used = budget_usage(run)
        if limit and used >= limit:
            raise AutoDirectorError("TOKEN_BUDGET_EXCEEDED", f"确认用量与未知用量预留已达到本次运行 token 预算 {limit}")

    def _step(self, db: Session, run: AutoDirectorRun, stage: AutoDirectorStage, input_data: Any) -> AutoDirectorStep:
        fp = fingerprint(input_data)
        existing = db.scalar(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id, AutoDirectorStep.stage == stage, AutoDirectorStep.input_fingerprint == fp))
        if existing and existing.status == AutoDirectorStepStatus.COMMITTED:
            return existing
        if existing:
            if existing.status in {AutoDirectorStepStatus.FAILED, AutoDirectorStepStatus.BLOCKED}:
                existing.attempt += 1
            existing.status = AutoDirectorStepStatus.RUNNING
            existing.started_at = datetime.utcnow()
            run.context = {**(run.context or {}), "active_step_id": existing.id}
            return existing
        step = AutoDirectorStep(run_id=run.id, stage=stage, input_fingerprint=fp, status=AutoDirectorStepStatus.RUNNING, started_at=datetime.utcnow())
        db.add(step); db.flush()
        run.context = {**(run.context or {}), "active_step_id": step.id}
        return step

    def _commit_step(self, step: AutoDirectorStep, payload: dict[str, Any], artifact_id: str | None = None, *, calls: int = 0, latency_ms: int = 0, tokens: int = 0, usage: dict[str, Any] | None = None, provider: str | None = None, model: str | None = None, request_ids: list[str] | None = None) -> None:
        step.status = AutoDirectorStepStatus.COMMITTED
        step.error_code = None
        step.error_summary = None
        step.output_payload = payload
        step.output_artifact_id = artifact_id
        usage_details = dict(usage or {})
        usage_status = usage_details.get("usage_status", "UNKNOWN" if calls else "NOT_SENT")
        unknown_calls = int(usage_details.get("unknown_usage_calls", calls if usage_status == "UNKNOWN" else 0) or 0)
        attempt_metrics = {
            "calls": calls,
            "latency_ms": latency_ms,
            "tokens": tokens,
            "usage": {**usage_details, "unknown_usage_calls": unknown_calls, "usage_status": usage_status},
            "provider": provider,
            "model": model,
            "request_ids": _merge_request_ids(request_ids, usage_details.get("request_ids")),
        }
        if calls or latency_ms or tokens or usage_details.get("prompt_tokens") or usage_details.get("completion_tokens") or unknown_calls:
            self._merge_step_usage(step, attempt_metrics)
        elif not step.token_usage:
            step.token_usage = {
                **usage_details,
                "calls": 0,
                "tokens": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "latency_ms": 0,
                "provider": provider,
                "model": model,
                "estimated_cost": None,
                "cost_status": "UNKNOWN",
                "usage_status": usage_status,
                "unknown_usage_calls": unknown_calls,
            }
        token_usage = {
            **(step.token_usage or {}),
            "calls": step.calls,
            "tokens": step.total_tokens,
            "total_tokens": step.total_tokens,
            "prompt_tokens": step.prompt_tokens,
            "completion_tokens": step.completion_tokens,
            "latency_ms": step.latency_ms,
            "provider": step.provider,
            "model": step.model,
            "estimated_cost": None,
            "cost_status": "UNKNOWN",
        }
        step.token_usage = token_usage
        step.estimated_cost = None
        step.cost_status = "UNKNOWN"
        step.output_payload = {**payload, "provider": provider, "model": model, "token_usage": token_usage}
        step.completed_at = datetime.utcnow()

    def _fail(self, run: AutoDirectorRun, step: AutoDirectorStep, exc: Exception, blocked: bool = False) -> None:
        code = getattr(exc, "code", None) or getattr(exc, "error_code", None) or "AUTO_DIRECTOR_STAGE_FAILED"
        upstream_status = getattr(exc, "upstream_status", None)
        exception_frames = [
            {
                "module": Path(frame.filename).stem,
                "function": frame.name,
                "line": frame.lineno,
            }
            for frame in traceback.extract_tb(exc.__traceback__)[-6:]
        ]
        step.status = AutoDirectorStepStatus.BLOCKED if blocked else AutoDirectorStepStatus.FAILED
        step.error_code = str(code)
        step.error_summary = f"{str(exc)[:900]}{f' (HTTP {upstream_status})' if upstream_status else ''}"
        step.output_payload = {
            **(step.output_payload or {}),
            "upstream_status": upstream_status,
            "retry_after": getattr(exc, "retry_after", None),
            "safe_exception_type": f"{type(exc).__module__}.{type(exc).__qualname__}",
            "safe_exception_frames": exception_frames,
        }
        step.completed_at = datetime.utcnow()
        run.status = AutoDirectorRunStatus.BLOCKED if blocked else AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.BLOCKED if blocked else AutoDirectorStage.FAILED
        run.pause_reason = str(code)
        run.context = {**(run.context or {}), "failed_step_id": step.id, "failed_stage": enum_value(step.stage)}
        run.next_action = "检查错误后重试或接管运行。"

    def _add_usage(self, run: AutoDirectorRun, step: AutoDirectorStep, *, db: Session | None = None) -> None:
        step_usage = step.token_usage or {}
        recorded_attempts = step_usage.get("attempt_usage")
        attempt_usage = (recorded_attempts or {}).get(str(step.attempt))
        if attempt_usage:
            metrics = {
                **attempt_usage,
                "provider": ",".join(attempt_usage.get("providers") or []) or step.provider,
                "model": ",".join(attempt_usage.get("models") or []) or step.model,
            }
        elif recorded_attempts is not None:
            metrics = {
                "calls": 0,
                "tokens": 0,
                "total_tokens": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "latency_ms": 0,
            }
        else:
            metrics = {**step_usage, "provider": step.provider, "model": step.model}
        self._add_usage_metrics(run, metrics, db=db)

    @staticmethod
    def _add_usage_metrics(run: AutoDirectorRun, metrics: dict[str, Any], *, db: Session | None = None) -> None:
        usage = dict(run.token_usage or {})
        legacy_unknown_calls = 0
        if "usage_status" not in usage:
            legacy_unknown_calls = max(int(usage.get("total_calls", 0) or 0), int(run.total_calls or 0))
        details = metrics.get("usage") if isinstance(metrics.get("usage"), dict) else metrics
        request_ids = metrics.get("request_ids", details.get("request_ids"))
        total = int(details.get("total_tokens", metrics.get("tokens", 0)) or 0)
        unknown_calls = int(details.get("unknown_usage_calls", 0) or 0)
        usage["prompt_tokens"] = int(usage.get("prompt_tokens", 0)) + int(details.get("prompt_tokens", metrics.get("prompt_tokens", 0)) or 0)
        usage["completion_tokens"] = int(usage.get("completion_tokens", 0)) + int(details.get("completion_tokens", metrics.get("completion_tokens", 0)) or 0)
        usage["total_tokens"] = int(usage.get("total_tokens", 0)) + total
        usage["total_calls"] = int(usage.get("total_calls", 0)) + int(metrics.get("calls", 0) or 0)
        usage["unknown_usage_calls"] = int(usage.get("unknown_usage_calls", 0)) + legacy_unknown_calls + unknown_calls
        usage["usage_status"] = "UNKNOWN" if usage["unknown_usage_calls"] else "CONFIRMED" if usage["total_calls"] else "NOT_SENT"
        usage["latency_ms"] = int(usage.get("latency_ms", 0)) + int(metrics.get("latency_ms", 0) or 0)
        providers = set(usage.get("providers") or [])
        models = set(usage.get("models") or [])
        providers.update(item.strip() for item in str(metrics.get("provider") or "").split(",") if item.strip())
        models.update(item.strip() for item in str(metrics.get("model") or "").split(",") if item.strip())
        usage["providers"] = sorted(providers)
        usage["models"] = sorted(models)
        usage["request_ids"] = _merge_request_ids(usage.get("request_ids"), request_ids)
        usage["estimated_cost"] = None
        usage["cost_status"] = "UNKNOWN"
        if unknown_calls or legacy_unknown_calls:
            from .author_recovery import unknown_call_reserve
            context = dict(run.context or {})
            context["recovery_reserved_tokens"] = int(context.get("recovery_reserved_tokens") or 0) + unknown_call_reserve(run) * (unknown_calls + legacy_unknown_calls)
            run.context = context
            run.recovery_usage_uncertain = True
        usage["reserved_tokens"] = int((run.context or {}).get("recovery_reserved_tokens") or 0)
        usage["budgeted_tokens"] = usage["total_tokens"] + usage["reserved_tokens"]
        run.token_usage = usage
        run.total_calls = int(usage["total_calls"])
        run.prompt_tokens = int(usage["prompt_tokens"])
        run.completion_tokens = int(usage["completion_tokens"])
        run.total_tokens = int(usage["total_tokens"])
        run.latency_ms = int(usage["latency_ms"])
        run.estimated_cost = None
        run.cost_status = "UNKNOWN"
        if db is not None:
            db.info["auto_pending_total_tokens"] = 0
            db.info["auto_pending_reserved_tokens"] = 0
            db.info["auto_pending_usage_events"] = []

    @staticmethod
    def _merge_step_usage(step: AutoDirectorStep, metrics: dict[str, Any]) -> None:
        current = dict(step.token_usage or {})
        legacy_unknown_calls = max(0, int(step.calls or 0)) if "usage_status" not in current else 0
        details = metrics.get("usage") if isinstance(metrics.get("usage"), dict) else metrics
        request_ids = metrics.get("request_ids", details.get("request_ids"))
        attempt_usage = dict(current.get("attempt_usage") or {})
        attempt_key = str(max(int(step.attempt or 1), 1))
        attempt = dict(attempt_usage.get(attempt_key) or {})
        attempt["prompt_tokens"] = int(attempt.get("prompt_tokens", 0)) + int(details.get("prompt_tokens", metrics.get("prompt_tokens", 0)) or 0)
        attempt["completion_tokens"] = int(attempt.get("completion_tokens", 0)) + int(details.get("completion_tokens", metrics.get("completion_tokens", 0)) or 0)
        attempt["total_tokens"] = int(attempt.get("total_tokens", 0)) + int(details.get("total_tokens", metrics.get("tokens", 0)) or 0)
        attempt["calls"] = int(attempt.get("calls", 0)) + int(metrics.get("calls", 0) or 0)
        attempt["unknown_usage_calls"] = int(attempt.get("unknown_usage_calls", 0)) + int(details.get("unknown_usage_calls", 0) or 0)
        attempt["latency_ms"] = int(attempt.get("latency_ms", 0)) + int(metrics.get("latency_ms", 0) or 0)
        attempt["usage_status"] = "UNKNOWN" if attempt["unknown_usage_calls"] else "CONFIRMED" if attempt["calls"] else "NOT_SENT"
        attempt_providers = set(attempt.get("providers") or [])
        attempt_models = set(attempt.get("models") or [])
        attempt_providers.update(item.strip() for item in str(metrics.get("provider") or "").split(",") if item.strip())
        attempt_models.update(item.strip() for item in str(metrics.get("model") or "").split(",") if item.strip())
        attempt["providers"] = sorted(attempt_providers)
        attempt["models"] = sorted(attempt_models)
        attempt["request_ids"] = _merge_request_ids(attempt.get("request_ids"), request_ids)
        attempt_usage[attempt_key] = attempt
        current["prompt_tokens"] = int(current.get("prompt_tokens", 0)) + int(details.get("prompt_tokens", 0) or 0)
        current["completion_tokens"] = int(current.get("completion_tokens", 0)) + int(details.get("completion_tokens", 0) or 0)
        current["total_tokens"] = int(current.get("total_tokens", current.get("tokens", 0))) + int(details.get("total_tokens", metrics.get("tokens", 0)) or 0)
        current["unknown_usage_calls"] = int(current.get("unknown_usage_calls", 0)) + legacy_unknown_calls + int(details.get("unknown_usage_calls", 0) or 0)
        current["calls"] = int(current.get("calls", 0)) + int(metrics.get("calls", 0) or 0)
        current["usage_status"] = "UNKNOWN" if current["unknown_usage_calls"] else "CONFIRMED" if current["calls"] else "NOT_SENT"
        current["latency_ms"] = int(current.get("latency_ms", 0)) + int(metrics.get("latency_ms", 0) or 0)
        providers = set(current.get("providers") or [])
        models = set(current.get("models") or [])
        providers.update(item.strip() for item in str(metrics.get("provider") or "").split(",") if item.strip())
        models.update(item.strip() for item in str(metrics.get("model") or "").split(",") if item.strip())
        current["providers"] = sorted(providers)
        current["models"] = sorted(models)
        current["request_ids"] = _merge_request_ids(current.get("request_ids"), request_ids)
        current["attempt_usage"] = attempt_usage
        current["tokens"] = current["total_tokens"]
        current["provider"] = ",".join(current["providers"]) or None
        current["model"] = ",".join(current["models"]) or None
        current["estimated_cost"] = None; current["cost_status"] = "UNKNOWN"
        step.token_usage = current
        step.calls = current["calls"]; step.prompt_tokens = current["prompt_tokens"]; step.completion_tokens = current["completion_tokens"]; step.total_tokens = current["total_tokens"]; step.latency_ms = current["latency_ms"]; step.provider = ",".join(current["providers"]) or None; step.model = ",".join(current["models"]) or None; step.estimated_cost = None; step.cost_status = "UNKNOWN"

    def create(self, db: Session, project: Project, payload: AutoDirectorRunCreatePayload) -> AutoDirectorRun:
        request = payload.model_dump()
        literary_experiment = request.get("literary_experiment")
        if literary_experiment is not None and (
            not isinstance(literary_experiment, dict)
            or literary_experiment.get("condition") != "C_ENGINE"
            or not isinstance(literary_experiment.get("direction"), dict)
            or not isinstance(literary_experiment.get("plan"), dict)
            or request.get("run_mode", "FULL_AUTO") != "FULL_AUTO"
        ):
            raise AutoDirectorError("LITERARY_EXPERIMENT_FULL_ENGINE_REQUIRED")
        key = payload.idempotency_key or f"auto-{project.id}-{fingerprint(payload.model_dump())}"
        existing = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project.id, AutoDirectorRun.idempotency_key == key))
        if existing:
            return existing
        if request.get("run_mode") == "AUTHOR_GUIDED_VOLUME":
            from .author_guided_volume import AuthorGuidedVolumeService
            contract = AuthorGuidedVolumeService().ensure_contract(db, project, request)
            run = AutoDirectorRun(project_id=project.id, idempotency_key=key, status=AutoDirectorRunStatus.RUNNING, current_stage=AutoDirectorStage.BOOK_CONTRACT, run_mode="AUTHOR_GUIDED_VOLUME", settings=request, context={"request": request, "book_contract_id": contract.id, "current_volume_number": 1})
            db.add(run); db.flush(); return run
        request["max_chapters"] = self._chapter_limit(request)
        # FULL_AUTO remains unattended, but it shares the durable book and
        # volume boundary used by the author-guided workflow. Estimates are
        # planning data only, never book-completion conditions.
        from .author_guided_volume import AuthorGuidedVolumeService
        boundary_service = AuthorGuidedVolumeService()
        boundary_request = {
            **request,
            "title": request.get("name") or project.name,
            "premise": request.get("inspiration") or project.story_seed,
            "global_plot_direction": request.get("inspiration") or project.story_seed,
            "estimated_chapters": request.get("target_chapters"),
            "operational_run_chapter_budget": request["max_chapters"],
        }
        contract = boundary_service.ensure_contract(db, project, boundary_request)
        volume = boundary_service.ensure_volume(db, project, contract, {"estimated_chapter_start": 1})
        initial_context = {"request": request, "book_contract_id": contract.id, "volume_id": volume.id, "current_volume_number": volume.volume_number, "current_chapter_number": 1, "completed_chapters": []}
        initial_stage = AutoDirectorStage.IDEA
        if literary_experiment:
            initial_context["selected_direction"] = literary_experiment["direction"]
            initial_context["literary_experiment_id"] = literary_experiment.get("experiment_id")
            initial_stage = AutoDirectorStage.CAST_PREPARATION
        run = AutoDirectorRun(project_id=project.id, idempotency_key=key, status=AutoDirectorRunStatus.RUNNING, current_stage=initial_stage, run_mode="FULL_AUTO", settings={**request, "effective_max_chapters": request["max_chapters"]}, context=initial_context)
        db.add(run); db.flush()
        return run

    def advance_to_pause(self, db: Session, run: AutoDirectorRun) -> AutoDirectorRun:
        project = db.get(Project, run.project_id)
        if not project:
            raise AutoDirectorError("PROJECT_NOT_FOUND")
        if run.status in {AutoDirectorRunStatus.PAUSED, AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED, AutoDirectorRunStatus.COMPLETED} or (run.context or {}).get("stop_requested"):
            return run
        if run.run_mode == "FULL_AUTO" and (run.context or {}).get("volume_id"):
            from .models import VolumeContract, VolumeContractStatus
            volume = db.get(VolumeContract, run.context["volume_id"])
            if not volume or volume.project_id != project.id:
                raise AutoDirectorError("VOLUME_BOUNDARY_NOT_FOUND")
            if volume.status == VolumeContractStatus.SEALED:
                run.status = AutoDirectorRunStatus.BLOCKED
                run.current_stage = AutoDirectorStage.BLOCKED
                run.pause_reason = "VOLUME_SEALED"
                run.next_action = "当前卷已封存；请创建下一卷或由作者明确解封后再继续。"
                return run
        try:
            if run.current_stage == AutoDirectorStage.NEXT_CHAPTER:
                if (run.context or {}).get("stop_requested") or run.status != AutoDirectorRunStatus.RUNNING:
                    return run
                run.current_stage = AutoDirectorStage.CHAPTER_PLANNING
            if run.context.get("selected_direction") and not run.context.get("foundation"):
                self._prepare_foundation(db, run, run.context["selected_direction"])
                run.current_stage = AutoDirectorStage.STORY_MACRO
                run.next_action = "世界百科、世界事实、人物档案和剧情线程已保存；正在生成整本规划。"
                return run
            if run.current_stage in {AutoDirectorStage.IDEA, AutoDirectorStage.FRAMING, AutoDirectorStage.DIRECTION_SELECTION} and not run.context.get("directions"):
                request = dict(run.context.get("request") or {})
                step = self._step(db, run, AutoDirectorStage.FRAMING, request)
                if step.status == AutoDirectorStepStatus.COMMITTED:
                    data = step.output_payload
                else:
                    self._check_budget(run)
                    settings = get_settings(); route = ModelRouter().resolve(db, project.id, settings, "DIRECTOR")
                    live_session = self._live_begin(run, "自动导演：生成整书方向", "FRAMING", provider=route.provider, model=route.model)
                    live_execution_broker.phase(live_session, "GENERATING_DIRECTIONS", "正在生成并比较整书方向、角色和世界设定")
                    usage_events: list[Any] = []

                    def record_usage(event: Any) -> None:
                        usage_events.append(event)
                        self._pending_usage_callback(db, run)(event)

                    try:
                        result, model_result = generate_creation_directions(db, project.id, request, on_delta=lambda content: live_execution_broker.append(live_session, content), on_usage=record_usage)
                        self._live_complete(live_session, "方向、主要角色和世界边界已生成")
                    except Exception as exc:
                        self._live_fail(live_session, exc)
                        if usage_events:
                            self._persist_usage_metrics(db, run, step, self._tracked_metrics(usage_events))
                        raise
                    data = result
                    if not usage_events and model_result is not None:
                        record_usage(model_result)
                    metrics = self._tracked_metrics(usage_events)
                    self._commit_step(step, data, **metrics)
                    self._add_usage(run, step, db=db)
                    db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
                directions = data.get("directions", [])[:3]
                scored = [score_direction(item) for item in directions]
                valid_indices = [index for index, (_, report) in enumerate(scored) if report.get("valid")]
                if not valid_indices:
                    repair_input = {"request": request, "invalid_reports": [{"index": i, "report": report} for i, (_, report) in enumerate(scored)], "instruction": "修复所有结构化缺失、冲突和空字段，返回三套完整可执行方向。"}
                    repair_step = self._step(db, run, AutoDirectorStage.FRAMING, repair_input)
                    if repair_step.status != AutoDirectorStepStatus.COMMITTED:
                        self._check_budget(run)
                        repair_events: list[Any] = []

                        def record_repair_usage(event: Any) -> None:
                            repair_events.append(event)
                            self._pending_usage_callback(db, run)(event)

                        try:
                            repaired, repair_result = generate_creation_directions(db, project.id, {**request, "repair_context": repair_input}, on_usage=record_repair_usage)
                        except Exception:
                            if repair_events:
                                self._persist_usage_metrics(db, run, repair_step, self._tracked_metrics(repair_events))
                            raise
                        if not repair_events and repair_result is not None:
                            record_repair_usage(repair_result)
                        repaired_directions = repaired.get("directions", [])[:3]
                        repair_scored = [score_direction(item) for item in repaired_directions]
                        repair_valid = [i for i, (_, report) in enumerate(repair_scored) if report.get("valid")]
                        repair_metrics = self._tracked_metrics(repair_events)
                        self._commit_step(repair_step, {"directions": repaired_directions, "reports": [report for _, report in repair_scored], "repair_reason": "ALL_DIRECTIONS_INVALID"}, **repair_metrics)
                        self._add_usage(run, repair_step, db=db)
                        directions, scored, valid_indices = repaired_directions, repair_scored, repair_valid
                    else:
                        directions = (repair_step.output_payload or {}).get("directions", [])
                        scored = [score_direction(item) for item in directions]
                        valid_indices = [index for index, (_, report) in enumerate(scored) if report.get("valid")]
                if not valid_indices:
                    raise AutoDirectorError("DIRECTION_REPAIR_FAILED", "方向修复后仍没有结构化验证通过的候选。")
                best = max(valid_indices, key=lambda index: scored[index][0])
                context = {**run.context, "directions": directions, "recommended_direction_index": best, "direction_scores": [score for score, _ in scored], "direction_validation_reports": [report for _, report in scored]}
                if (run.settings or {}).get("require_direction_confirmation", True):
                    run.context = context
                    run.status = AutoDirectorRunStatus.PAUSED
                    run.current_stage = AutoDirectorStage.DIRECTION_SELECTION
                    run.pause_reason = "DIRECTION_CONFIRMATION_REQUIRED"
                    run.next_action = "请选择一套整书方向；确认后将自动生成世界、角色、规划和正文。"
                    return run
                run.context = {**context, "selected_direction": directions[best], "selected_direction_fingerprint": fingerprint(directions[best]), "direction_score": scored[best][0], "direction_validation_report": scored[best][1]}
                run.current_stage = AutoDirectorStage.CAST_PREPARATION
                run.next_action = "正在自动准备书级设定、角色和世界边界。"
                return run
                return run
            if run.current_stage == AutoDirectorStage.DIRECTION_SELECTION:
                return run
            self._plan_and_first_chapter(db, run, project)
        except Exception as exc:
            if run.run_mode in {"AUTHOR_GUIDED_VOLUME", "FULL_AUTO"}:
                from sqlalchemy.exc import OperationalError
                from .author_recovery import LostRunClaim, provider_failure
                if isinstance(exc, (LostRunClaim, OperationalError)) or getattr(exc, "code", None) in {"TOKEN_BUDGET_EXCEEDED", COST_BUDGET_EXCEEDED}:
                    raise
                exc = provider_failure(exc) or exc
            active_step = db.get(AutoDirectorStep, (run.context or {}).get("active_step_id")) if (run.context or {}).get("active_step_id") else None
            failed_step = active_step if active_step and active_step.status != AutoDirectorStepStatus.COMMITTED else locals().get("step")
            if failed_step is None:
                failed_step = self._step(db, run, run.current_stage, run.context)
            self._fail(run, failed_step, exc, blocked=getattr(exc, "code", None) in {"DIRECTION_REPAIR_FAILED", "CHAPTER_TASK_CONTRACT_FAILED", "AUTO_ADOPTION_QUALITY_NOT_PASS"})
        return run

    def select_direction(self, db: Session, run: AutoDirectorRun, index: int | None = None, direction: dict[str, Any] | None = None) -> AutoDirectorRun:
        if run.current_stage != AutoDirectorStage.DIRECTION_SELECTION or run.status != AutoDirectorRunStatus.PAUSED:
            raise AutoDirectorError("DIRECTION_SELECTION_NOT_PENDING")
        choices = run.context.get("directions") or []
        selected = direction or (choices[index or 0] if 0 <= (index or 0) < len(choices) else None)
        if not selected:
            raise AutoDirectorError("DIRECTION_NOT_FOUND")
        run.context = {**run.context, "selected_direction": selected}
        run.status = AutoDirectorRunStatus.RUNNING
        run.pause_reason = None
        run.current_stage = AutoDirectorStage.CAST_PREPARATION
        return run

    def _prepare_foundation(self, db: Session, run: AutoDirectorRun, direction: dict[str, Any]) -> None:
        """Materialize only the structured inputs required by existing runtime services."""
        project = db.get(Project, run.project_id)
        if not project:
            raise AutoDirectorError("PROJECT_NOT_FOUND")
        context = dict(run.context or {})
        if context.get("foundation"):
            return
        live_session = self._live_begin(run, "自动导演：建立人物与世界", "FOUNDATION")
        live_execution_broker.phase(live_session, "MATERIALIZING_WORLD", "正在把 AI 方向写入世界百科、世界事实和人物档案")
        try:
            self._materialize_foundation(db, run, project, direction, context)
            self._live_complete(live_session, "世界百科、世界事实、人物档案和主线线程已建立")
        except Exception as exc:
            self._live_fail(live_session, exc)
            raise

    def _materialize_foundation(self, db: Session, run: AutoDirectorRun, project: Project, direction: dict[str, Any], context: dict[str, Any]) -> None:
        from .models import ThreadStatus

        world_ids: list[str] = []
        world_specs = list(direction.get("world_encyclopedia") or [])
        world_specs.extend({"name": raw_name, "entity_type": "LOCATION", "description": raw_name} for raw_name in direction.get("world_boundaries") or [])
        seen_world_names: set[str] = set()
        for raw in world_specs:
            raw = raw if isinstance(raw, dict) else {"name": raw}
            name = str(raw.get("name") or "").strip()
            if not name:
                continue
            if name in seen_world_names:
                continue
            seen_world_names.add(name)
            try:
                entity_type = EntityType(str(raw.get("entity_type") or "LOCATION").upper())
            except ValueError:
                entity_type = EntityType.CUSTOM
            entity = db.scalar(select(WorldEntity).where(
                WorldEntity.project_id == project.id,
                WorldEntity.name == name[:200],
                WorldEntity.active.is_(True),
            ).order_by(WorldEntity.id))
            if entity is None:
                entity = WorldEntity(project_id=project.id, entity_type=entity_type, name=name[:200], profile={"boundary": name, "description": raw.get("description", ""), "rules": raw.get("rules") or [], "auto_director": True})
                db.add(entity)
                db.flush()
            world_ids.append(entity.id)
        if not world_ids:
            from .models import StoryPlanChapter
            author_task_ids = context.get("window_task_ids") or []
            author_task = db.get(StoryPlanChapter, author_task_ids[0]) if run.run_mode == "AUTHOR_GUIDED_VOLUME" and author_task_ids else None
            preferred_location = author_task.location if author_task else None
            entity = db.scalar(select(WorldEntity).where(
                WorldEntity.project_id == project.id,
                WorldEntity.entity_type == EntityType.LOCATION,
                WorldEntity.active.is_(True),
                WorldEntity.name == preferred_location if preferred_location else text("1=1"),
            ).order_by(WorldEntity.id))
            if entity is None:
                entity = WorldEntity(project_id=project.id, entity_type=EntityType.LOCATION, name="故事起点", profile={"auto_director": True})
                db.add(entity)
                db.flush()
            world_ids.append(entity.id)
        protagonist = direction.get("protagonist") or {}
        character_specs = [protagonist, *(direction.get("main_characters") or [])]
        character_ids: list[str] = []
        if run.run_mode == "AUTHOR_GUIDED_VOLUME":
            from .models import StoryPlanChapter
            author_task_ids = (context.get("window_task_ids") or [])
            author_task = db.get(StoryPlanChapter, author_task_ids[0]) if author_task_ids else None
            planned_ids = list(dict.fromkeys([
                *(([author_task.pov_character_ref] if author_task and author_task.pov_character_ref else [])),
                *((author_task.cast_refs or []) if author_task else []),
            ]))
            planned_characters = [db.get(Character, item_id) for item_id in planned_ids]
            if planned_characters and all(
                item and item.project_id == project.id and item.active
                for item in planned_characters
            ):
                character_ids = [item.id for item in planned_characters]
        if not character_ids:
            for position, raw in enumerate(character_specs):
                name = str(raw.get("name") or ("主角" if position == 0 else f"主要角色{position}"))[:200]
                character = db.scalar(select(Character).where(
                    Character.project_id == project.id,
                    Character.name == name,
                    Character.active.is_(True),
                ).order_by(Character.id))
                if character is None:
                    character = Character(project_id=project.id, name=name, profile={"role": raw.get("role", "PROTAGONIST" if position == 0 else "SUPPORTING"), "auto_director": True}, goals={"current": raw.get("desire") or direction.get("premise") or "推动故事继续"}, current_state={"location_id": world_ids[0]}, personality={"secret": raw.get("secret", "")}, narrative_relevance={"score": 5 if position == 0 else 2})
                    db.add(character)
                    db.flush()
                character_ids.append(character.id)
        thread_specs = list(direction.get("story_threads") or [])
        thread_specs.insert(0, {"title": direction.get("core_conflict") or "主线冲突", "goal": direction.get("premise") or "推进主线", "weight": 5.0, "type": "MAIN"})
        threads: list[StoryThread] = []
        if run.run_mode == "AUTHOR_GUIDED_VOLUME":
            threads = db.scalars(select(StoryThread).where(
                StoryThread.project_id == project.id,
                StoryThread.status.in_([ThreadStatus.OPEN, ThreadStatus.PAUSED]),
            ).order_by(StoryThread.weight.desc(), StoryThread.id)).all()
        if not threads:
            for index, raw in enumerate(thread_specs):
                raw = raw if isinstance(raw, dict) else {"title": raw}
                title = str(raw.get("title") or "剧情线程")[:200]
                thread_item = db.scalar(select(StoryThread).where(
                    StoryThread.project_id == project.id,
                    StoryThread.title == title,
                    StoryThread.status.in_([ThreadStatus.OPEN, ThreadStatus.PAUSED]),
                ).order_by(StoryThread.id))
                if thread_item is None:
                    thread_item = StoryThread(project_id=project.id, title=title, type=str(raw.get("type") or ("MAIN" if index == 0 else "SUB"))[:100], weight=float(raw.get("weight") or (5.0 if index == 0 else 2.0)), goal=str(raw.get("goal") or direction.get("premise") or "推进故事"), state={"auto_director": True})
                    db.add(thread_item)
                threads.append(thread_item)
        arc = db.scalar(select(StoryArc).where(
            StoryArc.project_id == project.id,
            StoryArc.status == "ACTIVE",
        ).order_by(StoryArc.id)) if run.run_mode == "AUTHOR_GUIDED_VOLUME" else None
        if arc is None:
            arc = StoryArc(project_id=project.id, title=str(direction.get("title") or "第一幕")[:200], core_question=str(direction.get("core_conflict") or "主角要付出什么代价？"), core_conflict=str(direction.get("core_conflict") or "目标与代价"), status="ACTIVE")
            db.add(arc)
        fact_specs = list(direction.get("world_facts") or [])
        if run.run_mode == "AUTHOR_GUIDED_VOLUME":
            facts = db.scalars(select(CanonFact).where(
                CanonFact.project_id == project.id,
                CanonFact.fact_type != CanonType.SECRET_CANON,
            ).order_by(CanonFact.id)).all()
        else:
            facts = []
        if not facts:
            fact_specs.insert(0, {"proposition": direction.get("premise") or project.story_seed or "故事从这里开始", "fact_type": "WORLD_FACT"})
            for raw in fact_specs:
                raw = raw if isinstance(raw, dict) else {"proposition": raw}
                proposition = str(raw.get("proposition") or "").strip()
                if not proposition:
                    continue
                existing_fact = db.scalar(select(CanonFact).where(
                    CanonFact.project_id == project.id,
                    CanonFact.proposition == proposition,
                ).order_by(CanonFact.id))
                if existing_fact is None:
                    try:
                        fact_type = CanonType(str(raw.get("fact_type") or "WORLD_FACT").upper())
                    except ValueError:
                        fact_type = CanonType.WORLD_FACT
                    existing_fact = CanonFact(project_id=project.id, fact_type=fact_type, proposition=proposition, data={"auto_director": True, "world_boundary_ids": world_ids}, locked=False)
                    db.add(existing_fact)
                facts.append(existing_fact)
        # The runtime needs one concrete, inspectable starting point even when
        # a direction supplied only abstract world rules. This is a reference
        # to author-provided material, not a newly invented canon event.
        primary_world = db.get(WorldEntity, world_ids[0])
        if primary_world and (primary_world.profile or {}).get("auto_director"):
            primary_world.profile = {
                **(primary_world.profile or {}),
                "inspectable": str(primary_world.profile.get("description") or direction.get("premise") or project.story_seed or "故事的既定开端"),
                "auto_director_runtime_anchor": True,
            }
        db.flush()
        main_thread = threads[0]
        first_fact = facts[0]
        run.context = {**context, "foundation": {"world_entity_ids": world_ids, "character_ids": character_ids, "thread_id": main_thread.id, "thread_ids": [item.id for item in threads], "arc_id": arc.id, "canon_fact_id": first_fact.id, "canon_fact_ids": [item.id for item in facts]}}

        foundation_step = self._step(db, run, AutoDirectorStage.CAST_PREPARATION, {"direction": direction})
        if foundation_step.status != AutoDirectorStepStatus.COMMITTED:
            self._commit_step(foundation_step, {"character_ids": character_ids, "thread_ids": [item.id for item in threads], "thread_id": main_thread.id, "arc_id": arc.id}, main_thread.id)
        world_step = self._step(db, run, AutoDirectorStage.WORLD_BUILDING, {"direction_fingerprint": fingerprint(direction), "world_entity_ids": world_ids})
        if world_step.status != AutoDirectorStepStatus.COMMITTED:
            self._commit_step(world_step, {"world_entity_ids": world_ids, "canon_fact_ids": [item.id for item in facts], "canon_fact_id": first_fact.id}, first_fact.id)

    def _seed_runtime_context(self, db: Session, run: AutoDirectorRun, project: Project, chapter_number: int, planning_task: dict[str, Any]) -> None:
        """Make existing direction and task facts available to a paused resolver."""
        context = run.context or {}
        seeded = dict(context.get("runtime_context_seeded") or {})
        if seeded.get(str(chapter_number)):
            return
        direction = context.get("selected_direction") or {}
        boundaries = [str(item) for item in direction.get("world_boundaries") or [] if str(item).strip()]
        proposition = "；".join(part for part in [
            str(direction.get("premise") or "").strip(),
            f"本章目标：{planning_task.get('objective')}" if planning_task.get("objective") else "",
            f"本章冲突：{planning_task.get('conflict')}" if planning_task.get("conflict") else "",
            f"既定世界边界：{'；'.join(boundaries[:3])}" if boundaries else "",
        ] if part)[:4000]
        branch_id = context.get("chapter_world_branch_id")
        if branch_id:
            from .chapter_world_branch import ChapterWorldBranchService
            from .models import ChapterWorldBranch, ChapterWorldBranchStatus

            branch = db.get(ChapterWorldBranch, branch_id)
            if not branch or branch.project_id != project.id or branch.chapter_number != chapter_number:
                raise AutoDirectorError("CHAPTER_WORLD_BRANCH_NOT_FOUND")
            if branch.status not in {ChapterWorldBranchStatus.OPEN, ChapterWorldBranchStatus.READY}:
                raise AutoDirectorError("CHAPTER_WORLD_BRANCH_NOT_OPEN")
            world_ids = ((context.get("foundation") or {}).get("world_entity_ids") or [])
            runtime_entity = db.get(WorldEntity, world_ids[0]) if world_ids else None
            if runtime_entity:
                from copy import deepcopy

                overrides = deepcopy(branch.state_overrides or {})
                world_overrides = overrides.setdefault("world_entities", {})
                runtime_profile = dict(world_overrides.get(runtime_entity.id, {}).get("profile") or runtime_entity.profile or {})
                runtime_profile.update({
                    "inspectable": proposition or runtime_entity.name,
                    "auto_director_runtime_anchor": True,
                })
                world_overrides[runtime_entity.id] = {
                    **(world_overrides.get(runtime_entity.id) or {}),
                    "profile": runtime_profile,
                }
                branch.state_overrides = overrides
                branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
                ChapterWorldBranchService.invalidate_writer_source(branch)
            seeded[str(chapter_number)] = {"chapter_world_branch_id": branch.id, "formal_world_mutation": False}
            run.context = {**context, "runtime_context_seeded": seeded}
            db.flush()
            return

        fact = CanonFact(
            project_id=project.id,
            fact_type=CanonType.WORLD_FACT,
            proposition=proposition or f"第 {chapter_number} 章从已确认的书级设定继续。",
            data={"auto_director": True, "global_world_rule": True, "chapter_number": chapter_number, "purpose": "RUNTIME_CONTEXT_RECOVERY"},
            locked=False,
        )
        db.add(fact)
        world_ids = ((context.get("foundation") or {}).get("world_entity_ids") or [])
        runtime_entity = db.get(WorldEntity, world_ids[0]) if world_ids else None
        if runtime_entity:
            runtime_entity.profile = {
                **(runtime_entity.profile or {}),
                "inspectable": proposition or runtime_entity.name,
                "auto_director_runtime_anchor": True,
            }
        seeded[str(chapter_number)] = fact.id
        run.context = {**context, "runtime_context_seeded": seeded}
        db.flush()

    @staticmethod
    def _resume_runtime_after_auto_context_seed(db: Session, runtime: AutonomousWorldLoopService, autonomous) -> None:
        """Rebase only an untouched runtime after this orchestrator adds canon."""
        sequence, world_fingerprint = runtime._fingerprint(db, autonomous.project_id)
        history_fingerprint = runtime._history_fingerprint(db, autonomous.project_id)
        if autonomous.committed_scene_count == 0:
            autonomous.start_world_fingerprint = world_fingerprint
            autonomous.start_history_fingerprint = history_fingerprint
        autonomous.current_world_fingerprint = world_fingerprint
        autonomous.current_history_fingerprint = history_fingerprint
        paused_step = db.scalar(select(AutonomousWorldStep).where(
            AutonomousWorldStep.run_id == autonomous.id,
            AutonomousWorldStep.scene_id.is_(None),
        ).order_by(AutonomousWorldStep.ordinal.desc()))
        if paused_step and paused_step.status.value == "PAUSED":
            paused_step.world_fingerprint_before = world_fingerprint
            proposal = db.get(SceneProposal, paused_step.proposal_id) if paused_step.proposal_id else None
            performance = db.get(ScenePerformance, paused_step.performance_id) if paused_step.performance_id else None
            if proposal:
                if not proposal.location_id:
                    anchor = db.scalar(select(WorldEntity).where(
                        WorldEntity.project_id == autonomous.project_id,
                        WorldEntity.active.is_(True),
                    ).order_by(WorldEntity.created_at, WorldEntity.id))
                    if anchor:
                        proposal.location_id = anchor.id
                from .director import DirectorContextBuilder
                proposal.context_fingerprint = DirectorContextBuilder().build(db, autonomous.project_id)["fingerprint"]
            if performance and proposal:
                performance.proposal_context_fingerprint = proposal.context_fingerprint
            # The LLM has already reported that the supplied information was
            # insufficient. Use the newly materialized structured anchor for
            # this one persisted resolution rather than asking the same
            # question again; character decisions remain model-driven.
            autonomous.resolver_mode = ResolverMode.HEURISTIC
        if enum_value(autonomous.status) == "BLOCKED" and autonomous.stop_reason == "AUTONOMY_BASELINE_CHANGED" and autonomous.committed_scene_count == 0:
            autonomous.status = AutonomousRunStatus.PAUSED
            autonomous.active = True
            autonomous.stop_reason = "WORLD_INFORMATION_MISSING"
        db.flush()
        runtime.resume(db, autonomous.id)

    @staticmethod
    def _resume_runtime_after_verified_context_seed(
        db: Session,
        run: AutoDirectorRun,
        chapter_number: int,
        branch,
        runtime: AutonomousWorldLoopService,
        autonomous: AutonomousWorldRun,
    ) -> None:
        """Resume a changed baseline only when this run seeded the matching canon fact."""
        if branch:
            raise AutoDirectorError(
                "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
                "A chapter branch with a changed baseline cannot be rebased during resume.",
            )

        seeded = ((run.context or {}).get("runtime_context_seeded") or {}).get(str(chapter_number))
        if not isinstance(seeded, str) or not seeded:
            raise AutoDirectorError("AUTONOMY_BASELINE_CHANGED")
        fact = db.get(CanonFact, seeded)
        fact_data = fact.data if fact and isinstance(fact.data, dict) else {}
        if (
            not fact
            or fact.project_id != run.project_id
            or fact_data.get("auto_director") is not True
            or fact_data.get("purpose") != "RUNTIME_CONTEXT_RECOVERY"
            or fact_data.get("chapter_number") != chapter_number
        ):
            raise AutoDirectorError("AUTONOMY_BASELINE_CHANGED")

        AutoDirectorOrchestrator._resume_runtime_after_auto_context_seed(db, runtime, autonomous)

    def _restart_runtime_after_candidate_failure(
        self,
        db: Session,
        run: AutoDirectorRun,
        chapter_number: int,
        branch,
        autonomous: AutonomousWorldRun,
        runtime: AutonomousWorldLoopService,
        runtime_request_id: str,
        chapter_scene_budget: int,
    ) -> tuple[str, int]:
        """Retire one failed candidate and resume the uncommitted chapter suffix."""
        from .chapter_world_branch import ChapterWorldBranchService
        from .director import DirectorContextBuilder
        from .formal_state import FormalStateIdentityService

        # Recovery runs while the candidate branch may already be active in
        # this SQLAlchemy session. Baseline fingerprints must describe the
        # formal world and history, not the branch projection being retried.
        branch_service = ChapterWorldBranchService()
        branch_service.clear(db)
        world_fingerprint, _ = FormalStateIdentityService().current(db, run.project_id)
        sequence = db.scalar(select(func.max(Scene.sequence)).where(
            Scene.project_id == run.project_id,
            Scene.history_status == "ACTIVE",
        )) or 0
        history_fingerprint = DirectorContextBuilder().build(db, run.project_id)["current_history_fingerprint"]
        resumable_reasons = {
            "WORLD_INFORMATION_MISSING",
            "WORLD_RESOLUTION_REJECTED",
            "CHARACTER_DECISION_REJECTED",
            "NO_VALID_DIRECTOR_CANDIDATE",
            "STALE_PERFORMANCE",
            "STAGNATION_GUARD",
            "COST_BUDGET_EXCEEDED",
        }
        if (
            autonomous.status != AutonomousRunStatus.PAUSED
            or autonomous.stop_reason not in resumable_reasons
            or (autonomous.config or {}).get("chapter_world_branch_id") != branch.id
        ):
            raise AutoDirectorError(
                "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
                "The chapter branch cannot be safely restarted from its current candidate state.",
            )

        pending_step = db.scalar(select(AutonomousWorldStep).where(
            AutonomousWorldStep.run_id == autonomous.id,
            AutonomousWorldStep.scene_id.is_(None),
        ).order_by(AutonomousWorldStep.ordinal.desc()))
        completed_candidate_prefix = (
            autonomous.stop_reason == "STAGNATION_GUARD"
            and pending_step is None
        )
        pending_candidate_failure = (
            pending_step is not None
            and pending_step.status == AutonomousStepStatus.PAUSED
            and pending_step.stop_reason == autonomous.stop_reason
        )
        if not (completed_candidate_prefix or pending_candidate_failure):
            raise AutoDirectorError("CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED")

        committed_steps = db.scalars(select(AutonomousWorldStep).where(
            AutonomousWorldStep.run_id == autonomous.id,
            AutonomousWorldStep.status == AutonomousStepStatus.COMMITTED,
            AutonomousWorldStep.scene_id.is_not(None),
        ).order_by(AutonomousWorldStep.ordinal)).all()
        committed_scene_ids = [item.scene_id for item in committed_steps]
        committed_performance_ids = [item.performance_id for item in committed_steps]
        if (
            len(committed_scene_ids) != autonomous.committed_scene_count
            or (committed_scene_ids and list(branch.scene_ids or [])[-len(committed_scene_ids):] != committed_scene_ids)
            or (committed_performance_ids and list(branch.performance_ids or [])[-len(committed_performance_ids):] != committed_performance_ids)
        ):
            raise AutoDirectorError("CHAPTER_WORLD_BRANCH_PREFIX_CHANGED")

        if (
            world_fingerprint != branch.base_world_fingerprint
            or history_fingerprint != branch.base_history_fingerprint
        ):
            try:
                branch_service.rebase_empty_branch(
                    db,
                    branch,
                    world_fingerprint=world_fingerprint,
                    history_fingerprint=history_fingerprint,
                )
            except ValueError as exc:
                raise AutoDirectorError("CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED", str(exc)) from exc

        proposal = db.get(SceneProposal, pending_step.proposal_id) if pending_step and pending_step.proposal_id else None
        performance = db.get(ScenePerformance, pending_step.performance_id) if pending_step and pending_step.performance_id else None
        if proposal:
            proposal.status = ProposalStatus.REJECTED
        if performance:
            performance.status = PerformanceStatus.INVALIDATED
            performance.stop_reason = "AUTHOR_CONTEXT_REFRESHED"
            if proposal:
                decisions = db.scalars(select(CharacterDecision).where(
                    CharacterDecision.scene_proposal_id == proposal.id,
                    CharacterDecision.status == CharacterDecisionStatus.VALID,
                )).all()
                for decision in decisions:
                    decision.status = CharacterDecisionStatus.SUPERSEDED

        if pending_step:
            pending_step.status = AutonomousStepStatus.BLOCKED
            pending_step.stop_reason = "CANDIDATE_RESTARTED"
            pending_step.error_code = "CANDIDATE_RESTARTED"
            pending_step.completed_at = datetime.utcnow()
        autonomous.status = AutonomousRunStatus.BLOCKED
        autonomous.active = False
        autonomous.stop_reason = "CANDIDATE_RESTARTED"
        autonomous.last_error_code = "CANDIDATE_RESTARTED"
        db.flush()
        runtime._refresh_run_fingerprint(db, autonomous)

        restarts = dict((run.context or {}).get("chapter_candidate_restarts") or {})
        restart_count = int(restarts.get(str(chapter_number), 0)) + 1
        restarts[str(chapter_number)] = restart_count
        run.context = {
            **(run.context or {}),
            "chapter_candidate_restarts": restarts,
            "last_chapter_candidate_restart": {
                "chapter_number": chapter_number,
                "attempt": restart_count,
                "reason": autonomous.stop_reason,
                "previous_runtime_id": autonomous.id,
                "previous_step_id": pending_step.id if pending_step else None,
                "world_fingerprint": world_fingerprint,
                "history_fingerprint": history_fingerprint,
                "sequence": sequence,
            },
        }
        branch_service.activate(db, branch)
        remaining_scene_count = chapter_scene_budget - len(branch.scene_ids or [])
        if remaining_scene_count < 1:
            raise AutoDirectorError("CHAPTER_WORLD_BRANCH_SCENE_BUDGET_EXHAUSTED")
        next_request_id = self._candidate_restart_request_id(
            runtime_request_id,
            restart_count,
        )
        return next_request_id, remaining_scene_count

    @staticmethod
    def _candidate_restart_request_id(runtime_request_id: str, restart_count: int) -> str:
        base_request_id = runtime_request_id.rsplit("-candidate-restart-", 1)[0]
        return f"{base_request_id}-candidate-restart-{restart_count}"

    @staticmethod
    def _should_restart_chapter_candidate(
        autonomous: AutonomousWorldRun,
        pending_step: AutonomousWorldStep | None,
        *,
        resolved_pending_information: bool,
        confirmed_pending_context: bool,
        resolved_character_decision: bool,
    ) -> bool:
        reason = autonomous.stop_reason
        resumable_reasons = {
            "WORLD_INFORMATION_MISSING",
            "WORLD_RESOLUTION_REJECTED",
            "CHARACTER_DECISION_REJECTED",
            "NO_VALID_DIRECTOR_CANDIDATE",
            "STALE_PERFORMANCE",
            "STAGNATION_GUARD",
            "COST_BUDGET_EXCEEDED",
        }
        pending_failure = (
            pending_step is not None
            and pending_step.status == AutonomousStepStatus.PAUSED
            and pending_step.stop_reason == reason
        )
        completed_stagnant_prefix = reason == "STAGNATION_GUARD" and pending_step is None
        if (
            autonomous.status != AutonomousRunStatus.PAUSED
            or reason not in resumable_reasons
            or not (pending_failure or completed_stagnant_prefix)
            or resolved_character_decision
        ):
            return False

        if reason == "WORLD_INFORMATION_MISSING":
            return not resolved_pending_information and not confirmed_pending_context
        return True

    def _plan_and_first_chapter(self, db: Session, run: AutoDirectorRun, project: Project) -> None:
        durable_stages = run.run_mode in {"AUTHOR_GUIDED_VOLUME", "FULL_AUTO"}
        direction = run.context["selected_direction"]
        framing = dict(run.context.get("request") or {})
        # Book length defines the macro plan. max_chapters only defines how
        # many finished chapters this unattended run should produce.
        framing.update({"target_chapters": int(framing.get("target_chapters") or 10), "target_words_per_chapter": int(framing.get("target_words_per_chapter") or project.target_chapter_words), "pov": framing.get("pov") or "THIRD_PERSON_LIMITED"})
        author_style = {**_safe_style_guide({"tone": direction.get("style_advice")}), **_safe_style_guide(framing.get("style_guide")), **_safe_style_guide(framing)}
        step = self._step(db, run, AutoDirectorStage.CHAPTER_PLANNING, {"direction": direction, "framing": framing})
        if step.status != AutoDirectorStepStatus.COMMITTED:
            literary_experiment = (run.settings or {}).get("literary_experiment")
            if literary_experiment:
                generated = dict(literary_experiment["plan"])
                result = None
                usage_events: list[Any] = []
            else:
                self._check_budget(run)
                settings = get_settings(); route = ModelRouter().resolve(db, project.id, settings, "DIRECTOR")
                live_session = self._live_begin(run, "自动导演：生成整书规划", "STORY_PLAN", provider=route.provider, model=route.model)
                usage_events = []

                def record_usage(event: Any) -> None:
                    usage_events.append(event)
                    self._pending_usage_callback(db, run)(event)

                def update_plan_phase(phase: str, message: str) -> None:
                    live_execution_broker.phase(live_session, phase, message)
                try:
                    generated, result = generate_plan(db, project, framing, direction.get("premise"), author_style, {"forbidden_patterns": []}, on_phase=update_plan_phase, on_delta=lambda content: live_execution_broker.append(live_session, content), on_usage=record_usage)
                    self._live_complete(live_session, "整书主线、卷纲、故事弧和首批章节任务已生成")
                except Exception as exc:
                    self._live_fail(live_session, exc)
                    if usage_events:
                        self._persist_usage_metrics(db, run, step, self._tracked_metrics(usage_events))
                    raise
            generated["framing"] = {**(generated.get("framing") or {}), **framing}
            generated.setdefault("premise", direction.get("premise"))
            generated["style_guide"] = {**_safe_style_guide(generated.get("style_guide")), **author_style}
            generated.setdefault("anti_ai_rules", {"forbidden_patterns": []})
            forbidden_content = generated["style_guide"].get("forbidden_content", [])
            chapters = generated.get("chapters")
            if not isinstance(chapters, list) or not chapters:
                raise AutoDirectorError(
                    "PLAN_CHAPTERS_REQUIRED",
                    "章节规划为空；不会用通用默认章节冒充已批准计划。",
                )
            generated["chapters"] = [{**chapter, "forbidden_events": _merge_forbidden_events(chapter.get("forbidden_events"), forbidden_content)} for chapter in chapters]
            quality_errors = chapter_task_quality_errors(generated["chapters"])
            if quality_errors:
                raise AutoDirectorError(quality_errors[0]["code"], str(quality_errors[0]))
            errors = validate_plan_references(db, project.id, generated)
            if errors: raise AutoDirectorError("PLAN_REFERENCE_INVALID", str(errors))
            plan = persist_plan(
                db, project, generated,
                provider=getattr(result, "provider", "frozen-literary-experiment" if literary_experiment else None),
                model=getattr(result, "model", None),
                request_id=getattr(result, "request_id", None),
                report={"auto_director": True, "latency_ms": getattr(result, "latency_ms", 0), "generation_warning": generated.get("generation_warning")},
            )
            plan.status = StoryPlanStatus.APPROVED
            for planned_chapter in db.scalars(select(StoryPlanChapter).where(StoryPlanChapter.plan_id == plan.id)).all():
                planned_chapter.locked = True
            if not usage_events and result is not None:
                record_usage(result)
            metrics = self._tracked_metrics(usage_events)
            db.flush(); self._commit_step(step, {"plan_id": plan.id}, plan.id, **metrics); self._add_usage(run, step, db=db)
            db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
            run.context = {**(run.context or {}), "plan_id": plan.id}
            run.current_stage = AutoDirectorStage.STORY_MACRO
            run.next_action = "整书规划已保存；正在准备卷纲、章节任务和第一章世界运行。"
            return
        plan_id = step.output_payload["plan_id"]
        plan = db.get(StoryPlan, plan_id)
        if not plan:
            raise AutoDirectorError("STORY_PLAN_NOT_FOUND")
        run.context = {**(run.context or {}), "plan_id": plan_id}
        macro_step = self._step(db, run, AutoDirectorStage.STORY_MACRO, {"plan_id": plan_id, "macro_plan": plan.macro_plan or {}})
        if macro_step.status != AutoDirectorStepStatus.COMMITTED:
            self._commit_step(macro_step, {"plan_id": plan_id, "macro_plan": (plan.macro_plan or {})})
        volume_count = db.scalar(select(func.count(StoryPlanVolume.id)).where(StoryPlanVolume.plan_id == plan_id)) or 0
        volume_step = self._step(db, run, AutoDirectorStage.VOLUME_PLANNING, {"plan_id": plan_id, "volume_count": volume_count})
        if volume_step.status != AutoDirectorStepStatus.COMMITTED:
            self._commit_step(volume_step, {"plan_id": plan_id, "volume_count": volume_count})
        detail_step = self._step(db, run, AutoDirectorStage.CHAPTER_DETAIL, {"plan_id": plan_id, "chapter_number": int((run.context or {}).get("current_chapter_number", 1))})
        if detail_step.status != AutoDirectorStepStatus.COMMITTED:
            self._commit_step(detail_step, {"plan_id": plan_id, "chapter_count": db.scalar(select(func.count(StoryPlanChapter.id)).where(StoryPlanChapter.plan_id == plan_id)) or 0})
        chapter_number = int((run.context or {}).get("current_chapter_number", 1))
        plan_chapter = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.plan_id == plan_id, StoryPlanChapter.number == chapter_number))
        if not plan_chapter:
            plan_chapter, detail_result = self._generate_next_chapter_task(db, run, project, plan, chapter_number, framing)
            detail_step = self._step(db, run, AutoDirectorStage.CHAPTER_DETAIL, {"plan_id": plan_id, "chapter_number": chapter_number, "task_id": plan_chapter.id})
            if detail_step.status != AutoDirectorStepStatus.COMMITTED:
                metrics = self._tracked_metrics(detail_result)
                self._commit_step(detail_step, {"plan_id": plan_id, "chapter_number": chapter_number, "chapter_task_id": plan_chapter.id}, plan_chapter.id, **metrics)
                self._add_usage(run, detail_step, db=db)
        world_identity = {"plan_id": plan_id, "chapter_number": chapter_number, "plan_chapter_id": plan_chapter.id}
        scene_extension = (run.context or {}).get("chapter_scene_extension") or {}
        extending_current_chapter = int(scene_extension.get("chapter_number") or 0) == chapter_number
        if extending_current_chapter:
            world_identity["author_scene_extension_id"] = str(scene_extension.get("id") or fingerprint(scene_extension)[:16])
        world_step = self._step(db, run, AutoDirectorStage.CHAPTER_WINDOW_EXECUTION, world_identity) if durable_stages else None
        if world_step is not None and world_step.status == AutoDirectorStepStatus.COMMITTED:
            chapter = db.get(Chapter, world_step.output_artifact_id)
            if not chapter or not chapter.active or chapter.project_id != project.id or chapter.number != chapter_number:
                raise AutoDirectorError("CHAPTER_CHECKPOINT_INVALID")
        else:
            try:
                chapter = self._advance_chapter_world(db, run, project, plan_id, plan_chapter, detail_step, chapter_number, durable_stages=durable_stages)
            except Exception as exc:
                if not durable_stages:
                    raise
                from sqlalchemy.exc import OperationalError
                from .author_recovery import LostRunClaim, provider_failure
                if isinstance(exc, (LostRunClaim, OperationalError)) or getattr(exc, "code", None) in {"TOKEN_BUDGET_EXCEEDED", COST_BUDGET_EXCEEDED}:
                    raise
                # The runtime owns scene transactions and may already have
                # rolled back the first attempt to write this checkpoint.
                checkpoint = db.get(AutoDirectorStep, world_step.id) if world_step.id else None
                if checkpoint is None:
                    checkpoint = self._step(db, run, AutoDirectorStage.CHAPTER_WINDOW_EXECUTION, world_identity)
                self._fail(run, checkpoint, provider_failure(exc) or exc)
                return
            if chapter is None:
                return
            if world_step is not None:
                self._commit_step(world_step, {"chapter_id": chapter.id, "chapter_number": chapter_number}, chapter.id)
                run.current_chapter_id = chapter.id
                run.current_stage = AutoDirectorStage.CHAPTER_EXECUTION
                run.next_action = "本章场景已保存，下一检查点生成正文。"
                db.info["author_checkpoint_stage"] = AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
                return

        self._advance_chapter_prose(db, run, project, plan_id, chapter, chapter_number, durable_stages=durable_stages)

    @staticmethod
    def _pause_after_partial_chapter_world(
        run: AutoDirectorRun,
        branch: Any,
        autonomous_run_id: str,
        chapter_number: int,
        requested_scenes: int,
        committed_scenes: int,
        stop_reason: str | None,
    ) -> bool:
        if stop_reason != "STAGNATION_GUARD":
            return False

        context = dict(run.context or {})
        context["resume_stage"] = AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
        context["stop_requested"] = False
        context["autonomous_run_ids"] = list(dict.fromkeys([
            *(context.get("autonomous_run_ids") or []),
            autonomous_run_id,
        ]))
        context["chapter_world_partial_progress"] = {
            "chapter_number": chapter_number,
            "requested_scenes": requested_scenes,
            "committed_scenes": committed_scenes,
            "stop_reason": stop_reason,
        }
        if branch:
            context["chapter_world_branch_id"] = branch.id
            context["chapter_world_branch_status"] = enum_value(branch.status)

        run.context = context
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.pause_reason = "CHAPTER_SCENES_PARTIALLY_COMMITTED"
        run.next_action = (
            f"第 {chapter_number} 章已保存 {committed_scenes}/{requested_scenes} 个场景，"
            "触发停滞保护。继续时从已保存的分支检查点恢复。"
        )
        return True

    def _advance_chapter_world(self, db: Session, run: AutoDirectorRun, project: Project, plan_id: str, plan_chapter: StoryPlanChapter, detail_step: AutoDirectorStep, chapter_number: int, *, durable_stages: bool) -> Chapter | None:
        scene_extension = (run.context or {}).get("chapter_scene_extension") or {}
        extending_current_chapter = int(scene_extension.get("chapter_number") or 0) == chapter_number
        planning_task = self._runtime_chapter_task(
            run,
            chapter_task_context(db, project.id, chapter_number, required=True),
        )
        branch_service = None
        branch = None
        branch_enabled = run.run_mode in {"AUTHOR_GUIDED_VOLUME", "FULL_AUTO"}
        if branch_enabled:
            from .chapter_world_branch import ChapterWorldBranchService
            from .director import DirectorContextBuilder
            branch_service = ChapterWorldBranchService()
            formal_history_fingerprint = DirectorContextBuilder().build(
                db, project.id, planning_task=planning_task,
            )["current_history_fingerprint"]
            branch = branch_service.get_or_create(
                db, project.id, run.id, chapter_number,
                history_fingerprint=formal_history_fingerprint,
            )
            branch_service.activate(db, branch)
            run.context = {
                **(run.context or {}),
                "chapter_world_branch_id": branch.id,
                "chapter_world_branch_status": enum_value(branch.status),
            }
        existing_chapter = db.scalar(select(Chapter).where(Chapter.project_id == project.id, Chapter.number == chapter_number, Chapter.active.is_(True)))
        # A recovered chapter that already has a committed scene can proceed
        # to Writer. A brand-new chapter retains the configured scene budget
        # so its formal chapter projection is complete.
        max_scene_count = max(1, NarrativeStructureConfig.resolve(project).chapter_max_scenes)
        existing_scene_count = (
            len(branch.scene_ids or []) if branch
            else len(existing_chapter.source_scene_ids or []) if existing_chapter
            else 0
        )
        chapter_scene_budget = max_scene_count if extending_current_chapter else max(1, max_scene_count - 1)
        if extending_current_chapter:
            remaining_chapter_scenes = chapter_scene_budget - existing_scene_count
            if remaining_chapter_scenes < 1:
                raise AutoDirectorError("CHAPTER_SCENE_BUDGET_EXHAUSTED")
            requested_extension_scenes = max(1, int(scene_extension.get("scene_budget") or 1))
            scene_count = min(remaining_chapter_scenes, requested_extension_scenes)
        else:
            scene_count = 1 if existing_scene_count else chapter_scene_budget
        scene_step = None
        autonomous_run_ids = []
        if run.status != AutoDirectorRunStatus.RUNNING or (run.context or {}).get("stop_requested"):
            run.next_action = "已在场景检查点暂停，继续后恢复下一场景。"
            return
        scene_events: list[dict[str, Any]] = []
        def collect_scene_usage(event: dict[str, Any]) -> None:
            scene_events.append(dict(event))
            db.info["auto_pending_total_tokens"] = int(db.info.get("auto_pending_total_tokens") or 0) + int(event.get("total_tokens") or 0)
            unknown_calls = int(event.get("unknown_usage_calls") or 0)
            if unknown_calls:
                from .author_recovery import unknown_call_reserve
                db.info["auto_pending_reserved_tokens"] = int(db.info.get("auto_pending_reserved_tokens") or 0) + unknown_call_reserve(run) * unknown_calls

        def persist_scene_usage(session: Session) -> None:
            if not scene_events:
                return
            metrics = {
                "calls": sum(int(item.get("calls", 0) or 0) for item in scene_events),
                "prompt_tokens": sum(int(item.get("prompt_tokens", 0) or 0) for item in scene_events),
                "completion_tokens": sum(int(item.get("completion_tokens", 0) or 0) for item in scene_events),
                "total_tokens": sum(int(item.get("total_tokens", 0) or 0) for item in scene_events),
                "unknown_usage_calls": sum(int(item.get("unknown_usage_calls", 0) or 0) for item in scene_events),
                "usage_status": "UNKNOWN" if any(item.get("usage_status") == "UNKNOWN" for item in scene_events) else "CONFIRMED",
                "latency_ms": sum(int(item.get("latency_ms", 0) or 0) for item in scene_events),
                "provider": ",".join(sorted({str(item.get("provider")) for item in scene_events if item.get("provider")})),
                "model": ",".join(sorted({str(item.get("model")) for item in scene_events if item.get("model")})),
            }
            self._merge_step_usage(detail_step, metrics)
            self._add_usage_metrics(run, metrics, db=session)
            failure_codes = sorted({str(item.get("error_code")) for item in scene_events if item.get("error_code")})
            context = dict(run.context or {})
            if failure_codes:
                context["last_persisted_failure_usage"] = {
                    "stage": AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value,
                    "error_codes": failure_codes,
                    "calls": metrics["calls"],
                    "unknown_usage_calls": metrics["unknown_usage_calls"],
                }
            else:
                context.pop("last_persisted_failure_usage", None)
            run.context = context
            scene_events.clear()
            session.info["auto_pending_total_tokens"] = 0
            session.info["auto_pending_reserved_tokens"] = 0

        db.info["author_scene_usage_flush"] = persist_scene_usage
        base_runtime_request_id = f"{run.id}-chapter-{chapter_number}"
        context = run.context or {}
        candidate_restarts = context.get("chapter_candidate_restarts") or {}
        restart_count = int(candidate_restarts.get(str(chapter_number), 0))
        legacy_context_refreshes = context.get("chapter_context_refreshes") or {}
        legacy_refresh_count = int(legacy_context_refreshes.get(str(chapter_number), 0))
        if extending_current_chapter:
            extension_id = str(scene_extension.get("id") or fingerprint(scene_extension)[:16])
            extension_request_id = f"{base_runtime_request_id}-author-extension-{extension_id}"
            runtime_request_id = (
                f"{extension_request_id}-candidate-restart-{restart_count}"
                if restart_count else extension_request_id
            )
        elif restart_count:
            runtime_request_id = f"{base_runtime_request_id}-candidate-restart-{restart_count}"
        elif legacy_refresh_count:
            runtime_request_id = f"{base_runtime_request_id}-context-refresh-{legacy_refresh_count}"
        else:
            runtime_request_id = base_runtime_request_id
        existing_autonomous = db.scalar(select(AutonomousWorldRun).where(
            AutonomousWorldRun.project_id == project.id,
            AutonomousWorldRun.client_request_id == runtime_request_id,
        ))
        requested_scene_count = scene_count
        if existing_autonomous and branch:
            prior_step = db.scalar(select(AutonomousWorldStep).where(
                AutonomousWorldStep.run_id == existing_autonomous.id,
                AutonomousWorldStep.scene_id.is_(None),
            ).order_by(AutonomousWorldStep.ordinal.desc()))
            resolved_pending_information = self._pending_world_information_resolved(db, prior_step)
            from .chapter_world_branch import ChapterWorldBranchService
            confirmed_pending_context = ChapterWorldBranchService().has_confirmed_world_resolution_context(
                branch,
                prior_step.performance_id if prior_step else None,
                self._pending_world_resolution_turn_id(db, prior_step),
            )
            resolved_character_decision = self._pending_character_decision_resolved(db, prior_step)
            can_restart_candidate = self._should_restart_chapter_candidate(
                existing_autonomous,
                prior_step,
                resolved_pending_information=resolved_pending_information,
                confirmed_pending_context=confirmed_pending_context,
                resolved_character_decision=resolved_character_decision,
            )
            if can_restart_candidate:
                runtime_service = AutonomousWorldLoopService()
                runtime_request_id, scene_count = self._restart_runtime_after_candidate_failure(
                    db,
                    run,
                    chapter_number,
                    branch,
                    existing_autonomous,
                    runtime_service,
                    runtime_request_id,
                    chapter_scene_budget,
                )
                existing_autonomous = None
        if durable_stages and existing_autonomous:
            # An interrupted chapter may already have a partial scene prefix.
            scene_count = existing_autonomous.scene_budget
        runtime_config = {"auto_director_run_id": run.id, "plan_id": plan_id, "plan_chapter_id": plan_chapter.id, "chapter_number": chapter_number, "planning_task": planning_task}
        if branch:
            runtime_config["chapter_world_branch_id"] = branch.id
        autonomous = existing_autonomous or AutonomousWorldLoopService().create_run(db, project.id, scene_budget=scene_count, max_turns_per_scene=2, performance_mode="LLM", resolver_mode="LLM", config=runtime_config, client_request_id=runtime_request_id)
        if existing_autonomous and branch:
            existing_config = dict(existing_autonomous.config or {})
            existing_branch_id = existing_config.get("chapter_world_branch_id")
            if existing_branch_id and existing_branch_id != branch.id:
                raise AutoDirectorError("CHAPTER_WORLD_BRANCH_RUNTIME_MISMATCH")
            if not existing_branch_id:
                existing_autonomous.config = {**existing_config, "chapter_world_branch_id": branch.id}
                AutonomousWorldLoopService()._refresh_run_fingerprint(db, existing_autonomous)
        db.flush()
        autonomous_run_ids.append(autonomous.id)
        runtime_live = self._live_begin(run, f"第 {chapter_number} 章：角色 Agent 与世界运行", "WORLD_RUNTIME")
        live_execution_broker.phase(runtime_live, "AGENT_ACTING", "角色 Agent 正在根据目标、记忆和世界边界行动")
        try:
            runtime = AutonomousWorldLoopService()
            # A resolver may correctly decline an action when a legacy project
            # has only prose boundaries. Supply a canonical runtime anchor and
            # resume the same persisted scene once; do not regenerate it.
            paused_runtime_step = db.scalar(select(AutonomousWorldStep).where(
                AutonomousWorldStep.run_id == autonomous.id,
                AutonomousWorldStep.scene_id.is_(None),
            ).order_by(AutonomousWorldStep.ordinal.desc()))
            resolved_pending_information = self._pending_world_information_resolved(db, paused_runtime_step)
            confirmed_pending_context = (
                ChapterWorldBranchService().has_confirmed_world_resolution_context(
                    branch,
                    paused_runtime_step.performance_id if paused_runtime_step else None,
                    self._pending_world_resolution_turn_id(db, paused_runtime_step),
                )
                if branch
                else False
            )
            runtime_needs_context = (
                enum_value(autonomous.status) == "PAUSED"
                and autonomous.stop_reason in {"WORLD_INFORMATION_MISSING", "AUTONOMY_SCENE_FAILED"}
                and paused_runtime_step is not None
                and paused_runtime_step.stop_reason == "WORLD_INFORMATION_MISSING"
                and not resolved_pending_information
                and not confirmed_pending_context
            )
            if runtime_needs_context:
                if branch:
                    raise AutoDirectorError("CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED", "The chapter branch is waiting for author-confirmed world context.")
                self._seed_runtime_context(db, run, project, chapter_number, planning_task)
                self._resume_runtime_after_auto_context_seed(db, runtime, autonomous)
            elif enum_value(autonomous.status) == "BLOCKED" and autonomous.stop_reason == "AUTONOMY_BASELINE_CHANGED" and int(autonomous.committed_scene_count or 0) == 0:
                self._resume_runtime_after_verified_context_seed(
                    db,
                    run,
                    chapter_number,
                    branch,
                    runtime,
                    autonomous,
                )
            elif self._resumable_autonomy_scene_failure(autonomous, paused_runtime_step):
                runtime.resume(db, autonomous.id)
            elif enum_value(autonomous.status) == "PAUSED":
                resolved_character_decision = self._pending_character_decision_resolved(
                    db,
                    paused_runtime_step,
                )
                if autonomous.stop_reason in {
                    "WORLD_RESOLUTION_REJECTED",
                    "CHAPTER_TASK_CONTRACT_FAILED",
                } or (autonomous.stop_reason == "WORLD_INFORMATION_MISSING" and resolved_pending_information) or (
                    autonomous.stop_reason == "CHARACTER_DECISION_REJECTED" and resolved_character_decision
                ) or (
                    autonomous.stop_reason == "WORLD_INFORMATION_MISSING" and confirmed_pending_context
                ):
                    runtime.resume(db, autonomous.id)
                else:
                    from .author_recovery import recoverable_provider_failure
                    last_error = self._runtime_provider_error(autonomous.last_error_code, autonomous.last_error_detail)
                    if last_error and (last_error.code in {"TOKEN_BUDGET_EXCEEDED", COST_BUDGET_EXCEEDED, "MODEL_OUTPUT_INVALID"} or recoverable_provider_failure(last_error)):
                        runtime.resume(db, autonomous.id)
            result = runtime.advance(
                db,
                autonomous.id,
                max_scenes=scene_count,
                request_key=runtime_request_id,
                request_offset=0,
                usage_collector=collect_scene_usage,
            )
            if result.get("run", {}).get("stop_reason") == "WORLD_INFORMATION_MISSING":
                if branch:
                    raise AutoDirectorError("CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED", "The chapter branch is waiting for author-confirmed world context.")
                self._seed_runtime_context(db, run, project, chapter_number, planning_task)
                self._resume_runtime_after_auto_context_seed(db, runtime, autonomous)
                result = runtime.advance(
                    db,
                    autonomous.id,
                    max_scenes=scene_count,
                    request_key=runtime_request_id,
                    request_offset=0,
                    usage_collector=collect_scene_usage,
                )
            self._live_complete(runtime_live, "角色行动与世界裁定已暂存，正在形成待审核章节")
        except Exception as exc:
            persist_scene_usage(db)
            db.info.pop("author_scene_usage_flush", None)
            self._live_fail(runtime_live, exc)
            raise
        else:
            persist_scene_usage(db)
            db.info.pop("author_scene_usage_flush", None)
        committed_scene_steps = [item for item in result.get("steps", []) if item.get("scene_id")]
        scene_step = committed_scene_steps[-1] if committed_scene_steps else None
        if len(committed_scene_steps) < scene_count:
            runtime_error = self._runtime_provider_error((result.get("run") or {}).get("last_error_code"), autonomous.last_error_detail)
            if runtime_error:
                raise runtime_error
            if self._pause_after_partial_chapter_world(
                run,
                branch,
                autonomous.id,
                chapter_number,
                scene_count,
                len(committed_scene_steps),
                (result.get("run") or {}).get("stop_reason"),
            ):
                db.info["author_checkpoint_stage"] = AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
                return None
            stop_reason = (result.get("run") or {}).get("stop_reason") or "UNKNOWN"
            raise AutoDirectorError(
                "CHAPTER_SCENE_NOT_COMMITTED",
                f"Committed {len(committed_scene_steps)} of {scene_count} requested scenes (stop_reason={stop_reason}).",
            )
        run.context = {**(run.context or {}), "autonomous_run_ids": list(dict.fromkeys([*(run.context or {}).get("autonomous_run_ids", []), *autonomous_run_ids]))}
        if branch:
            branch.status = __import__("app.models", fromlist=["ChapterWorldBranchStatus"]).ChapterWorldBranchStatus.READY
            branch.chapter_structure_fingerprint = fingerprint({
                "branch_id": branch.id,
                "chapter_id": branch.chapter_id,
                "base_world_fingerprint": branch.base_world_fingerprint,
                "current_fingerprint": branch.current_fingerprint,
                "scene_ids": branch.scene_ids,
            })
            run.context = {**(run.context or {}), "chapter_world_branch_id": branch.id, "chapter_world_branch_status": "READY"}
            chapter = db.get(Chapter, branch.chapter_id)
            if chapter and chapter.world_branch_id == branch.id:
                chapter.structure_fingerprint = branch.chapter_structure_fingerprint
        else:
            chapter = db.scalar(select(Chapter).where(Chapter.project_id == project.id, Chapter.number == chapter_number, Chapter.active.is_(True)))
        if not chapter:
            raise AutoDirectorError("CHAPTER_FORMATION_FAILED")
        return chapter

    @staticmethod
    def _runtime_provider_error(code: str | None, detail: dict[str, Any] | None) -> ModelProviderError | None:
        if code in {
            "MODEL_TIMEOUT",
            "MODEL_RATE_LIMITED",
            "MODEL_AUTH_FAILED",
            "MODEL_UPSTREAM_ERROR",
            "MODEL_PROVIDER_NOT_CONFIGURED",
            "MODEL_PROVIDER_UNSUPPORTED",
            MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
            MODEL_CREDENTIAL_INVALID,
            "MODEL_OUTPUT_INVALID",
            "TOKEN_BUDGET_EXCEEDED",
            COST_BUDGET_EXCEEDED,
        }:
            detail = detail or {}
            accounted_calls = detail.get("accounted_calls")
            if accounted_calls is None and code in {
                MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
                MODEL_CREDENTIAL_INVALID,
            }:
                accounted_calls = 0
            return ModelProviderError(
                code,
                upstream_status=detail.get("upstream_status"),
                retry_after=detail.get("retry_after"),
                accounted_calls=1 if accounted_calls is None else accounted_calls,
            )
        return None

    def _advance_chapter_prose(self, db: Session, run: AutoDirectorRun, project: Project, plan_id: str, chapter: Chapter, chapter_number: int, *, durable_stages: bool) -> None:
        branch_id = (run.context or {}).get("chapter_world_branch_id")
        if branch_id:
            from .chapter_world_branch import ChapterWorldBranchService
            from .models import ChapterWorldBranch
            branch = db.get(ChapterWorldBranch, branch_id)
            if not branch or branch.chapter_id != chapter.id:
                raise AutoDirectorError("CHAPTER_WORLD_BRANCH_NOT_FOUND")
            ChapterWorldBranchService().activate(db, branch)
        from .writer import WriterChapterSourceBuilder
        writer_source = WriterChapterSourceBuilder().build(db, chapter.id)
        run.current_chapter_id = chapter.id
        run.current_stage = AutoDirectorStage.CHAPTER_EXECUTION
        request = run.context.get("request") or {}
        planning_task = chapter_task_context(db, project.id, chapter_number, required=True) or {}
        pov_character_id = self._writer_pov_character_override(
            request,
            planning_task,
            run.context.get("foundation") or {},
        )
        author_pov = request.get("pov")
        writer_request = {
            "pov_mode": author_pov or planning_task.get("pov_mode"),
            "pov_character_id": pov_character_id,
        }
        if run.settings.get("literary_experiment"):
            writer_request["literary_experiment"] = {
                **run.settings["literary_experiment"],
                "chapter_number": chapter_number,
            }
        writer_preview = WriterProjectionService().preview(db, chapter.id, writer_request)
        writer_step = self._step(
            db,
            run,
            AutoDirectorStage.CHAPTER_EXECUTION,
            self._writer_checkpoint_input(
                chapter.id,
                plan_id,
                writer_source["source_fingerprint"],
                writer_preview["writer_context_fingerprint"],
            ),
        )
        if writer_step.status != AutoDirectorStepStatus.COMMITTED:
            self._check_budget(run)
            settings = get_settings(); route = ModelRouter().resolve(db, project.id, settings, "WRITER")
            key = ProviderCredentialResolver().generation_key(db, project.id, settings)
            writer_provider = _UsageTrackingProvider(self._routed_provider(db, project.id, settings, route, key), db.info.get("author_model_call_guard"), self._pending_usage_callback(db, run))
            writer_live = self._live_begin(run, f"第 {chapter_number} 章：正文写作", "WRITER", provider=route.provider, model=route.model)
            live_execution_broker.phase(writer_live, "WRITING", "Writer 正在依据角色 Agent 行动和章节任务生成正文")
            try:
                # A retry must create one new, traceable draft attempt. Reusing
                # the initial request key would deterministically return its
                # persisted FAILED draft without making another model call.
                writer_request_key = self._writer_request_key(
                    run.id,
                    chapter_number,
                    writer_source["source_fingerprint"],
                    writer_preview["writer_context_fingerprint"],
                    writer_step.attempt,
                )
                writer_request["idempotency_key"] = writer_request_key
                draft = WriterProjectionService().render(db, chapter.id, writer_request, provider=writer_provider, model=route.model, settings=settings)
                self._live_complete(writer_live, "正文草稿已生成，正在进入质量审计")
            except Exception as exc:
                self._live_fail(writer_live, exc)
                failure_metrics = self._tracked_metrics(writer_provider)
                if failure_metrics["calls"]:
                    self._persist_usage_metrics(db, run, writer_step, failure_metrics)
                raise
            if draft.status not in {WriterDraftStatus.VALIDATED, WriterDraftStatus.ADOPTED}:
                failure = writer_provider.last_error
                failure_metrics = self._tracked_metrics(writer_provider)
                if failure_metrics["calls"]:
                    self._persist_usage_metrics(db, run, writer_step, failure_metrics)
                message = "正文稿未通过 Writer 验证。" if durable_stages else str(draft.validation_report)
                self._fail(run, writer_step, failure or AutoDirectorError("WRITER_DRAFT_FAILED", message))
                return
            metrics = self._tracked_metrics(writer_provider)
            self._commit_step(writer_step, {"draft_id": draft.id, "chapter_id": chapter.id}, draft.id, **metrics); self._add_usage(run, writer_step, db=db)
            db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
            if durable_stages:
                run.current_stage = AutoDirectorStage.QUALITY_REVIEW
                run.next_action = "正文草稿已保存，下一检查点运行质量审核。"
                db.info["author_checkpoint_stage"] = AutoDirectorStage.CHAPTER_EXECUTION.value
                return
        draft_id = writer_step.output_payload["draft_id"]
        repair_target = self._quality_repair_review_target(db, run, chapter) if durable_stages else None
        repair_of = None
        if repair_target:
            repair_draft, repair_of = repair_target
            draft_id = repair_draft.id
        assessment, review_completed = self._review_chapter_draft(
            db,
            run,
            project,
            chapter,
            chapter_number,
            draft_id,
            durable_stages=durable_stages,
            repair_of=repair_of,
        )
        if assessment is None:
            return
        if durable_stages:
            if review_completed:
                run.current_stage = AutoDirectorStage.QUALITY_REPAIR if enum_value(assessment.status) == "REPAIR_REQUIRED" else AutoDirectorStage.AUTHOR_ADOPTION
                run.next_action = "质量报告已保存，下一检查点处理审核结果。"
                db.info["author_checkpoint_stage"] = AutoDirectorStage.QUALITY_REVIEW.value
                return
            assessment = self._recovered_quality_checkpoint(db, run, chapter, assessment)
            self._finish_recovered_chapter(db, run, project, chapter, chapter_number, assessment)
            return
        self._finish_chapter(db, run, project, chapter_number, assessment)

    def _review_chapter_draft(self, db: Session, run: AutoDirectorRun, project: Project, chapter: Chapter, chapter_number: int, draft_id: str, *, durable_stages: bool, repair_of: ChapterQualityAssessment | None = None) -> tuple[ChapterQualityAssessment | None, bool]:
        run.current_stage = AutoDirectorStage.QUALITY_REVIEW
        quality_step = self._step(db, run, AutoDirectorStage.QUALITY_REVIEW, {
            "draft_id": draft_id,
            "review_protocol": QUALITY_REVIEW_CHECKPOINT_PROTOCOL,
        })
        existing_assessment_id = (quality_step.output_payload or {}).get("assessment_id")
        existing_assessment = db.get(ChapterQualityAssessment, existing_assessment_id) if existing_assessment_id else None
        if quality_step.status == AutoDirectorStepStatus.COMMITTED and existing_assessment and enum_value(existing_assessment.status) == "FAILED":
            # A critic upstream failure is recoverable. Reopen the checkpoint
            # so a later worker pass can make a fresh provider request.
            quality_step.status = AutoDirectorStepStatus.RUNNING
            quality_step.attempt += 1
            quality_step.started_at = datetime.utcnow()
        review_completed = quality_step.status != AutoDirectorStepStatus.COMMITTED
        provider_error = None
        if review_completed:
            self._check_budget(run)
            settings = get_settings(); route = ModelRouter().resolve(db, project.id, settings, "CRITIC")
            key = ProviderCredentialResolver().generation_key(db, project.id, settings)
            draft = db.get(ChapterWriterDraft, draft_id)
            if not draft:
                raise AutoDirectorError("WRITER_DRAFT_NOT_FOUND")
            critic_provider = _UsageTrackingProvider(self._routed_provider(db, project.id, settings, route, key), db.info.get("author_model_call_guard"), self._pending_usage_callback(db, run))
            critic_live = self._live_begin(run, f"第 {chapter_number} 章：质量审计", "CRITIC", provider=route.provider, model=route.model)
            live_execution_broker.phase(critic_live, "REVIEWING", "质量 Agent 正在审计任务覆盖、连续性和正文问题")
            try:
                draft = db.get(ChapterWriterDraft, draft_id)
                if not draft:
                    raise AutoDirectorError("WRITER_DRAFT_NOT_FOUND")
                request = {"idempotency_key": self._quality_request_key(run.id, chapter_number, draft.id, draft.content_fingerprint, quality_step.attempt)}
                if repair_of is not None:
                    from .quality import _assessment_explicit_overrides
                    request = {"idempotency_key": self._quality_request_key(run.id, chapter_number, draft.id, draft.content_fingerprint, quality_step.attempt, repair=True), "config": _assessment_explicit_overrides(repair_of.quality_config)}
                assessment = QualityGateService().assess(db, chapter.id, request, provider=critic_provider, model=route.model, settings=settings, draft=draft, require_current=False)
                self._live_complete(critic_live, f"质量审计完成：{enum_value(assessment.status)}")
            except Exception as exc:
                self._live_fail(critic_live, exc)
                metrics = self._tracked_metrics(critic_provider)
                if metrics["calls"]:
                    self._persist_usage_metrics(db, run, quality_step, metrics)
                raise
            metrics = self._tracked_metrics(critic_provider)
            self._commit_step(quality_step, {"assessment_id": assessment.id, "status": enum_value(assessment.status)}, assessment.id, **metrics); self._add_usage(run, quality_step, db=db)
            db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
            provider_error = critic_provider.last_error if durable_stages else None
        assessment = db.get(ChapterQualityAssessment, quality_step.output_payload["assessment_id"])
        if assessment is None:
            raise AutoDirectorError("QUALITY_CHECKPOINT_INVALID")
        if assessment and enum_value(assessment.status) == "FAILED":
            reason = (assessment.decision_reason_codes or ["QUALITY_ASSESSMENT_FAILED"])[0]
            self._fail(run, quality_step, provider_error or AutoDirectorError(reason, "质量审核未完成，请重试当前审核检查点。"))
            return None, False
        return assessment, review_completed

    def _finish_recovered_chapter(self, db: Session, run: AutoDirectorRun, project: Project, chapter: Chapter, chapter_number: int, assessment: ChapterQualityAssessment) -> None:
        if enum_value(assessment.status) == "REPAIR_REQUIRED":
            original = assessment
            repair_step = self._prepare_recovered_repair(db, run, project, chapter_number, original)
            if repair_step is None:
                return
            repair_draft_id = (repair_step.output_payload or {}).get("draft_id")
            if repair_draft_id:
                assessment, review_completed = self._review_chapter_draft(db, run, project, chapter, chapter_number, repair_draft_id, durable_stages=True, repair_of=original)
                if assessment is None:
                    return
                if review_completed:
                    run.context = {
                        **(run.context or {}),
                        "quality_repair_checkpoint": {
                            "chapter_id": chapter.id,
                            "assessment_id": assessment.id,
                            "draft_id": assessment.writer_draft_id,
                        },
                    }
                    run.current_stage = AutoDirectorStage.AUTHOR_ADOPTION
                    run.next_action = "修复稿审核已保存，下一检查点处理审核结果。"
                    db.info["author_checkpoint_stage"] = AutoDirectorStage.QUALITY_REVIEW.value
                    return

        run.current_stage = AutoDirectorStage.AUTHOR_ADOPTION
        if enum_value(assessment.status) != "PASS":
            run.status = AutoDirectorRunStatus.PAUSED
            run.pause_reason = "QUALITY_REVIEW_REQUIRED"
            run.next_action = "本章未通过审核，请查看质量报告并处理后继续。"
            return
        adoption_step = self._step(db, run, AutoDirectorStage.AUTHOR_ADOPTION, {"assessment_id": assessment.id, "draft_id": assessment.writer_draft_id})
        if adoption_step.status != AutoDirectorStepStatus.COMMITTED:
            with db.begin_nested():
                run.context = {**(run.context or {}), "adopt_draft_id": assessment.writer_draft_id}
                self.adopt_chapter(db, run)
                self._commit_step(adoption_step, {"draft_id": assessment.writer_draft_id, "assessment_id": assessment.id, "chapter_id": chapter.id}, chapter.id)
                context = dict(run.context or {})
                context.pop("adopt_draft_id", None)
                context.pop("quality_repair_checkpoint", None)
                run.context = context
            db.info["author_checkpoint_stage"] = AutoDirectorStage.AUTHOR_ADOPTION.value

    def _prepare_recovered_repair(self, db: Session, run: AutoDirectorRun, project: Project, chapter_number: int, assessment: ChapterQualityAssessment) -> AutoDirectorStep | None:
        run.current_stage = AutoDirectorStage.QUALITY_REPAIR
        step, repair_count = self._quality_repair_checkpoint(db, run, assessment)
        if repair_count >= self._max_repairs(run):
            repair_steps = sorted(
                (
                    item for item in self._steps(db, run)
                    if item.stage == AutoDirectorStage.QUALITY_REPAIR
                    and item.status == AutoDirectorStepStatus.COMMITTED
                    and (item.output_payload or {}).get("draft_id")
                ),
                key=lambda item: (item.completed_at or item.created_at or datetime.min, item.id),
            )
            for candidate in reversed(repair_steps):
                draft_id = (candidate.output_payload or {}).get("draft_id")
                draft = db.get(ChapterWriterDraft, draft_id) if draft_id else None
                if (
                    draft
                    and draft.chapter_id == assessment.chapter_id
                    and enum_value(draft.status) in {WriterDraftStatus.VALIDATED.value, WriterDraftStatus.ADOPTED.value}
                ):
                    return candidate
        if step.status == AutoDirectorStepStatus.COMMITTED:
            return step
        if repair_count >= self._max_repairs(run):
            self._commit_step(step, {"skipped": True, "debt": "MAX_REPAIRS_REACHED"})
            return step
        self._check_budget(run)
        settings = get_settings()
        route = ModelRouter().resolve(db, project.id, settings, "REPAIR")
        key = ProviderCredentialResolver().generation_key(db, project.id, settings)
        provider = _UsageTrackingProvider(self._routed_provider(db, project.id, settings, route, key), db.info.get("author_model_call_guard"), self._pending_usage_callback(db, run))
        try:
            draft, _ = QualityRepairService().repair(db, assessment.id, {"idempotency_key": f"{run.id}-chapter-{chapter_number}-repair-{repair_count + 1}-attempt-{step.attempt}"}, repair_provider=provider, repair_model=route.model, settings=settings, assess_child=False, repair_attempt_limit=self._max_repairs(run))
        except Exception as exc:
            if getattr(exc, "code", None) != "QUALITY_REPAIR_LIMIT_REACHED":
                metrics = self._tracked_metrics(provider)
                if metrics["calls"]:
                    self._persist_usage_metrics(db, run, step, metrics)
                raise
            self._commit_step(step, {"skipped": True, "debt": "MAX_REPAIRS_REACHED"})
            return step
        metrics = self._tracked_metrics(provider)
        if provider.last_error:
            self._merge_step_usage(step, metrics)
            self._add_usage_metrics(run, metrics, db=db)
            self._fail(run, step, provider.last_error)
            return None
        valid = enum_value(draft.status) == "VALIDATED"
        self._commit_step(step, {"draft_id": draft.id if valid else None, "rejected_draft_id": None if valid else draft.id}, draft.id, **metrics)
        self._add_usage(run, step, db=db)
        db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
        db.info["author_checkpoint_stage"] = AutoDirectorStage.QUALITY_REPAIR.value
        run.current_stage = AutoDirectorStage.QUALITY_REVIEW if valid else AutoDirectorStage.AUTHOR_ADOPTION
        run.next_action = "修复稿已保存，下一检查点处理修复结果。"
        return None

    def _finish_chapter(self, db: Session, run: AutoDirectorRun, project: Project, chapter_number: int, assessment: ChapterQualityAssessment) -> None:
        if assessment and enum_value(assessment.status) == "REPAIR_REQUIRED":
            run.current_stage = AutoDirectorStage.QUALITY_REPAIR
            repair_step, repair_count = self._quality_repair_checkpoint(db, run, assessment)
            if repair_step.status != AutoDirectorStepStatus.COMMITTED:
                if repair_count >= self._max_repairs(run):
                    self._commit_step(repair_step, {"skipped": True, "debt": "MAX_REPAIRS_REACHED"})
                    run.context = {**(run.context or {}), "quality_debts": [*(run.context or {}).get("quality_debts", []), "MAX_REPAIRS_REACHED"]}
                else:
                    try:
                        self._check_budget(run)
                        settings = get_settings(); repair_route = ModelRouter().resolve(db, project.id, settings, "REPAIR"); critic_route = ModelRouter().resolve(db, project.id, settings, "CRITIC"); key = ProviderCredentialResolver().generation_key(db, project.id, settings)
                        usage_callback = self._pending_usage_callback(db, run)
                        repair_provider = _UsageTrackingProvider(self._routed_provider(db, project.id, settings, repair_route, key), db.info.get("author_model_call_guard"), usage_callback)
                        repair_critic_provider = _UsageTrackingProvider(self._routed_provider(db, project.id, settings, critic_route, key), db.info.get("author_model_call_guard"), usage_callback)
                        draft, repaired = QualityRepairService().repair(db, assessment.id, {"idempotency_key": f"{run.id}-chapter-{chapter_number}-repair-{repair_count + 1}"}, repair_provider=repair_provider, repair_model=repair_route.model, critic_provider=repair_critic_provider, critic_model=critic_route.model, settings=settings, repair_attempt_limit=self._max_repairs(run))
                        metrics = self._tracked_metrics(repair_provider, repair_critic_provider)
                        provider_error = repair_provider.last_error or repair_critic_provider.last_error
                        if provider_error and (is_transient(provider_error.code, provider_error.upstream_status) or provider_error.code in {"TOKEN_BUDGET_EXCEEDED", COST_BUDGET_EXCEEDED}):
                            self._persist_usage_metrics(db, run, repair_step, metrics)
                            raise provider_error
                        self._commit_step(repair_step, {"draft_id": draft.id, "assessment_id": repaired.id if repaired else None}, draft.id, **metrics); self._add_usage(run, repair_step, db=db)
                        db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
                    except Exception as repair_exc:
                        failure = provider_failure(repair_exc)
                        if failure and (is_transient(failure.code, failure.upstream_status) or failure.code in {"TOKEN_BUDGET_EXCEEDED", COST_BUDGET_EXCEEDED}):
                            raise failure
                        repair_metrics = self._tracked_metrics(repair_provider, repair_critic_provider)
                        if repair_metrics["calls"] and repair_step.status != AutoDirectorStepStatus.COMMITTED:
                            self._commit_step(repair_step, {"skipped": True, "debt": "REPAIR_FAILED", "error": str(repair_exc)[:500]}, **repair_metrics)
                            self._add_usage(run, repair_step, db=db)
                        else:
                            self._commit_step(repair_step, {"skipped": True, "debt": "REPAIR_FAILED", "error": str(repair_exc)[:500]})
                        db.info["auto_pending_total_tokens"] = 0; db.info["auto_pending_reserved_tokens"] = 0
                        run.context = {**(run.context or {}), "quality_debts": [*(run.context or {}).get("quality_debts", []), "REPAIR_FAILED"]}
        run.current_stage = AutoDirectorStage.AUTHOR_ADOPTION
        run.next_action = "质量门通过后自动采用正文并准备下一章。"
        if assessment and enum_value(assessment.status) == "PASS":
            self.adopt_chapter(db, run)
        elif assessment and enum_value(assessment.status) == "REPAIR_REQUIRED":
            repaired_step = self._steps(db, run)
            repair_payload = None
            for item in reversed(repaired_step):
                payload = item.output_payload or {}
                if item.stage != AutoDirectorStage.QUALITY_REPAIR or item.status != AutoDirectorStepStatus.COMMITTED or not payload.get("draft_id"):
                    continue
                repaired_draft = db.get(ChapterWriterDraft, payload["draft_id"])
                if repaired_draft and repaired_draft.chapter_id == chapter.id:
                    repair_payload = payload
                    break
            repaired_assessment = db.get(ChapterQualityAssessment, repair_payload.get("assessment_id")) if repair_payload else None
            if (
                repaired_assessment
                and repaired_assessment.chapter_id == chapter.id
                and enum_value(repaired_assessment.status) == "PASS"
            ):
                run.context = {**(run.context or {}), "adopt_draft_id": repair_payload["draft_id"]}
                self.adopt_chapter(db, run)
            else:
                if (run.context or {}).get("chapter_world_branch_id"):
                    run.status = AutoDirectorRunStatus.BLOCKED
                    run.current_stage = AutoDirectorStage.BLOCKED
                    run.pause_reason = "QUALITY_REVIEW_REQUIRED"
                    run.next_action = "本章分支仍未通过审核；请处理质量报告后再发布本章世界变化。"
                else:
                    self._record_quality_debt_and_advance(run)

    @staticmethod
    def _record_quality_debt_and_advance(run: AutoDirectorRun) -> None:
        """Keep an imperfect draft visible without stalling the book queue."""
        debt = "QUALITY_GATE_NOT_PASS"
        context = run.context or {}
        existing_debts = [str(item) for item in context.get("quality_debts", [])]
        if debt not in existing_debts:
            existing_debts.append(debt)
        number = int(context.get("current_chapter_number", 1))
        generated_this_run = int(context.get("generated_this_run", 0)) + 1
        processed_this_run = int(context.get("processed_this_run", max(int(context.get("adopted_this_run", 0) or 0), int(context.get("generated_this_run", 0) or 0)))) + 1
        generated_chapters = [*context.get("generated_chapters", [])]
        if number not in generated_chapters:
            generated_chapters.append(number)
        configured_budget = int((run.settings or {}).get("max_chapters") or (run.settings or {}).get("operational_run_chapter_budget") or 10)
        run.context = {**context, "quality_debts": existing_debts, "generated_this_run": generated_this_run, "processed_this_run": processed_this_run, "generated_chapters": generated_chapters, "last_processed_chapter_number": number, "current_chapter_number": number + 1, "current_chapter_id": None}
        run.current_chapter_id = None
        if processed_this_run >= configured_budget:
            run.status = AutoDirectorRunStatus.PAUSED
            run.current_stage = AutoDirectorStage.NEXT_CHAPTER
            run.pause_reason = "RUN_CHAPTER_BUDGET_REACHED"
            run.next_action = f"本次运行已处理 {processed_this_run} 章；第 {number} 章保留质量债务，继续运行可推进下一章。"
            run.context = {**run.context, "run_budget_reached": True}
        else:
            run.status = AutoDirectorRunStatus.RUNNING
            run.current_stage = AutoDirectorStage.NEXT_CHAPTER
            run.pause_reason = None
            run.next_action = f"第 {number} 章保留质量债务，正在准备第 {number + 1} 章。"

    def adopt_chapter(self, db: Session, run: AutoDirectorRun) -> AutoDirectorRun:
        draft_id = (run.context.get("adopt_draft_id") or self._latest_draft_id(db, run))
        if not draft_id: raise AutoDirectorError("DRAFT_NOT_FOUND")
        draft = db.get(ChapterWriterDraft, draft_id)
        assessment = db.scalar(select(ChapterQualityAssessment).where(ChapterQualityAssessment.writer_draft_id == draft_id).order_by(ChapterQualityAssessment.version.desc()))
        if not draft or not assessment:
            raise AutoDirectorError("AUTO_ADOPTION_LINEAGE_MISSING")
        branch = None
        branch_service = None
        branch_id = (run.context or {}).get("chapter_world_branch_id")
        if branch_id:
            from .chapter_world_branch import ChapterWorldBranchService
            from .models import ChapterWorldBranch
            branch_service = ChapterWorldBranchService()
            branch = db.scalar(select(ChapterWorldBranch).where(
                ChapterWorldBranch.id == branch_id,
                ChapterWorldBranch.run_id == run.id,
            ).with_for_update())
            if not branch or branch.chapter_id != draft.chapter_id:
                raise AutoDirectorError("AUTO_ADOPTION_WORLD_BRANCH_MISMATCH")
            if branch.status.value != "READY":
                raise AutoDirectorError("AUTO_ADOPTION_WORLD_BRANCH_NOT_READY")
            source_manifest = draft.source_manifest or {}
            if (
                draft.chapter_source_fingerprint != branch.source_fingerprint
                or source_manifest.get("world_branch_id") != branch.id
                or source_manifest.get("world_branch_fingerprint") != branch.current_fingerprint
                or (branch.writer_source_manifest or {}).get("source_fingerprint") != draft.chapter_source_fingerprint
            ):
                raise AutoDirectorError("AUTO_ADOPTION_WORLD_BRANCH_SOURCE_STALE")
            branch_service.activate(db, branch)
        AutoDirectorAdoptionService().adopt(db, draft, assessment)
        if branch and branch_service:
            try:
                branch_service.publish(db, branch)
            except ValueError as exc:
                raise AutoDirectorError(str(exc)) from exc
        from .quality import QualityRepairService
        if enum_value(draft.origin) == "QUALITY_REPAIR": QualityRepairService().adopt(db, draft_id)
        else:
            assessment.active = True
            WriterProjectionService().adopt(db, draft_id)
            QualityGateService().approve(db, assessment.id)
        if branch:
            from .models import ChapterWorldBranchStatus
            branch.status = ChapterWorldBranchStatus.ADOPTED
            branch.adopted_at = datetime.utcnow()
        # A foreshadow payoff is promoted only after the same quality
        # assessment has confirmed its prose evidence and the chapter draft is
        # formally adopted. This keeps the ledger from advancing on planning
        # declarations or an unadopted candidate.
        from .models import ForeshadowingLedger, ForeshadowingStatus
        task = (draft.source_manifest or {}).get("planning_task") or {}
        for payoff in task.get("foreshadow_payoff", []) or []:
            ref = str((payoff or {}).get("foreshadow_ref") if isinstance(payoff, dict) else payoff)
            item = db.scalar(select(ForeshadowingLedger).where(
                ForeshadowingLedger.project_id == run.project_id,
                (ForeshadowingLedger.foreshadow_ref == ref) | (ForeshadowingLedger.id == ref),
            ).with_for_update())
            if item and enum_value(item.status) not in {ForeshadowingStatus.PAID_OFF.value, ForeshadowingStatus.CANCELLED.value}:
                item.status = ForeshadowingStatus.PAID_OFF
                item.source_chapter_id = draft.chapter_id
                item.fingerprint = fingerprint({"ref": item.foreshadow_ref, "status": item.status.value, "chapter": draft.chapter_id})
        number = int((run.context or {}).get("current_chapter_number", 1))
        context = dict(run.context or {})
        unresolved_policy = context.get("author_unresolved_world_resolution_policy")
        if isinstance(unresolved_policy, dict) and unresolved_policy.get("chapter_number") == number:
            context.pop("author_unresolved_world_resolution_policy", None)
        if int((context.get("chapter_scene_extension") or {}).get("chapter_number") or 0) == number:
            context.pop("chapter_scene_extension", None)
        if context.get("chapter_continuation_guidance_chapter") == number:
            context.pop("chapter_continuation_guidance", None)
            context.pop("chapter_continuation_guidance_chapter", None)
            context.pop("chapter_continuation_required_participant_ids", None)
        prior_completed = [*(run.context or {}).get("completed_chapters", [])]
        completed = list(prior_completed)
        if number not in completed: completed.append(number)
        adopted_this_run = int((run.context or {}).get("adopted_this_run", 0)) + (0 if number in prior_completed else 1)
        generated_this_run = int((run.context or {}).get("generated_this_run", 0)) + (0 if number in prior_completed else 1)
        processed_this_run = int((run.context or {}).get("processed_this_run", max(int((run.context or {}).get("adopted_this_run", 0) or 0), int((run.context or {}).get("generated_this_run", 0) or 0)))) + (0 if number in prior_completed else 1)
        run.context = {**context, "completed_chapters": completed, "adopted_chapters": int((run.context or {}).get("adopted_chapters", 0)) + (0 if number in prior_completed else 1), "adopted_this_run": adopted_this_run, "generated_this_run": generated_this_run, "processed_this_run": processed_this_run, "last_processed_chapter_number": number, "last_adopted_chapter_number": number, "last_adopted_chapter_id": draft.chapter_id, "last_adopted_draft_id": draft.id, "chapter_world_branch_status": "ADOPTED" if branch else (run.context or {}).get("chapter_world_branch_status")}
        if run.run_mode == "FULL_AUTO" and (run.context or {}).get("volume_id"):
            from .models import VolumeContract, VolumeContractStatus
            volume = db.get(VolumeContract, run.context["volume_id"])
            if not volume or volume.status == VolumeContractStatus.SEALED:
                raise AutoDirectorError("VOLUME_SEALED")
            volume.actual_chapter_start = volume.actual_chapter_start or number
            volume.actual_chapter_end = max(int(volume.actual_chapter_end or 0), number)
        # A chapter budget is an operational checkpoint for this worker run,
        # never evidence that the book itself has ended. The next request can
        # resume from the persisted chapter number without creating a duplicate.
        configured_budget = int((run.settings or {}).get("max_chapters") or (run.settings or {}).get("operational_run_chapter_budget") or 10)
        if processed_this_run >= configured_budget:
            run.status = AutoDirectorRunStatus.PAUSED
            run.current_stage = AutoDirectorStage.NEXT_CHAPTER
            run.pause_reason = "RUN_CHAPTER_BUDGET_REACHED"
            run.next_action = f"本次运行已处理 {processed_this_run} 章；继续运行以推进第 {number + 1} 章。"
            run.context = {**run.context, "current_chapter_number": number + 1, "run_budget_reached": True}
            run.current_chapter_id = None
        else:
            run.status = AutoDirectorRunStatus.RUNNING; run.current_stage = AutoDirectorStage.NEXT_CHAPTER; run.context = {**run.context, "current_chapter_number": number + 1}; run.next_action = f"正在准备第 {number + 1} 章。"; run.current_chapter_id = None
        return run

    def _generate_next_chapter_task(self, db: Session, run: AutoDirectorRun, project: Project, plan: StoryPlan, chapter_number: int, framing: dict[str, Any]) -> tuple[StoryPlanChapter, Any]:
        """Extend a long plan just-in-time with a real director-model task sheet."""
        settings = get_settings()
        route = ModelRouter().resolve(db, project.id, settings, "DIRECTOR")
        key = ProviderCredentialResolver().generation_key(db, project.id, settings)
        provider = _UsageTrackingProvider(
            self._routed_provider(db, project.id, settings, route, key),
            db.info.get("author_model_call_guard"), self._pending_usage_callback(db, run),
        )
        volume = db.scalar(select(StoryPlanVolume).where(StoryPlanVolume.plan_id == plan.id, StoryPlanVolume.start_chapter <= chapter_number, StoryPlanVolume.end_chapter >= chapter_number))
        arc = db.scalar(select(StoryPlanArc).where(StoryPlanArc.plan_id == plan.id, StoryPlanArc.volume_number == (volume.number if volume else 1)).order_by(StoryPlanArc.number))
        previous = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.plan_id == plan.id, StoryPlanChapter.number == chapter_number - 1))
        contract = {"chapter": {"number": chapter_number, "volume_number": "integer", "arc_number": "integer", "title": "string", "summary": "string", "pov_mode": "string", "pov_character_ref": "optional existing project character ID", "cast_refs": ["existing project character IDs"], "objective": "string", "conflict": "string", "start_state": "object", "end_state": "object", "must_events": ["string"], "forbidden_events": ["string"], "allowed_reveals": ["string"], "forbidden_reveals": ["string"], "foreshadow_create": ["string"], "foreshadow_payoff": ["string"], "character_changes": ["string"], "consequences": ["string"], "scene_beats": ["string or {event_ref, label, aliases, optional responsible_actor_ref (existing project character ID in cast_refs)}"]}}
        context = {"book": plan.macro_plan or {}, "volume": {"number": volume.number, "title": volume.title, "summary": volume.summary, "theme": volume.theme, "core_question": volume.core_question, "major_conflict": volume.major_conflict, "main_thread": volume.main_thread, "ending_turn": volume.ending_turn} if volume else {}, "arc": {"number": arc.number, "title": arc.title, "goal": arc.goal, "summary": arc.summary} if arc else {}, "previous_chapter": {"title": previous.title, "summary": previous.summary, "end_state": previous.end_state} if previous else {}, "direction": {"premise": (run.context.get("selected_direction") or {}).get("premise"), "core_conflict": (run.context.get("selected_direction") or {}).get("core_conflict")}, "project_characters": [{"id": character.id, "name": character.name} for character in db.scalars(select(Character).where(Character.project_id == project.id, Character.active.is_(True)).order_by(Character.id)).all()]}
        style = {**_safe_style_guide(plan.style_guide), **_safe_style_guide(framing)}
        context["style_guide"] = style
        context["planning_input"] = {key: framing[key] for key in ("mode", "source_material") if key in framing}
        messages = [{"role": "system", "content": "你是长篇小说分章策划编辑。"}, {"role": "user", "content": json.dumps({"instruction": f"只输出一个 JSON 对象。为第 {chapter_number} 章生成可执行章节任务单，必须延续已给出的全书、卷纲、故事弧和上一章后果。所有字段都必须具体，禁止空字段、模板话和正文。", "output_contract": contract, "context": context}, ensure_ascii=False)}]
        result = provider.generate(messages, route.model)
        try:
            parsed = _extract_single_json_object(result.content)
            raw = parsed.get("chapter") if isinstance(parsed, dict) else None
            if not isinstance(raw, dict):
                raise ValueError("CHAPTER_TASK_MISSING")
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise AutoDirectorError("CHAPTER_TASK_CONTRACT_FAILED", str(exc)) from exc
        task = _default_chapter(chapter_number, framing, volume.number if volume else 1, arc.number if arc else 1, raw)
        task["number"] = chapter_number
        task["volume_number"] = volume.number if volume else int(task.get("volume_number") or 1)
        task["arc_number"] = arc.number if arc else int(task.get("arc_number") or 1)
        task["forbidden_events"] = _merge_forbidden_events(task["forbidden_events"], style.get("forbidden_content", []))
        actor_errors = [
            error for error in validate_plan_references(db, project.id, {"chapters": [task]})
            if error["code"] == "PLAN_BEAT_ACTOR_REFERENCE_INVALID"
        ]
        if actor_errors:
            raise AutoDirectorError("PLAN_BEAT_ACTOR_REFERENCE_INVALID", str(actor_errors))
        row = StoryPlanChapter(project_id=project.id, plan_id=plan.id, **task)
        db.add(row); db.flush()
        refresh_plan_state_boundary_audit(db, plan)
        return row, result

    @staticmethod
    def _latest_draft_id(db: Session, run: AutoDirectorRun) -> str | None:
        chapter_id = run.current_chapter_id
        draft = db.scalar(select(ChapterWriterDraft).where(ChapterWriterDraft.chapter_id == chapter_id).order_by(ChapterWriterDraft.version.desc())) if chapter_id else None
        return draft.id if draft else None
