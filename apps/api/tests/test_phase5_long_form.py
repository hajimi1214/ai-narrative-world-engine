from datetime import datetime

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.golden_baseline import GOLDEN_STYLE_RULES
from app.long_form import LongFormEvaluationService, evaluate_golden_corpus
from app.models import (
    Chapter,
    ChapterQualityAssessment,
    ChapterWriterDraft,
    Project,
    Scene,
    SceneStatus,
    StoryPlan,
    StoryPlanChapter,
    StoryPlanStatus,
    WriterDraftOrigin,
    WriterDraftStatus,
    WriterPOVMode,
)


def _planned_chapter(project_id: str, plan_id: str, number: int, *, locked: bool = True) -> StoryPlanChapter:
    return StoryPlanChapter(
        project_id=project_id,
        plan_id=plan_id,
        number=number,
        volume_number=1,
        arc_number=1,
        title=f"合成章节 {number}",
        summary="Synthetic QA row",
        objective="Verify chapter progression",
        conflict="No narrative content",
        start_state={},
        end_state={},
        must_events=[],
        forbidden_events=[],
        allowed_reveals=[],
        forbidden_reveals=[],
        foreshadow_create=[],
        foreshadow_payoff=[],
        character_changes=[],
        consequences=[],
        scene_beats=[],
        target_words=3000,
        pace="MEDIUM",
        locked=locked,
    )


def _writer_draft(project_id: str, chapter_id: str, number: int) -> ChapterWriterDraft:
    return ChapterWriterDraft(
        project_id=project_id,
        chapter_id=chapter_id,
        version=1,
        status=WriterDraftStatus.ADOPTED,
        origin=WriterDraftOrigin.WRITER,
        request_fingerprint=f"synthetic-writer-{number}",
        chapter_structure_fingerprint=f"synthetic-structure-{number}",
        chapter_source_fingerprint=f"synthetic-source-{number}",
        writer_context_fingerprint=f"synthetic-context-{number}",
        source_structure_status="PROVISIONAL",
        source_scene_ids=[],
        source_manifest={},
        writing_bible_fingerprint=f"synthetic-bible-{number}",
        pov_mode=WriterPOVMode.OBJECTIVE,
        content=f"Synthetic chapter {number}.",
        content_fingerprint=f"synthetic-content-{number}",
        word_count=4,
        scene_coverage=[],
        source_refs=[],
        validation_report={},
    )


def test_phase5_next_chapter_requires_locked_task_and_reports_progress():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="long form")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 2}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        task = StoryPlanChapter(project_id=project.id, plan_id=plan.id, number=1, volume_number=1, arc_number=1, title="开端", summary="建立冲突", objective="接受委托", conflict="代价不明", start_state={}, end_state={"case": "open"}, must_events=["接案"], forbidden_events=[], allowed_reveals=[], forbidden_reveals=[], foreshadow_create=[], foreshadow_payoff=[], character_changes=[], consequences=[], scene_beats=[], target_words=3000, pace="MEDIUM", locked=False)
        db.add(task); db.commit()
        service = LongFormEvaluationService()
        assert service.next_chapter(db, project.id)["blocked_reasons"] == ["CHAPTER_TASK_NOT_LOCKED"]
        task.locked = True; db.commit()
        result = service.next_chapter(db, project.id)
        assert result["ready"] is True and result["task"]["number"] == 1
        evaluation = service.evaluate(db, project.id)
        assert evaluation["summary"]["planned"] == 1
        assert evaluation["summary"]["started"] == 0
        assert evaluation["chapters"][0]["quality_status"] == "NOT_STARTED"
        assert evaluation["summary"]["blocked"] == 0
        assert evaluation["status"] == "HEALTHY"


def test_phase5_next_chapter_resumes_latest_active_chapter_without_a_draft():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="resume empty chapter")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 9}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        db.add_all([_planned_chapter(project.id, plan.id, number) for number in (7, 8, 9)])
        chapter7 = Chapter(project_id=project.id, number=7, title="合成章节 7", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure-7")
        chapter8 = Chapter(project_id=project.id, number=8, title="合成章节 8", source_scene_ids=[], active=True, status="DRAFT", quality_status="NOT_ASSESSED", structure_status="PROVISIONAL", structure_fingerprint="structure-8")
        db.add_all([chapter7, chapter8]); db.commit()

        result = LongFormEvaluationService().next_chapter(db, project.id)

        assert result["task"]["number"] == 8
        assert result["chapter"]["id"] == chapter8.id
        assert result["quality_status"] == "NOT_ASSESSED"
        assert result["quality_freshness_reasons"] == ["QUALITY_NOT_ASSESSED"]
        assert result["blocked_reasons"] == ["CHAPTER_SOURCE_NOT_READY"]
        assert result["ready"] is False


def test_phase5_next_chapter_advances_after_latest_fresh_pass_without_rewinding(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="advance after latest approved chapter")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 8}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        db.add_all([_planned_chapter(project.id, plan.id, number) for number in (1, 7, 8)])
        earlier_stale = Chapter(project_id=project.id, number=1, title="合成章节 1", source_scene_ids=[], active=True, status="DRAFT", quality_status="STALE", structure_status="PROVISIONAL", structure_fingerprint="structure-1")
        latest = Chapter(project_id=project.id, number=7, title="合成章节 7", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure-7")
        db.add_all([earlier_stale, latest]); db.commit()
        draft = _writer_draft(project.id, latest.id, latest.number)
        db.add(draft); db.flush()
        latest.current_writer_draft_id = draft.id
        latest.writer_content_fingerprint = draft.content_fingerprint
        db.commit()

        service = LongFormEvaluationService()

        def latest_is_fresh_pass(session, chapter):
            assert session is db and chapter.id == latest.id
            return None, "PASS", []

        monkeypatch.setattr(service, "_current_quality", latest_is_fresh_pass)
        result = service.next_chapter(db, project.id)

        assert result["task"]["number"] == 8
        assert result["chapter"] is None
        assert result["quality_status"] is None
        assert result["ready"] is True
        assert result["blocked_reasons"] == []


def test_phase5_next_chapter_returns_latest_stale_approval_for_repair(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="resume stale latest chapter")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 8}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        db.add_all([_planned_chapter(project.id, plan.id, number) for number in (7, 8)])
        chapter7 = Chapter(project_id=project.id, number=7, title="合成章节 7", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure-7")
        chapter8 = Chapter(project_id=project.id, number=8, title="合成章节 8", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure-8")
        db.add_all([chapter7, chapter8]); db.commit()
        draft = _writer_draft(project.id, chapter8.id, chapter8.number)
        db.add(draft); db.flush()
        chapter8.current_writer_draft_id = draft.id
        chapter8.writer_content_fingerprint = draft.content_fingerprint
        db.commit()

        service = LongFormEvaluationService()

        def latest_is_stale(session, chapter):
            assert session is db and chapter.id == chapter8.id
            return None, "STALE", ["WRITER_SOURCE_CHANGED"]

        monkeypatch.setattr(service, "_current_quality", latest_is_stale)
        result = service.next_chapter(db, project.id)

        assert result["task"]["number"] == 8
        assert result["chapter"]["id"] == chapter8.id
        assert result["chapter"]["quality_status"] == "PASS"
        assert result["chapter"]["effective_quality_status"] == "STALE"
        assert result["quality_status"] == "STALE"
        assert result["quality_freshness_reasons"] == ["WRITER_SOURCE_CHANGED"]
        assert result["blocked_reasons"] == []
        assert result["ready"] is True


def test_phase5_evaluation_detects_formal_history_timeline_regression():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="timeline")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        db.add(StoryPlanChapter(project_id=project.id, plan_id=plan.id, number=1, volume_number=1, arc_number=1, title="一", summary="一", objective="一", conflict="一", start_state={}, end_state={}, must_events=[], forbidden_events=[], allowed_reveals=[], forbidden_reveals=[], foreshadow_create=[], foreshadow_payoff=[], character_changes=[], consequences=[], scene_beats=[], target_words=3000, pace="MEDIUM", locked=True))
        db.add_all([Scene(project_id=project.id, sequence=1, world_time=datetime(2041, 1, 2), status=SceneStatus.OCCURRED, history_status="ACTIVE"), Scene(project_id=project.id, sequence=2, world_time=datetime(2041, 1, 1), status=SceneStatus.OCCURRED, history_status="ACTIVE")]); db.commit()
        result = LongFormEvaluationService().evaluate(db, project.id)
        assert result["status"] == "ATTENTION_REQUIRED"
        assert result["continuity"]["timeline_errors"]


def test_phase5_evaluation_reports_missing_world_time_as_non_blocking_warning(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="missing world time warning")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        task = _planned_chapter(project.id, plan.id, 1)
        missing_time = Scene(project_id=project.id, sequence=1, world_time=None, status=SceneStatus.OCCURRED, history_status="ACTIVE")
        valid_time = Scene(project_id=project.id, sequence=2, world_time=datetime(2041, 1, 2), status=SceneStatus.OCCURRED, history_status="ACTIVE")
        staged_missing_time = Scene(project_id=project.id, sequence=3, world_time=None, status=SceneStatus.OCCURRED, history_status="STAGED")
        planned_missing_time = Scene(project_id=project.id, sequence=4, world_time=None, status=SceneStatus.PLANNED, history_status="ACTIVE")
        chapter = Chapter(
            project_id=project.id,
            number=1,
            title="合成章节 1",
            source_scene_ids=[],
            active=True,
            status="QUALITY_APPROVED",
            quality_status="PASS",
            structure_status="PROVISIONAL",
            structure_fingerprint="structure-1",
        )
        db.add_all([task, missing_time, valid_time, staged_missing_time, planned_missing_time, chapter]); db.flush()
        chapter.source_scene_ids = [missing_time.id]
        db.commit()

        service = LongFormEvaluationService()
        monkeypatch.setattr(service, "_current_quality", lambda *_args, **_kwargs: (None, "PASS", []))
        result = service.evaluate(db, project.id)

        assert result["continuity"]["timeline_warnings"] == [{
            "scene_id": missing_time.id,
            "sequence": 1,
            "chapter_number": 1,
        }]
        assert result["continuity"]["timeline_errors"] == []
        assert result["status"] == "HEALTHY"


def test_phase5_evaluation_uses_effective_status_for_stale_approval(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="stale quality status")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 1}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        task = StoryPlanChapter(project_id=project.id, plan_id=plan.id, number=1, volume_number=1, arc_number=1, title="一", summary="一", objective="一", conflict="一", start_state={}, end_state={}, must_events=[], forbidden_events=[], allowed_reveals=[], forbidden_reveals=[], foreshadow_create=[], foreshadow_payoff=[], character_changes=[], consequences=[], scene_beats=[], target_words=3000, pace="MEDIUM", locked=True)
        chapter = Chapter(project_id=project.id, number=1, title="一", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure")
        db.add_all([task, chapter]); db.flush()
        draft = ChapterWriterDraft(project_id=project.id, chapter_id=chapter.id, version=1, status=WriterDraftStatus.ADOPTED, origin=WriterDraftOrigin.WRITER, request_fingerprint="writer-request", chapter_structure_fingerprint="structure", chapter_source_fingerprint="chapter-source", writer_context_fingerprint="writer-context", source_structure_status="PROVISIONAL", source_scene_ids=[], source_manifest={}, writing_bible_fingerprint="writing-bible", pov_mode=WriterPOVMode.OBJECTIVE, content="Synthetic chapter text.", content_fingerprint="content-current", word_count=3, scene_coverage=[], source_refs=[], validation_report={})
        db.add(draft); db.flush()
        assessment = ChapterQualityAssessment(project_id=project.id, chapter_id=chapter.id, writer_draft_id=draft.id, version=1, status="PASS", active=True, request_fingerprint="quality-request", content_fingerprint=draft.content_fingerprint, writer_context_fingerprint=draft.writer_context_fingerprint, chapter_source_fingerprint=draft.chapter_source_fingerprint, anti_ai_bible_fingerprint="anti-ai", writing_bible_fingerprint=draft.writing_bible_fingerprint, quality_config={}, quality_config_fingerprint="quality-config", quality_context_fingerprint="quality-context", deterministic_report={}, critic_report={}, decision_reason_codes=["OLD_REVIEW_REASON"])
        db.add(assessment); db.flush()
        chapter.current_writer_draft_id = draft.id
        chapter.writer_content_fingerprint = draft.content_fingerprint
        chapter.current_quality_assessment_id = assessment.id
        db.commit()

        def stale_assessment(self, session, item, *, require_current=False):
            assert session is db and item.id == assessment.id and require_current is True
            return {"fresh": False, "current": True, "reasons": ["WRITER_SOURCE_CHANGED"]}

        monkeypatch.setattr("app.long_form.QualityAssessmentFreshnessChecker.check", stale_assessment)
        result = LongFormEvaluationService().evaluate(db, project.id)

        row = result["chapters"][0]
        assert row["quality_status"] == "STALE"
        assert row["chapter"]["quality_status"] == "PASS"
        assert row["chapter"]["effective_quality_status"] == "STALE"
        assert row["quality_freshness_reasons"] == ["WRITER_SOURCE_CHANGED"]
        assert row["overall_score"] is None
        assert row["decision_reason_codes"] == []
        assert result["summary"]["approved"] == 0
        assert result["summary"]["blocked"] == 1
        assert result["summary"]["quality_pass_rate"] == 0.0
        assert result["status"] == "ATTENTION_REQUIRED"

        def fresh_assessment(self, session, item, *, require_current=False):
            assert session is db and item.id == assessment.id and require_current is True
            return {"fresh": True, "current": True, "reasons": []}

        monkeypatch.setattr("app.long_form.QualityAssessmentFreshnessChecker.check", fresh_assessment)
        assessment.overall_score = 86.0
        assessment.decision_reason_codes = []
        db.commit()
        fresh_result = LongFormEvaluationService().evaluate(db, project.id)

        fresh_row = fresh_result["chapters"][0]
        assert fresh_row["quality_status"] == "PASS"
        assert fresh_row["chapter"]["quality_status"] == "PASS"
        assert fresh_row["chapter"]["effective_quality_status"] == "PASS"
        assert fresh_row["overall_score"] == 86.0
        assert fresh_result["summary"]["approved"] == 1
        assert fresh_result["summary"]["blocked"] == 0
        assert fresh_result["summary"]["quality_pass_rate"] == 1.0
        assert fresh_result["status"] == "HEALTHY"


def test_phase5_evaluation_flags_current_draft_without_matching_assessment():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="unmatched quality assessment")
        db.add(project); db.flush()
        plan = StoryPlan(project_id=project.id, version=1, status=StoryPlanStatus.APPROVED, framing={"target_chapters": 1}, premise="seed", macro_plan={}, style_guide={}, anti_ai_rules={}, source_fingerprint="plan")
        db.add(plan); db.flush()
        task = StoryPlanChapter(project_id=project.id, plan_id=plan.id, number=1, volume_number=1, arc_number=1, title="一", summary="一", objective="一", conflict="一", start_state={}, end_state={}, must_events=[], forbidden_events=[], allowed_reveals=[], forbidden_reveals=[], foreshadow_create=[], foreshadow_payoff=[], character_changes=[], consequences=[], scene_beats=[], target_words=3000, pace="MEDIUM", locked=True)
        chapter = Chapter(project_id=project.id, number=1, title="一", source_scene_ids=[], active=True, status="QUALITY_APPROVED", quality_status="PASS", structure_status="PROVISIONAL", structure_fingerprint="structure")
        db.add_all([task, chapter]); db.flush()
        old_draft = ChapterWriterDraft(project_id=project.id, chapter_id=chapter.id, version=1, status=WriterDraftStatus.ADOPTED, origin=WriterDraftOrigin.WRITER, request_fingerprint="writer-request-old", chapter_structure_fingerprint="structure", chapter_source_fingerprint="chapter-source-old", writer_context_fingerprint="writer-context-old", source_structure_status="PROVISIONAL", source_scene_ids=[], source_manifest={}, writing_bible_fingerprint="writing-bible", pov_mode=WriterPOVMode.OBJECTIVE, content="Synthetic old chapter text.", content_fingerprint="content-old", word_count=3, scene_coverage=[], source_refs=[], validation_report={})
        db.add(old_draft); db.flush()
        old_assessment = ChapterQualityAssessment(project_id=project.id, chapter_id=chapter.id, writer_draft_id=old_draft.id, version=1, status="PASS", active=True, request_fingerprint="quality-request-old", content_fingerprint=old_draft.content_fingerprint, writer_context_fingerprint=old_draft.writer_context_fingerprint, chapter_source_fingerprint=old_draft.chapter_source_fingerprint, anti_ai_bible_fingerprint="anti-ai", writing_bible_fingerprint=old_draft.writing_bible_fingerprint, quality_config={}, quality_config_fingerprint="quality-config", quality_context_fingerprint="quality-context", deterministic_report={}, critic_report={}, decision_reason_codes=[])
        db.add(old_assessment); db.flush()
        current_draft = ChapterWriterDraft(project_id=project.id, chapter_id=chapter.id, version=2, status=WriterDraftStatus.ADOPTED, origin=WriterDraftOrigin.WRITER, request_fingerprint="writer-request-current", chapter_structure_fingerprint="structure", chapter_source_fingerprint="chapter-source-current", writer_context_fingerprint="writer-context-current", source_structure_status="PROVISIONAL", source_scene_ids=[], source_manifest={}, writing_bible_fingerprint="writing-bible", pov_mode=WriterPOVMode.OBJECTIVE, content="Synthetic current chapter text.", content_fingerprint="content-current", word_count=4, scene_coverage=[], source_refs=[], validation_report={})
        db.add(current_draft); db.flush()
        chapter.current_writer_draft_id = current_draft.id
        chapter.writer_content_fingerprint = current_draft.content_fingerprint
        chapter.current_quality_assessment_id = old_assessment.id
        db.commit()

        result = LongFormEvaluationService().evaluate(db, project.id)

        row = result["chapters"][0]
        assert row["quality_status"] == "NOT_ASSESSED"
        assert row["chapter"]["quality_status"] == "PASS"
        assert row["chapter"]["effective_quality_status"] == "NOT_ASSESSED"
        assert row["quality_freshness_reasons"] == ["QUALITY_NOT_ASSESSED"]
        assert row["overall_score"] is None
        assert row["decision_reason_codes"] == []
        assert result["summary"]["approved"] == 0
        assert result["summary"]["blocked"] == 1
        assert result["summary"]["quality_pass_rate"] == 0.0
        assert result["status"] == "ATTENTION_REQUIRED"


def test_phase5_golden_regression_returns_machine_readable_summary():
    corpus = {"book": {}, "characters": [{"id": "c"}] * 10, "canon": [{"id": f"f{i}"} for i in range(20)], "threads": [{"id": f"t{i}"} for i in range(10)], "arcs": [], "chapters": [], "timeline": [], "foreshadowings": [], "knowledge_matrix": {}, "style_samples": []}
    report = evaluate_golden_corpus(corpus)
    assert report["protocol"] == "golden-long-form-regression-v1"
    assert report["passed"] is False
    assert isinstance(report["issue_counts"], dict)

