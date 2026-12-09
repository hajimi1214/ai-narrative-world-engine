"""Write a redacted, read-only status snapshot for the Phase 07 experiment."""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import (
    AutoDirectorRun,
    Chapter,
    ChapterQualityAssessment,
    ChapterWriterDraft,
    Character,
    CharacterKnowledge,
    CharacterMemory,
    ForeshadowingLedger,
    Project,
    Scene,
    StoryPlan,
    StoryPlanChapter,
    StoryPlanStatus,
    TimelineEvent,
    TimelineEventType,
)
from app.quality import QualityAssessmentAudit, QualityAssessmentFreshnessChecker, QualityDomainError
from app.writer import WriterDomainError, _fp as _writer_fingerprint


def _value(value: Any) -> Any:
    return getattr(value, "value", value)


def _current_assessment(db: Session, chapter: Chapter) -> ChapterQualityAssessment | None:
    draft_id = chapter.current_writer_draft_id
    content_fingerprint = chapter.writer_content_fingerprint
    if not draft_id or not content_fingerprint:
        return None
    assessment = (
        db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id)
        if chapter.current_quality_assessment_id
        else None
    )
    if (
        assessment
        and assessment.writer_draft_id == draft_id
        and assessment.content_fingerprint == content_fingerprint
    ):
        return assessment
    return db.scalar(
        select(ChapterQualityAssessment)
        .where(
            ChapterQualityAssessment.chapter_id == chapter.id,
            ChapterQualityAssessment.writer_draft_id == draft_id,
            ChapterQualityAssessment.content_fingerprint == content_fingerprint,
        )
        .order_by(ChapterQualityAssessment.version.desc(), ChapterQualityAssessment.id.desc())
    )


def _full_prose_export_eligibility(
    db: Session,
    project_id: str,
    approved_plan: StoryPlan | None,
    chapters: list[Chapter],
) -> dict[str, Any]:
    required_numbers = list(range(1, 13))
    planned_numbers = db.scalars(
        select(StoryPlanChapter.number)
        .where(StoryPlanChapter.plan_id == approved_plan.id)
        .order_by(StoryPlanChapter.number)
    ).all() if approved_plan else []
    active_numbers = [chapter.number for chapter in chapters]

    plan_covers_range = sorted(planned_numbers) == required_numbers
    active_chapters_cover_range = (
        len(active_numbers) == len(set(active_numbers))
        and set(active_numbers) == set(required_numbers)
    )
    adopted_drafts_match = active_chapters_cover_range
    fresh_valid_pass_reviews = active_chapters_cover_range
    blocking_reasons: set[str] = set()

    if not plan_covers_range:
        blocking_reasons.add("APPROVED_PLAN_MUST_COVER_CHAPTERS_1_TO_12")
    if not active_chapters_cover_range:
        blocking_reasons.add("ACTIVE_CHAPTERS_MUST_BE_UNIQUE_1_TO_12")

    if active_chapters_cover_range:
        for chapter in chapters:
            draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id) if chapter.current_writer_draft_id else None
            draft_matches = bool(
                draft
                and draft.project_id == project_id
                and draft.chapter_id == chapter.id
                and _value(draft.status) == "ADOPTED"
                and draft.adopted_at
                and isinstance(draft.content, str)
                and draft.content.strip()
                and chapter.content == draft.content
                and chapter.writer_content_fingerprint == draft.content_fingerprint
                and draft.content_fingerprint == _writer_fingerprint(draft.content, "writer-content-v1")
                and chapter.writer_context_fingerprint == draft.writer_context_fingerprint
            )
            if not draft_matches:
                adopted_drafts_match = False
                blocking_reasons.add("CURRENT_ADOPTED_DRAFT_CONTENT_OR_FINGERPRINT_MISMATCH")
                continue

            assessment = db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id) if chapter.current_quality_assessment_id else None
            assessment_matches = bool(
                assessment
                and assessment.project_id == project_id
                and assessment.chapter_id == chapter.id
                and assessment.writer_draft_id == draft.id
                and assessment.content_fingerprint == draft.content_fingerprint
                and chapter.quality_content_fingerprint == draft.content_fingerprint
                and assessment.active
                and _value(assessment.status) == "PASS"
            )
            if not assessment_matches:
                fresh_valid_pass_reviews = False
                blocking_reasons.add("CURRENT_ACTIVE_PASS_ASSESSMENT_REQUIRED")
                continue

            try:
                audit = QualityAssessmentAudit().audit(db, assessment.id)
                freshness = QualityAssessmentFreshnessChecker().check(db, assessment, require_current=True)
            except (QualityDomainError, WriterDomainError):
                audit = {"valid": False}
                freshness = {"fresh": False, "current": False}
            if not audit.get("valid"):
                fresh_valid_pass_reviews = False
                blocking_reasons.add("CURRENT_ASSESSMENT_NOT_VALID")
            if not freshness.get("fresh") or not freshness.get("current"):
                fresh_valid_pass_reviews = False
                blocking_reasons.add("CURRENT_ASSESSMENT_NOT_FRESH")

    checks = {
        "approved_plan_covers_chapters_1_to_12": plan_covers_range,
        "active_chapters_are_unique_1_to_12": active_chapters_cover_range,
        "current_adopted_drafts_match": adopted_drafts_match,
        "current_assessments_are_fresh_valid_pass": fresh_valid_pass_reviews,
    }
    eligible = all(checks.values())
    return {
        "status": "ELIGIBLE_FOR_FULL_PROSE_EXPORT" if eligible else "BLOCKED",
        "eligible": eligible,
        "required_chapter_numbers": required_numbers,
        "checks": checks,
        "blocking_reason_codes": sorted(blocking_reasons),
        "content_included": False,
    }


def build_progress_snapshot(workspace: Path) -> dict[str, Any]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    summary_path = workspace / "workspace-summary.json"
    ledger_path = workspace / "provider-call-ledger.json"
    if not database_path.is_file() or not summary_path.is_file() or not ledger_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_WORKSPACE_INCOMPLETE")

    project_id = json.loads(summary_path.read_text(encoding="utf-8")).get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    output_directory = workspace / "output"
    cost_control = ledger.get("additional_spend_control") or {}
    call_rows = [
        item
        for item in [*(ledger.get("attempts") or []), *(ledger.get("capability_calls") or [])]
        if isinstance(item, dict)
    ]

    url = f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true"
    engine = create_engine(url, connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    with Session(engine) as db:
        db.execute(text("PRAGMA query_only=ON"))
        if db.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")
        project = db.get(Project, project_id)
        if not project:
            raise ValueError("TIDAL_ECHO_PROJECT_NOT_FOUND")

        plans = db.scalars(
            select(StoryPlan)
            .where(StoryPlan.project_id == project_id)
            .order_by(StoryPlan.version.desc(), StoryPlan.id.desc())
        ).all()
        approved_plan = next(
            (item for item in plans if _value(item.status) == StoryPlanStatus.APPROVED.value),
            None,
        )
        chapters = db.scalars(
            select(Chapter)
            .where(Chapter.project_id == project_id, Chapter.active.is_(True))
            .order_by(Chapter.number, Chapter.id)
        ).all()

        chapter_statuses: list[dict[str, Any]] = []
        for chapter in chapters:
            draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id) if chapter.current_writer_draft_id else None
            assessment = _current_assessment(db, chapter)
            if not assessment:
                effective_status = "NOT_ASSESSED"
                reasons = ["QUALITY_NOT_ASSESSED"] if draft else ["QUALITY_WRITER_DRAFT_REQUIRED"]
            else:
                freshness = QualityAssessmentFreshnessChecker().check(db, assessment, require_current=True)
                effective_status = _value(assessment.status) if freshness["fresh"] else "STALE"
                reasons = list(freshness["reasons"])
            chapter_statuses.append(
                {
                    "chapter_number": chapter.number,
                    "chapter_workflow_status": chapter.status,
                    "stored_quality_status": chapter.quality_status,
                    "effective_quality_status": effective_status,
                    "current_draft_version": draft.version if draft else None,
                    "current_draft_word_count": draft.word_count if draft else None,
                    "current_draft_present": draft is not None,
                    "current_assessment_version": assessment.version if assessment else None,
                    "current_assessment_score": assessment.overall_score if assessment else None,
                    "freshness_reason_codes": sorted(set(reasons)),
                }
            )

        plan_task_count = 0
        if approved_plan:
            plan_task_count = db.scalar(
                select(func.count()).select_from(StoryPlanChapter).where(StoryPlanChapter.plan_id == approved_plan.id)
            ) or 0
        prose_export_eligibility = _full_prose_export_eligibility(db, project_id, approved_plan, chapters)

        scene_count = db.scalar(
            select(func.count()).select_from(Scene).where(Scene.project_id == project_id, Scene.history_status == "ACTIVE")
        ) or 0
        scene_times_missing = db.scalar(
            select(func.count()).select_from(Scene).where(
                Scene.project_id == project_id,
                Scene.history_status == "ACTIVE",
                Scene.world_time.is_(None),
            )
        ) or 0
        timeline_count = db.scalar(
            select(func.count()).select_from(TimelineEvent).where(
                TimelineEvent.project_id == project_id,
                TimelineEvent.active.is_(True),
            )
        ) or 0
        scene_timeline_event_types = (
            TimelineEventType.SCENE_OCCURRED,
            TimelineEventType.STATE_CHANGE,
        )
        scene_timeline_event_count = db.scalar(
            select(func.count()).select_from(TimelineEvent).where(
                TimelineEvent.project_id == project_id,
                TimelineEvent.active.is_(True),
                TimelineEvent.event_type.in_(scene_timeline_event_types),
            )
        ) or 0
        timeline_times_missing = db.scalar(
            select(func.count()).select_from(TimelineEvent).where(
                TimelineEvent.project_id == project_id,
                TimelineEvent.active.is_(True),
                TimelineEvent.event_type.in_(scene_timeline_event_types),
                TimelineEvent.world_time.is_(None),
            )
        ) or 0
        knowledge_count = db.scalar(
            select(func.count()).select_from(CharacterKnowledge).join(
                Character, Character.id == CharacterKnowledge.character_id,
            ).where(Character.project_id == project_id)
        ) or 0
        memory_count = db.scalar(
            select(func.count()).select_from(CharacterMemory).join(
                Character, Character.id == CharacterMemory.character_id,
            ).where(Character.project_id == project_id)
        ) or 0
        foreshadow_count = db.scalar(
            select(func.count()).select_from(ForeshadowingLedger).where(ForeshadowingLedger.project_id == project_id)
        ) or 0
        run = db.scalar(
            select(AutoDirectorRun)
            .where(AutoDirectorRun.project_id == project_id)
            .order_by(AutoDirectorRun.created_at.desc(), AutoDirectorRun.id.desc())
        )

        assessment_counts: dict[str, int] = {}
        for row in db.execute(
            select(ChapterQualityAssessment.status, func.count())
            .where(ChapterQualityAssessment.project_id == project_id)
            .group_by(ChapterQualityAssessment.status)
        ):
            assessment_counts[str(_value(row[0]))] = int(row[1])

    engine.dispose()

    estimated = int(cost_control.get("estimated_spend_micros") or 0)
    reserved = int(cost_control.get("reserved_spend_micros") or 0)
    limit = int(cost_control.get("additional_limit_micros") or 0)
    in_flight = sum(item.get("status") == "IN_FLIGHT" for item in call_rows)
    outputs = sorted(
        item.name
        for item in output_directory.iterdir()
        if item.is_file()
    ) if output_directory.exists() else []

    return {
        "artifact": "tidal-echo-progress-snapshot",
        "snapshot_at": datetime.now(timezone.utc).isoformat(),
        "project_id": project_id,
        "statuses": {
            "ENGINEERING_STATUS": "PARTIAL_PASS",
            "REAL_MODEL_STATUS": "CONNECTED_WITH_CAPABILITY_EVIDENCE_PAUSED",
            "NOVEL_COMPLETION_STATUS": "INCOMPLETE",
            "NARRATIVE_CONSISTENCY_STATUS": "PARTIAL_AND_OPEN",
            "LITERARY_QUALITY_STATUS": "PARTIAL_AI_REVIEW",
            "EXPORT_STATUS": "PARTIAL_METADATA_AND_PLAN_EXPORTS",
        },
        "approved_plan": {
            "version": approved_plan.version if approved_plan else None,
            "status": _value(approved_plan.status) if approved_plan else None,
            "chapter_task_count": plan_task_count,
        },
        "prose_export_eligibility": prose_export_eligibility,
        "chapters": chapter_statuses,
        "quality_assessment_status_counts": dict(sorted(assessment_counts.items())),
        "continuity_metadata": {
            "active_scene_count": scene_count,
            "active_scenes_without_world_time": scene_times_missing,
            "active_timeline_event_count": timeline_count,
            "active_scene_timeline_event_count": scene_timeline_event_count,
            "active_non_scene_event_count": timeline_count - scene_timeline_event_count,
            "active_scene_timeline_events_without_world_time": timeline_times_missing,
            "character_knowledge_record_count": knowledge_count,
            "character_memory_record_count": memory_count,
            "foreshadowing_ledger_record_count": foreshadow_count,
        },
        "latest_auto_director_run": {
            "status": _value(run.status) if run else None,
            "stage": _value(run.current_stage) if run else None,
            "pause_reason": run.pause_reason if run else None,
            "current_chapter_number": next(
                (chapter.number for chapter in chapters if run and chapter.id == run.current_chapter_id),
                None,
            ),
            "total_calls": run.total_calls if run else None,
            "total_tokens": run.total_tokens if run else None,
        },
        "local_cost_gate": {
            "status": cost_control.get("status"),
            "currency": cost_control.get("currency"),
            "limit": limit / 1_000_000,
            "estimated": estimated / 1_000_000,
            "reserved": reserved / 1_000_000,
            "remaining_under_local_limit": (limit - estimated - reserved) / 1_000_000,
            "in_flight_call_count": in_flight,
            "supplier_total_reconciled": bool(cost_control.get("previous_spend_reconciled")),
            "provider_account_limit_changed": bool(cost_control.get("provider_account_limit_changed")),
        },
        "output_files": outputs,
        "content_included": False,
    }


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    output_path = workspace / "output" / "phase07-progress-snapshot.json"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot = build_progress_snapshot(workspace)
    temporary_path = output_path.with_suffix(".json.tmp")
    temporary_path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary_path.replace(output_path)
    print(json.dumps({
        "path": str(output_path),
        "statuses": snapshot["statuses"],
        "chapter_count": len(snapshot["chapters"]),
        "approved_plan_version": snapshot["approved_plan"]["version"],
        "cost_gate_status": snapshot["local_cost_gate"]["status"],
        "content_included": snapshot["content_included"],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
