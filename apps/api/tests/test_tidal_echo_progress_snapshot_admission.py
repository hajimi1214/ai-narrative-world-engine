from datetime import datetime
import hashlib
import json
from pathlib import Path
import sys

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db import Base
from app.models import (
    Chapter,
    ChapterQualityAssessment,
    ChapterWriterDraft,
    Project,
    StoryPlan,
    StoryPlanChapter,
    TimelineEvent,
    TimelineEventType,
    TimelineOrigin,
    WriterDraftOrigin,
    WriterDraftStatus,
    WriterPOVMode,
)
from app.writer import _fp as writer_fingerprint
from scripts import export_tidal_echo_progress_snapshot as snapshot_module


PRIVATE_PROSE_SENTINEL = "SYNTHETIC_PRIVATE_PROSE_EXPORT_GATE_SENTINEL"
EXPECTED_CHAPTER_NUMBERS = list(range(1, 13))


def _synthetic_workspace(
    tmp_path: Path,
    *,
    missing_chapter: int | None = None,
    missing_plan_chapter: int | None = None,
    missing_draft: int | None = None,
    stale_draft: int | None = None,
    missing_review: int | None = None,
) -> Path:
    workspace = tmp_path / "tidal-echo"
    output = workspace / "output"
    output.mkdir(parents=True)
    database_path = workspace / "tidal-echo.sqlite"
    engine = create_engine(f"sqlite:///{database_path}")
    Base.metadata.create_all(engine)

    project_id = "synthetic-project"
    with Session(engine) as db:
        db.add(Project(id=project_id, name="Synthetic export gate project"))
        db.flush()

        plan = StoryPlan(
            id="approved-plan",
            project_id=project_id,
            version=8,
            status="APPROVED",
            source_fingerprint="synthetic-plan-fingerprint",
        )
        db.add(plan)
        for number in EXPECTED_CHAPTER_NUMBERS:
            if number == missing_plan_chapter:
                continue
            db.add(StoryPlanChapter(
                id=f"plan-chapter-{number}",
                project_id=project_id,
                plan_id=plan.id,
                number=number,
                volume_number=1,
                arc_number=1,
                title=f"Synthetic planned chapter {number}",
                summary="Synthetic plan metadata",
                objective="Synthetic objective",
                conflict="Synthetic conflict",
            ))

        for number in EXPECTED_CHAPTER_NUMBERS:
            if number == missing_chapter:
                continue
            chapter_id = f"chapter-{number}"
            draft_id = f"draft-{number}"
            assessment_id = f"assessment-{number}"
            chapter = Chapter(
                id=chapter_id,
                project_id=project_id,
                number=number,
                title=f"Synthetic chapter {number}",
                content=PRIVATE_PROSE_SENTINEL,
                word_count=7,
                status="QUALITY_APPROVED",
                active=True,
                quality_status="PASS",
                writer_content_fingerprint=writer_fingerprint(PRIVATE_PROSE_SENTINEL, "writer-content-v1"),
                writer_context_fingerprint=f"context-{number}",
                quality_content_fingerprint=writer_fingerprint(PRIVATE_PROSE_SENTINEL, "writer-content-v1"),
            )
            db.add(chapter)
            db.flush()

            if number != missing_draft:
                draft_content = "STALE_SYNTHETIC_PROSE" if number == stale_draft else PRIVATE_PROSE_SENTINEL
                draft_fp = writer_fingerprint(draft_content, "writer-content-v1")
                draft = ChapterWriterDraft(
                    id=draft_id,
                    project_id=project_id,
                    chapter_id=chapter_id,
                    version=1,
                    status=WriterDraftStatus.ADOPTED,
                    request_fingerprint=f"request-{number}",
                    chapter_structure_fingerprint=f"structure-{number}",
                    chapter_source_fingerprint=f"source-{number}",
                    writer_context_fingerprint=f"context-{number}",
                    source_structure_status="PROVISIONAL",
                    writing_bible_fingerprint=f"bible-{number}",
                    pov_mode=WriterPOVMode.OBJECTIVE,
                    content=draft_content,
                    content_fingerprint=draft_fp,
                    word_count=7,
                    origin=WriterDraftOrigin.WRITER,
                    adopted_at=datetime(2026, 12, 9),
                )
                db.add(draft)
                db.flush()
                chapter.current_writer_draft_id = draft.id
                chapter.writer_content_fingerprint = draft.content_fingerprint
                if number == stale_draft:
                    chapter.content = PRIVATE_PROSE_SENTINEL
                if number != missing_review:
                    assessment = ChapterQualityAssessment(
                        id=assessment_id,
                        project_id=project_id,
                        chapter_id=chapter_id,
                        writer_draft_id=draft.id,
                        version=1,
                        status="PASS",
                        active=True,
                        request_fingerprint=f"assessment-request-{number}",
                        content_fingerprint=draft.content_fingerprint,
                        writer_context_fingerprint=draft.writer_context_fingerprint,
                        chapter_source_fingerprint=draft.chapter_source_fingerprint,
                        anti_ai_bible_fingerprint=f"anti-ai-{number}",
                        writing_bible_fingerprint=draft.writing_bible_fingerprint,
                        quality_config={},
                        quality_config_fingerprint=f"quality-config-{number}",
                        quality_context_fingerprint=f"quality-context-{number}",
                        deterministic_report={},
                        critic_report={},
                        decision_reason_codes=[],
                    )
                    db.add(assessment)
                    db.flush()
                    chapter.current_quality_assessment_id = assessment.id

        db.commit()

    engine.dispose()
    (workspace / "workspace-summary.json").write_text(json.dumps({"project_id": project_id}), encoding="utf-8")
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps({"additional_spend_control": {}, "attempts": [], "capability_calls": []}),
        encoding="utf-8",
    )
    return workspace


def _patch_review_validation(monkeypatch, *, stale_assessment: int | None = None, invalid_assessment: int | None = None):
    class SyntheticAudit:
        def audit(self, _db, assessment_id):
            number = int(assessment_id.split("-")[-1])
            return {"valid": number != invalid_assessment}

    class SyntheticFreshness:
        def check(self, _db, assessment, *, require_current=False):
            number = int(assessment.id.split("-")[-1])
            fresh = number != stale_assessment
            return {"fresh": fresh, "current": fresh, "reasons": [] if fresh else ["SYNTHETIC_STALE"]}

    monkeypatch.setattr(snapshot_module, "QualityAssessmentAudit", SyntheticAudit)
    monkeypatch.setattr(snapshot_module, "QualityAssessmentFreshnessChecker", SyntheticFreshness)


def _eligibility(workspace: Path, monkeypatch, *, stale_review=None, invalid_review=None):
    _patch_review_validation(monkeypatch, stale_assessment=stale_review, invalid_assessment=invalid_review)
    return snapshot_module.build_progress_snapshot(workspace)["prose_export_eligibility"]


def _assert_private_payload_omitted(snapshot):
    serialized = json.dumps(snapshot, ensure_ascii=False)
    assert PRIVATE_PROSE_SENTINEL not in serialized
    assert "STALE_SYNTHETIC_PROSE" not in serialized

    def visit(value):
        if isinstance(value, dict):
            keys = {key.lower() for key in value}
            assert "content" not in keys and "prose" not in keys
            assert all("prompt" not in key and "response" not in key for key in keys)
            return all(visit(item) for item in value.values())
        if isinstance(value, list):
            return all(visit(item) for item in value)
        return True

    assert visit(snapshot)
    assert snapshot["content_included"] is False
    assert snapshot["prose_export_eligibility"]["content_included"] is False


def test_full_prose_export_eligibility_requires_all_twelve_active_chapters(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path, missing_chapter=12)

    admission = _eligibility(workspace, monkeypatch)

    assert admission["eligible"] is False
    assert admission["checks"]["active_chapters_are_unique_1_to_12"] is False
    assert "ACTIVE_CHAPTERS_MUST_BE_UNIQUE_1_TO_12" in admission["blocking_reason_codes"]
    _assert_private_payload_omitted(snapshot_module.build_progress_snapshot(workspace))


def test_full_prose_export_eligibility_requires_plan_chapters_one_to_twelve(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path, missing_plan_chapter=12)

    admission = _eligibility(workspace, monkeypatch)

    assert admission["eligible"] is False
    assert admission["checks"]["approved_plan_covers_chapters_1_to_12"] is False
    assert "APPROVED_PLAN_MUST_COVER_CHAPTERS_1_TO_12" in admission["blocking_reason_codes"]


def test_full_prose_export_eligibility_rejects_missing_draft(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path, missing_draft=12)

    admission = _eligibility(workspace, monkeypatch)

    assert admission["eligible"] is False
    assert admission["checks"]["current_adopted_drafts_match"] is False


def test_full_prose_export_eligibility_rejects_stale_draft_content_fingerprint(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path, stale_draft=12)

    admission = _eligibility(workspace, monkeypatch)

    assert admission["eligible"] is False
    assert admission["checks"]["current_adopted_drafts_match"] is False
    assert "CURRENT_ADOPTED_DRAFT_CONTENT_OR_FINGERPRINT_MISMATCH" in admission["blocking_reason_codes"]


def test_full_prose_export_eligibility_rejects_missing_review(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path, missing_review=12)

    admission = _eligibility(workspace, monkeypatch)

    assert admission["eligible"] is False
    assert admission["checks"]["current_assessments_are_fresh_valid_pass"] is False
    assert "CURRENT_ACTIVE_PASS_ASSESSMENT_REQUIRED" in admission["blocking_reason_codes"]


def test_full_prose_export_eligibility_rejects_stale_or_invalid_review(tmp_path, monkeypatch):
    stale_workspace = _synthetic_workspace(tmp_path / "stale",)
    stale_admission = _eligibility(stale_workspace, monkeypatch, stale_review=12)
    invalid_workspace = _synthetic_workspace(tmp_path / "invalid")
    invalid_admission = _eligibility(invalid_workspace, monkeypatch, invalid_review=12)

    assert stale_admission["eligible"] is False
    assert "CURRENT_ASSESSMENT_NOT_FRESH" in stale_admission["blocking_reason_codes"]
    assert invalid_admission["eligible"] is False
    assert "CURRENT_ASSESSMENT_NOT_VALID" in invalid_admission["blocking_reason_codes"]


def test_full_prose_export_eligibility_accepts_complete_current_twelve_chapter_set(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    _patch_review_validation(monkeypatch)
    snapshot = snapshot_module.build_progress_snapshot(workspace)
    admission = snapshot["prose_export_eligibility"]

    assert admission == {
        "status": "ELIGIBLE_FOR_FULL_PROSE_EXPORT",
        "eligible": True,
        "required_chapter_numbers": EXPECTED_CHAPTER_NUMBERS,
        "checks": {
            "approved_plan_covers_chapters_1_to_12": True,
            "active_chapters_are_unique_1_to_12": True,
            "current_adopted_drafts_match": True,
            "current_assessments_are_fresh_valid_pass": True,
        },
        "blocking_reason_codes": [],
        "content_included": False,
    }
    assert snapshot["approved_plan"]["chapter_task_count"] == 12
    assert len(snapshot["chapters"]) == 12
    _assert_private_payload_omitted(snapshot)
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


def test_progress_snapshot_only_counts_scene_events_for_world_time_coverage(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    database_path = workspace / "tidal-echo.sqlite"
    engine = create_engine(f"sqlite:///{database_path}")
    with Session(engine) as db:
        db.add_all([
            TimelineEvent(
                project_id="synthetic-project", event_type=TimelineEventType.SCENE_OCCURRED,
                source_type="SCENE", source_id="scene-missing", source_key="scene-missing",
                sequence=1, ordinal=0, world_time=None, origin=TimelineOrigin.LEGACY_BACKFILL,
                active=True, before_value=None, after_value=None, structured_payload={},
                event_fingerprint="scene-missing-fp",
            ),
            TimelineEvent(
                project_id="synthetic-project", event_type=TimelineEventType.STATE_CHANGE,
                source_type="SCENE", source_id="scene-timed", source_key="scene-timed",
                sequence=2, ordinal=1, world_time=datetime(2062, 9, 18, 10),
                origin=TimelineOrigin.LEGACY_BACKFILL, active=True,
                before_value=None, after_value=None, structured_payload={},
                event_fingerprint="scene-timed-fp",
            ),
            TimelineEvent(
                project_id="synthetic-project", event_type=TimelineEventType.RETCON_APPLIED,
                source_type="RETCON_APPLICATION", source_id="retcon-no-time", source_key="retcon-no-time",
                world_time=None, origin=TimelineOrigin.RETCON, active=True,
                before_value=None, after_value=None, structured_payload={},
                event_fingerprint="retcon-no-time-fp",
            ),
            TimelineEvent(
                project_id="synthetic-project", event_type=TimelineEventType.REPLAY_COMMITTED,
                source_type="REPLAY_SESSION", source_id="replay-no-time", source_key="replay-no-time",
                world_time=None, origin=TimelineOrigin.REPLAY_COMMIT, active=True,
                before_value=None, after_value=None, structured_payload={},
                event_fingerprint="replay-no-time-fp",
            ),
        ])
        db.commit()
    engine.dispose()

    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()
    _patch_review_validation(monkeypatch)
    snapshot = snapshot_module.build_progress_snapshot(workspace)

    assert snapshot["continuity_metadata"]["active_timeline_event_count"] == 4
    assert snapshot["continuity_metadata"]["active_scene_timeline_event_count"] == 2
    assert snapshot["continuity_metadata"]["active_non_scene_event_count"] == 2
    assert snapshot["continuity_metadata"]["active_scene_timeline_events_without_world_time"] == 1
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest
    _assert_private_payload_omitted(snapshot)
