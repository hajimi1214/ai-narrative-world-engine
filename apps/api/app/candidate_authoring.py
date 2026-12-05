"""Versioned author edits for isolated, unresolved chapter-branch turns."""
from __future__ import annotations

import copy
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from .character_mind import CharacterDecisionConstraintChecker
from .chapter_world_branch import ChapterWorldBranchService
from .llm_actor import CharacterDecisionPayload
from .models import (
    AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStep,
    AutoDirectorStepStatus, ChapterWorldBranch, ChapterWorldBranchStatus,
    CharacterDecision, CharacterDecisionStatus, PerformanceStatus,
    ResolutionStatus, Scene, SceneExecutionBinding, ScenePerformance,
    ScenePerformanceTurn, SceneStatus, StateDeltaBatch, StateDeltaBatchStatus,
    StateDeltaItem, TimelineEvent, TimelineEventType, WorldResolution,
)
from .performance import (
    PerformanceActionConstraintChecker, PerformanceActionPayload,
    PerformanceCharacterContextBuilder, PerformanceObservationRouter,
)
from .revision import target_fingerprint
from .writer import WriterChapterSourceBuilder


class CandidateTurnEditError(ValueError):
    """A stable domain code for a rejected candidate-turn edit."""


class AuthorCandidateTurnEditService:
    def edit(
        self,
        db: Session,
        project_id: str,
        branch_id: str,
        scene_id: str,
        turn_id: str,
        *,
        expected_branch_fingerprint: str,
        expected_source_fingerprint: str,
        expected_decision_id: str,
        decision_payload: dict[str, Any],
        action_payload: dict[str, Any],
    ) -> dict[str, Any]:
        branch = db.scalar(select(ChapterWorldBranch).where(
            ChapterWorldBranch.id == branch_id,
            ChapterWorldBranch.project_id == project_id,
        ).with_for_update())
        if not branch or branch.status != ChapterWorldBranchStatus.OPEN:
            raise CandidateTurnEditError("CANDIDATE_BRANCH_NOT_OPEN")
        matched_branch = db.execute(update(ChapterWorldBranch).where(
            ChapterWorldBranch.id == branch_id,
            ChapterWorldBranch.project_id == project_id,
            ChapterWorldBranch.status == ChapterWorldBranchStatus.OPEN,
            ChapterWorldBranch.current_fingerprint == expected_branch_fingerprint,
        ).values(current_fingerprint=expected_branch_fingerprint), execution_options={"synchronize_session": False})
        if matched_branch.rowcount != 1:
            raise CandidateTurnEditError("CANDIDATE_BRANCH_CONFLICT")
        branch = db.scalar(select(ChapterWorldBranch).where(
            ChapterWorldBranch.id == branch_id,
            ChapterWorldBranch.project_id == project_id,
        ).execution_options(populate_existing=True))
        if not branch or branch.status != ChapterWorldBranchStatus.OPEN:
            raise CandidateTurnEditError("CANDIDATE_BRANCH_NOT_OPEN")

        active_run = db.scalar(select(AutoDirectorRun.id).where(
            AutoDirectorRun.project_id == project_id,
            AutoDirectorRun.status.in_([
                AutoDirectorRunStatus.CREATED,
                AutoDirectorRunStatus.RUNNING,
            ]),
        ).limit(1))
        active_step = db.scalar(select(AutoDirectorStep.id).join(
            AutoDirectorRun, AutoDirectorRun.id == AutoDirectorStep.run_id,
        ).where(
            AutoDirectorRun.project_id == project_id,
            AutoDirectorRun.status == AutoDirectorRunStatus.PAUSED,
            AutoDirectorStep.status == AutoDirectorStepStatus.RUNNING,
        ).limit(1))
        if active_run or active_step:
            raise CandidateTurnEditError("CANDIDATE_BRANCH_RUN_ACTIVE")

        scene = db.scalar(select(Scene).where(
            Scene.id == scene_id,
            Scene.project_id == project_id,
        ).with_for_update())
        if (
            not scene
            or scene.id not in (branch.scene_ids or [])
            or scene.world_branch_id != branch.id
            or scene.status != SceneStatus.OCCURRED
            or scene.history_status != "STAGED"
        ):
            raise CandidateTurnEditError("CANDIDATE_SCENE_NOT_EDITABLE")

        performance_ids = list(branch.performance_ids or [])
        binding = db.scalar(select(SceneExecutionBinding).where(
            SceneExecutionBinding.project_id == project_id,
            SceneExecutionBinding.scene_id == scene.id,
        ).with_for_update())
        if not binding or binding.active or binding.performance_id not in performance_ids:
            raise CandidateTurnEditError("CANDIDATE_SCENE_NOT_EDITABLE")
        performance = db.scalar(select(ScenePerformance).where(
            ScenePerformance.id == binding.performance_id,
            ScenePerformance.project_id == project_id,
        ).with_for_update())
        if not performance or performance.status != PerformanceStatus.COMPLETED:
            raise CandidateTurnEditError("CANDIDATE_PERFORMANCE_NOT_EDITABLE")

        turns = db.scalars(select(ScenePerformanceTurn).where(
            ScenePerformanceTurn.performance_id == performance.id,
        ).order_by(ScenePerformanceTurn.sequence, ScenePerformanceTurn.id).with_for_update()).all()
        target_index = next((index for index, row in enumerate(turns) if row.id == turn_id), None)
        turn = turns[target_index] if target_index is not None else None
        if not turn or turn.character_decision_id != expected_decision_id:
            raise CandidateTurnEditError("CANDIDATE_TURN_CONFLICT")

        resolutions = db.scalars(select(WorldResolution).where(
            WorldResolution.performance_id == performance.id,
        ).order_by(WorldResolution.id).with_for_update()).all()
        # Unresolved observations and source references are retained as audit
        # metadata. Only a valid resolution or any formal fact/effect blocks
        # this edit. The writer projection excludes unresolved observations.
        if len(resolutions) != len(turns) or any(
            resolution.status != ResolutionStatus.UNRESOLVED
            or not resolution.missing_information
            or resolution.objective_facts
            or resolution.state_effects
            for resolution in resolutions
        ):
            raise CandidateTurnEditError("CANDIDATE_WORLD_FACTS_LOCKED")
        if (
            not turn.requires_world_resolution
            or not turn.world_resolution_request
            or action_payload.get("requires_world_resolution") is not True
            or action_payload.get("world_resolution_request") != turn.world_resolution_request
        ):
            raise CandidateTurnEditError("CANDIDATE_WORLD_REQUEST_IMMUTABLE")

        if any(
            item.get("scene_id") == scene.id
            for item in (branch.state_changes or [])
            if isinstance(item, dict)
        ):
            raise CandidateTurnEditError("CANDIDATE_WORLD_FACTS_LOCKED")
        state_events = db.scalar(select(TimelineEvent.id).where(
            TimelineEvent.project_id == project_id,
            TimelineEvent.scene_id == scene.id,
            TimelineEvent.event_type == TimelineEventType.STATE_CHANGE,
            TimelineEvent.active.is_(True),
        ).limit(1))
        delta_item = db.scalar(select(StateDeltaItem.id).where(
            StateDeltaItem.project_id == project_id,
            StateDeltaItem.source_turn_id == turn.id,
        ).limit(1))
        batch = db.scalar(select(StateDeltaBatch.id).where(
            StateDeltaBatch.project_id == project_id,
            StateDeltaBatch.source_performance_id == performance.id,
            StateDeltaBatch.status != StateDeltaBatchStatus.REJECTED,
        ).limit(1))
        if state_events or delta_item or batch:
            raise CandidateTurnEditError("CANDIDATE_WORLD_FACTS_LOCKED")

        decision_id = turn.character_decision_id
        old_decision = db.scalar(select(CharacterDecision).where(
            CharacterDecision.id == decision_id,
            CharacterDecision.project_id == project_id,
            CharacterDecision.scene_proposal_id == performance.scene_proposal_id,
            CharacterDecision.character_id == turn.actor_character_id,
        ).with_for_update())
        if not old_decision or old_decision.status != CharacterDecisionStatus.VALID:
            raise CandidateTurnEditError("CANDIDATE_DECISION_NOT_EDITABLE")
        from .models import SceneProposal
        proposal = db.get(SceneProposal, performance.scene_proposal_id)
        if not proposal or proposal.project_id != project_id:
            raise CandidateTurnEditError("CANDIDATE_PERFORMANCE_NOT_EDITABLE")

        branch_service = ChapterWorldBranchService()
        branch_service.invalidate_writer_source(branch)
        baseline_source = WriterChapterSourceBuilder().build(db, branch.chapter_id)
        if len(baseline_source["scenes"]) != len(branch.scene_ids or []):
            raise CandidateTurnEditError("CANDIDATE_WRITER_SOURCE_INCOMPLETE")
        if (
            branch.current_fingerprint != expected_branch_fingerprint
            or branch.source_fingerprint != expected_source_fingerprint
        ):
            raise CandidateTurnEditError("CANDIDATE_SOURCE_CONFLICT")

        parsed_decision = CharacterDecisionPayload.model_validate(decision_payload)
        parsed_action = PerformanceActionPayload.model_validate(action_payload)
        if parsed_action.target_character_id != parsed_decision.target_character_id:
            raise CandidateTurnEditError("CANDIDATE_TARGET_MISMATCH")

        context = PerformanceCharacterContextBuilder().build(
            db,
            project_id,
            turn.actor_character_id,
            proposal,
            performance.id,
            turns[:target_index],
        )
        decision = CharacterDecision(
            project_id=project_id,
            scene_proposal_id=proposal.id,
            character_id=turn.actor_character_id,
            context_fingerprint=context["fingerprint"],
            status=CharacterDecisionStatus.DRAFT,
            **parsed_decision.model_dump(mode="json"),
        )
        decision_report = CharacterDecisionConstraintChecker().validate(db, context, decision)
        action_report = PerformanceActionConstraintChecker().validate(
            db,
            context,
            proposal,
            decision,
            parsed_action,
            performance.active_participant_ids,
        )
        validation = {
            "decision": decision_report.as_dict(),
            "action": action_report.as_dict(),
        }
        if not decision_report.valid or not action_report.valid:
            raise CandidateTurnEditError("CANDIDATE_TURN_VALIDATION_FAILED")

        decision_fields = CharacterDecisionPayload.model_fields
        old_payload = CharacterDecisionPayload.model_validate({
            key: getattr(old_decision, key)
            for key in decision_fields
        }).model_dump(mode="json")
        old_action = {
            "visibility": turn.action_visibility.value,
            "observable_action": turn.observable_action,
            "spoken_content": turn.spoken_content,
            "recipient_character_ids": list(turn.recipient_character_ids or []),
            "requires_world_resolution": turn.requires_world_resolution,
            "world_resolution_request": turn.world_resolution_request,
            "target_character_id": old_decision.target_character_id,
            "scene_beat_refs": list(turn.scene_beat_refs or []),
            "disclosure_knowledge_ids": list(
                (turn.validation_result or {}).get("author_edit_current_disclosure_knowledge_ids", [])
            ),
        }
        history = list((turn.validation_result or {}).get("author_edit_history") or [])
        history.append({
            "decision_id": old_decision.id,
            "decision_fingerprint": target_fingerprint(old_payload),
            "decision": old_payload,
            "action": old_action,
            "validation_result": copy.deepcopy(turn.validation_result or {}),
            "actor_context_fingerprint": turn.actor_context_fingerprint,
        })

        old_decision.status = CharacterDecisionStatus.SUPERSEDED
        decision.status = CharacterDecisionStatus.VALID
        db.add(decision)
        db.flush()
        turn.character_decision_id = decision.id
        turn.actor_context_fingerprint = context["fingerprint"]
        turn.action_visibility = parsed_action.visibility
        turn.observable_action = parsed_action.observable_action
        turn.spoken_content = parsed_action.spoken_content
        turn.recipient_character_ids = PerformanceObservationRouter().recipients(
            parsed_action.visibility,
            list(performance.participant_order or []),
            turn.actor_character_id,
            parsed_action.target_character_id,
        )
        turn.scene_beat_refs = list(parsed_action.scene_beat_refs or [])
        # The request and its unresolved result remain unchanged by construction.
        turn.validation_result = {
            **(turn.validation_result or {}),
            "author_edit_history": history,
            "author_edit_validation": validation,
            "author_edit_current_disclosure_knowledge_ids": list(parsed_action.disclosure_knowledge_ids or []),
            "author_edit_fingerprint": target_fingerprint({
                "decision": parsed_decision.model_dump(mode="json"),
                "action": parsed_action.model_dump(mode="json"),
            }),
        }

        branch_service.invalidate_writer_source(branch)
        updated_source = WriterChapterSourceBuilder().build(db, branch.chapter_id)
        if (
            len(updated_source["scenes"]) != len(branch.scene_ids or [])
            or not branch.source_fingerprint
            or updated_source["source_fingerprint"] != branch.source_fingerprint
        ):
            raise CandidateTurnEditError("CANDIDATE_WRITER_SOURCE_INVALID")
        return {
            "branch_id": branch.id,
            "scene_id": scene.id,
            "performance_id": performance.id,
            "turn_id": turn.id,
            "old_decision_id": old_decision.id,
            "decision_id": decision.id,
            "branch_fingerprint": branch.current_fingerprint,
            "source_fingerprint": branch.source_fingerprint,
            "world_resolution_ids": [item.id for item in resolutions],
            "world_resolution_statuses": [item.status.value for item in resolutions],
            "later_turn_count": len(turns) - target_index - 1,
            "later_turns_require_ordered_revalidation": len(turns) - target_index - 1 > 0,
            "follow_up_guidance": (
                "Revalidate or author-edit later turns in sequence against the updated prior-turn context."
                if len(turns) - target_index - 1 > 0
                else None
            ),
            "validation": validation,
        }
