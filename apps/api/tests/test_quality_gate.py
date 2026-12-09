import json
from copy import deepcopy
from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api
from app.ai.errors import MODEL_TIMEOUT, ModelProviderError
from app.ai.fake import FakeModelProvider
from app.ai.provider import ModelResult
from app.db import Base
from app.main import app
from app.models import (
    AntiAIBible, AutoDirectorRun, Chapter, ChapterQualityAssessment,
    ChapterQualityFinding, ChapterWorldBranch, ChapterWriterDraft, Character,
    ChapterWorldBranchStatus, ExecutionTrace, Project, Scene, ProjectModelConfig,
    StoryPlanStatus, VolumeContract, VolumeContractStatus, WritingBible,
    WriterDraftOrigin, WriterDraftStatus,
)
from app.narrative_structure import NarrativeStructureService
from app.planning import chapter_task_context, persist_plan, required_event_specs
from app.quality import (
    AntiAIBibleResolver, AntiAIStyleRuleEngine, CriticOutputValidator, CriticPromptBuilder, build_required_event_evidence,
    build_forbidden_event_evidence, forbidden_event_specs,
    NarrativeRepetitionDetector, NovelContinuityQualityChecker, QualityAssessmentAudit, QualityContextBuilder,
    QualityAssessmentFreshnessChecker, QualityDecisionEngine, QualityDomainError, QualityGateConfigResolver, QualityGateService,
    QualityRepairPromptBuilder, QualityRepairService, assessment_payload, finding_fingerprint, validate_required_event_evidence,
)
from app.writer import WriterContextFingerprintBuilder, WriterProjectionService


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


def writer_response(chapter, prose="The door opens.", **changes):
    value = {"chapter_title": "Door", "prose": prose, "scene_coverage": chapter.source_scene_ids, "source_refs": [], "pov_character_id": None}
    value.update(changes)
    return json.dumps(value)


def critic_response(decision="PASS", overall=95, findings=None, **score_changes):
    scores = {"factual_grounding": 95, "pov_compliance": 95, "reveal_safety": 95, "style_naturalness": 95, "repetition": 95, "pacing": 95, "voice_consistency": 95, "overall": overall}
    scores.update(score_changes)
    return json.dumps({"decision": decision, "scores": scores, "findings": findings or []})


@pytest.fixture()
def quality_project(session):
    project = Project(name="Quality", min_chapter_words=None, max_chapter_words=None, autonomy_settings={"quality_gate": {"require_critic": True}})
    session.add(project); session.flush()
    actor = Character(project_id=project.id, name="Lin")
    session.add(actor); session.flush()
    scene = Scene(project_id=project.id, sequence=1, world_time=datetime(2026, 1, 1), location="hall", participants=[actor.id], facts=[], result={}, summary="summary", intent="intent", story_threads=[], status="OCCURRED", history_status="ACTIVE")
    session.add(scene); session.flush(); NarrativeStructureService().sync(session, project.id); session.commit()
    chapter = session.scalar(select(Chapter).where(Chapter.project_id == project.id, Chapter.active.is_(True)))
    draft = WriterProjectionService().render(session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=FakeModelProvider(writer_response(chapter)), model="writer-test")
    WriterProjectionService().adopt(session, draft.id); session.commit()
    return project, actor, scene, chapter, draft


def assess_pass(session, chapter, key=None):
    request = {"client_request_id": key} if key else {}
    return QualityGateService().assess(session, chapter.id, request, provider=FakeModelProvider(critic_response()), model="critic-test")


def test_default_anti_ai_bible_is_read_only(quality_project, session):
    before = session.scalar(select(func.count(AntiAIBible.id)))
    value = AntiAIBibleResolver().resolve(session, quality_project[0].id)
    assert value["id"] is None and value["rules"]["disabled_expressions"] == []
    assert session.scalar(select(func.count(AntiAIBible.id))) == before


def test_anti_ai_bible_fingerprint_includes_version(quality_project, session):
    project = quality_project[0]
    first = AntiAIBible(project_id=project.id, version=1, active=True)
    session.add(first); session.flush(); fp1 = AntiAIBibleResolver().resolve(session, project.id)["fingerprint"]
    first.active = False; second = AntiAIBible(project_id=project.id, version=2, active=True)
    session.add(second); session.flush(); fp2 = AntiAIBibleResolver().resolve(session, project.id)["fingerprint"]
    assert fp1 != fp2


def test_multiple_active_anti_ai_bibles_fail_closed(quality_project, session):
    project = quality_project[0]
    session.add_all([AntiAIBible(project_id=project.id, version=1, active=True), AntiAIBible(project_id=project.id, version=2, active=True)]); session.flush()
    with pytest.raises(QualityDomainError, match="ANTI_AI_BIBLE_AMBIGUOUS"):
        AntiAIBibleResolver().resolve(session, project.id)


@pytest.mark.parametrize("limits", [{"unknown": 1}, {"expressions": []}, {"punctuation": {"!": -1}}, {"repeated_exact_sentence": 0}])
def test_invalid_frequency_schema_is_rejected(limits):
    rules = {**AntiAIBibleResolver.DEFAULT, "frequency_limits": limits}
    with pytest.raises(QualityDomainError, match="ANTI_AI_BIBLE_INVALID"):
        AntiAIBibleResolver.validate(rules)


def test_disabled_expression_is_blocking():
    rules = {**AntiAIBibleResolver.DEFAULT, "disabled_expressions": ["不由得"]}
    report = AntiAIStyleRuleEngine().evaluate("他不由得皱眉。", rules)
    finding = report["findings"][0]
    assert finding["severity"] == "BLOCKING" and finding["rule_code"] == "ANTI_AI_DISABLED_EXPRESSION"
    assert "他不由得皱眉。"[finding["start_offset"]:finding["end_offset"]] == finding["excerpt"]


def test_warning_expression_is_nonblocking():
    rules = {**AntiAIBibleResolver.DEFAULT, "warning_expressions": ["与此同时"]}
    finding = AntiAIStyleRuleEngine().evaluate("与此同时，门开了。", rules)["findings"][0]
    assert finding["severity"] == "MINOR"


def test_expression_frequency_limit_is_deterministic():
    rules = {**AntiAIBibleResolver.DEFAULT, "frequency_limits": {"expressions": {"于是": 1}}}
    report = AntiAIStyleRuleEngine().evaluate("于是他走。于是她停。", rules)
    assert [item["rule_code"] for item in report["findings"]] == ["ANTI_AI_EXPRESSION_FREQUENCY"]


def test_punctuation_frequency_limit_is_deterministic():
    rules = {**AntiAIBibleResolver.DEFAULT, "frequency_limits": {"punctuation": {"!": 1}}}
    report = AntiAIStyleRuleEngine().evaluate("Stop!!", rules)
    assert report["findings"][0]["rule_code"] == "ANTI_AI_PUNCTUATION_FREQUENCY"


def test_unicode_normalization_detects_fullwidth_expression():
    rules = {**AntiAIBibleResolver.DEFAULT, "disabled_expressions": ["ABC"]}
    report = AntiAIStyleRuleEngine().evaluate("ＡＢＣ", rules)
    assert report["findings"][0]["excerpt"] == "ＡＢＣ"


def test_whitespace_normalization_is_stable():
    rules = {**AntiAIBibleResolver.DEFAULT, "disabled_expressions": ["he said"]}
    assert AntiAIStyleRuleEngine().evaluate("he   said", rules)["metrics"]["disabled_hit_count"] == 1


def test_repeated_exact_sentence_is_detected():
    findings, metrics = NarrativeRepetitionDetector().detect("He waits. He waits. He waits.", {"repeated_exact_sentence": 3})
    assert metrics["repeated_exact_sentences"] == 1 and any(item["rule_code"] == "REPEATED_EXACT_SENTENCE" for item in findings)


def test_repeated_paragraph_opening_is_detected():
    prose = "他看着远处。\n他看着门口。\n他看着窗外。"
    findings, _ = NarrativeRepetitionDetector().detect(prose, {"repeated_paragraph_opening": 3})
    assert any(item["rule_code"] == "REPEATED_PARAGRAPH_OPENING" for item in findings)


def test_time_prefixed_sentences_are_excluded_from_repeated_sentence_prefixes():
    prose = "06:00，潮汐站亮起一盏灯。06:30，值班员打开闸门。06:45，警报再次响起。"
    findings, metrics = NarrativeRepetitionDetector().detect(prose, {})

    assert not any(item["rule_code"] == "REPEATED_SENTENCE_PREFIX" for item in findings)
    assert metrics["repeated_sentence_prefixes"] == 0


def test_repeated_chinese_sentence_opening_is_still_detected():
    prose = "潮汐站亮起一盏灯。潮汐站打开闸门。潮汐站发出警报。"
    findings, metrics = NarrativeRepetitionDetector().detect(prose, {})

    assert any(item["rule_code"] == "REPEATED_SENTENCE_PREFIX" for item in findings)
    assert metrics["repeated_sentence_prefixes"] == 1


def test_repetition_findings_point_to_first_unicode_occurrence_after_newlines():
    prose = "先行🛰。\n\n🧭甲乙起步。\n\n🧭甲乙停下。\n\n🧭甲乙回望。\n\n主线开启。🌊海岸退去。🌊海岸再退。🌊海岸又退。"
    findings, _ = NarrativeRepetitionDetector().detect(prose, {})

    for rule_code, excerpt in (
        ("REPEATED_PARAGRAPH_OPENING", "🧭甲乙"),
        ("REPEATED_SENTENCE_PREFIX", "🌊海岸"),
    ):
        finding = next(item for item in findings if item["rule_code"] == rule_code)
        assert finding["start_offset"] == prose.index(excerpt)
        assert prose[finding["start_offset"] : finding["end_offset"]] == finding["excerpt"] == excerpt


def test_normal_name_repetition_does_not_block():
    report = AntiAIStyleRuleEngine().evaluate("Lin came. Lin spoke. Lin left.", AntiAIBibleResolver.DEFAULT)
    assert not any(item["severity"] == "BLOCKING" for item in report["findings"])


def test_prose_statistics_are_reported():
    metrics = AntiAIStyleRuleEngine().evaluate("“Hi.”\nNext.", AntiAIBibleResolver.DEFAULT)["metrics"]
    assert metrics["char_count"] > 0 and metrics["word_count"] == 2 and metrics["paragraph_count"] == 2 and metrics["sentence_count"] == 2


def test_quality_accepts_scoped_legacy_marker_for_author_preserved_unknowns():
    from app.world_resolution import (
        AUTHOR_ACCEPTED_UNRESOLVED_MARKER,
        AUTHOR_ACCEPTED_UNRESOLVED_MODE,
        AUTHOR_ACCEPTED_UNRESOLVED_REASON,
    )
    from app.models import AutoDirectorRun, ChapterWorldBranch, ScenePerformanceTurn

    project_id = "quality-project"
    chapter = SimpleNamespace(id="chapter-6", project_id=project_id, number=6)
    branch = SimpleNamespace(
        id="branch-6",
        project_id=project_id,
        chapter_id=chapter.id,
        chapter_number=6,
        run_id="auto-run",
        status=SimpleNamespace(value="OPEN"),
        scene_ids=["scene-1"],
        performance_ids=["performance-1"],
    )
    policy = {
        "chapter_number": 6,
        "plan_id": "plan-1",
        "branch_id": branch.id,
        "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
        "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
    }
    parent_run = SimpleNamespace(
        id=branch.run_id,
        project_id=project_id,
        run_mode="AUTHOR_GUIDED_VOLUME",
        context={"plan_id": "plan-1", "author_unresolved_world_resolution_policy": policy},
    )
    turn_id = "turn-1"
    resolution = SimpleNamespace(
        id="resolution-1",
        project_id=project_id,
        performance_id="performance-1",
        performance_turn_id=turn_id,
        status="UNRESOLVED",
        outcome="UNRESOLVED",
        missing_information=["input is not supported"],
        objective_facts=[],
        state_effects=[],
    )
    turn = SimpleNamespace(
        id=turn_id,
        project_id=project_id,
        performance_id="performance-1",
        validation_result={AUTHOR_ACCEPTED_UNRESOLVED_MARKER: {
            "authorized": True,
            "auto_director_run_id": parent_run.id,
            "plan_id": "plan-1",
            "chapter_number": 6,
            "branch_id": branch.id,
            "performance_turn_id": turn_id,
            "resolution_id": resolution.id,
            "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
            # Older author approvals did not persist the reason code.
        }},
    )
    records = {
        (ScenePerformanceTurn, turn.id): turn,
        (ChapterWorldBranch, branch.id): branch,
        (AutoDirectorRun, parent_run.id): parent_run,
    }

    class SessionView:
        def get(self, model, record_id):
            return records.get((model, record_id))

        def scalar(self, _statement):
            return resolution

    checker = NovelContinuityQualityChecker()
    context = {"writer_safe_context": {"source_manifest": {"world_branch_id": branch.id}}}
    scene = {"scene_id": "scene-1", "performance_id": "performance-1"}
    turn_projection = {"id": turn.id}
    assert checker._authorized_unresolved_noop(SessionView(), chapter, context["writer_safe_context"]["source_manifest"], scene, turn_projection)

    branch.status = SimpleNamespace(value="STALE")
    assert not checker._authorized_unresolved_noop(SessionView(), chapter, context["writer_safe_context"]["source_manifest"], scene, turn_projection)

    branch.status = SimpleNamespace(value="OPEN")
    resolution.state_effects = [{"unsupported": True}]
    assert not checker._authorized_unresolved_noop(SessionView(), chapter, context["writer_safe_context"]["source_manifest"], scene, turn_projection)


def test_single_rare_word_is_not_misclassified():
    report = AntiAIStyleRuleEngine().evaluate("他攥紧刀柄，跨过门槛。", AntiAIBibleResolver.DEFAULT)
    assert not any(item["rule_code"] == "RARE_WORD_FREQUENCY_ANOMALY" for item in report["findings"])


def test_rare_word_overuse_is_reported():
    prose = "攥住绳头。再次攥住刀柄。她又攥紧衣角。最后还在攥着门闩。"
    report = AntiAIStyleRuleEngine().evaluate(prose, AntiAIBibleResolver.DEFAULT)
    assert any(item["rule_code"] == "RARE_WORD_FREQUENCY_ANOMALY" for item in report["findings"])


def test_low_information_scenery_is_reported_but_actionable_scene_passes():
    empty = "夜色沉沉，风吹过树梢。月光落在屋檐，远处的灯影摇晃。雾气漫过街道，雨丝斜斜落下。"
    assert any(item["rule_code"] == "LOW_INFORMATION_SCENERY" for item in AntiAIStyleRuleEngine().evaluate(empty, AntiAIBibleResolver.DEFAULT)["findings"])
    meaningful = "夜色压下来，风吹过树梢。林越踩灭火星，推门冲进雨里。月光落在屋檐，他抬头看见旗杆上的血。"
    assert not any(item["rule_code"] == "LOW_INFORMATION_SCENERY" for item in AntiAIStyleRuleEngine().evaluate(meaningful, AntiAIBibleResolver.DEFAULT)["findings"])


def test_repeated_dialogue_information_is_reported():
    rules = {**AntiAIBibleResolver.DEFAULT, "frequency_limits": {"dialogue": {"max_similarity": 0.8, "max_recap_count": 0}}}
    report = AntiAIStyleRuleEngine().evaluate('“你要走吗？”\n“你要走吗？”\n“我现在就走。”', rules)
    assert any(item["rule_code"] == "DIALOGUE_INFORMATION_REPEAT" for item in report["findings"])


def test_ai_style_density_metrics_and_rules_are_reported():
    prose = "他意识到自己很紧张，仿佛一切都失去了意义。这一刻意味着命运的齿轮开始转动。既然如此而且如此，不是退缩而是前进。"
    report = AntiAIStyleRuleEngine().evaluate(prose, AntiAIBibleResolver.DEFAULT)
    codes = {item["rule_code"] for item in report["findings"]}
    assert "EXPLICIT_EMOTION_EXPLANATION" in codes or "COGNITIVE_EXPLANATION_OVERUSE" in codes
    assert report["metrics"]["cognitive_explanation_count"] >= 2


def test_finding_fingerprint_ignores_random_identity():
    base = {"source": "DETERMINISTIC", "category": "FORMAT", "severity": "MINOR", "rule_code": "X", "message": "m", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": [], "metadata": {}}
    assert finding_fingerprint(base | {"id": "one"}) == finding_fingerprint(base | {"id": "two"})


def test_quality_config_uses_project_defaults(quality_project):
    config = QualityGateConfigResolver().resolve(quality_project[0], {})
    assert config.require_critic is True and config.min_overall_score == 70


def test_quality_config_request_overrides_project(quality_project):
    config = QualityGateConfigResolver().resolve(quality_project[0], {"config": {"require_critic": False, "min_overall_score": 90}})
    assert config.require_critic is False and config.min_overall_score == 90


@pytest.mark.parametrize("config", [{"min_overall_score": 101}, {"max_repair_attempts": 4}, {"unknown": True}])
def test_invalid_quality_config_is_rejected(quality_project, config):
    with pytest.raises(QualityDomainError, match="INVALID_QUALITY_GATE_CONFIG"):
        QualityGateConfigResolver().resolve(quality_project[0], {"config": config})


def test_critic_parser_accepts_strict_payload():
    value = CriticOutputValidator().parse(critic_response(), "prose", [])
    assert value["decision"] == "PASS" and value["scores"]["overall"] == 95


def test_critic_parser_accepts_single_wrapped_json_object():
    value = CriticOutputValidator().parse(f"Analysis:\n{critic_response()}\nDone.", "prose", [])
    assert value["decision"] == "PASS"


@pytest.mark.parametrize("content", ["not json", "```json\n{}\n```", json.dumps({"decision": "PASS"}), critic_response(overall=101)])
def test_malformed_critic_is_rejected(content):
    with pytest.raises(QualityDomainError, match="MODEL_OUTPUT_INVALID"):
        CriticOutputValidator().parse(content, "prose", [])


def test_critic_unknown_category_is_rejected():
    finding = {"category": "AI_PROBABILITY", "severity": "MINOR", "message": "bad", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    with pytest.raises(QualityDomainError, match="CRITIC_FINDING_CATEGORY_INVALID"):
        CriticOutputValidator().parse(critic_response(findings=[finding]), "prose", [])


def test_critic_invalid_optional_finding_span_is_dropped_without_changing_the_finding():
    finding = {"category": "CLARITY", "severity": "MINOR", "message": "bad", "start_offset": 0, "end_offset": 4, "excerpt": "wrong", "source_refs": []}
    validator = CriticOutputValidator()

    parsed = validator.parse(critic_response(findings=[finding]), "text", [])

    assert parsed["findings"][0]["message"] == "bad"
    assert parsed["findings"][0]["start_offset"] is None
    assert parsed["findings"][0]["end_offset"] is None
    assert parsed["findings"][0]["excerpt"] is None
    assert validator.validation_warnings == ["CRITIC_FINDING_SPAN_DROPPED:0:CLARITY"]


def test_critic_invalid_finding_source_ref_is_still_rejected():
    finding = {"category": "CLARITY", "severity": "MINOR", "message": "bad", "start_offset": 0, "end_offset": 4, "excerpt": "wrong", "source_refs": [{"source_type": "SCENE", "source_id": "hidden"}]}
    with pytest.raises(QualityDomainError, match="CRITIC_SOURCE_REF_INVALID"):
        CriticOutputValidator().parse(critic_response(findings=[finding]), "text", [])


def test_critic_source_ref_repair_prompt_removes_unsupported_reference(quality_project, session):
    chapter = quality_project[3]
    invalid = json.loads(critic_response())
    invalid["findings"] = [{
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "A synthetic observation.",
        "start_offset": None,
        "end_offset": None,
        "excerpt": None,
        "source_refs": [{"source_type": "SCENE", "source_id": "hidden-source"}],
    }]
    provider = FakeModelProvider([
        json.dumps(invalid),
        critic_response(),
    ])

    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "critic-unsupported-source-ref-repair"},
        provider=provider,
        model="critic-test",
    )

    repair = json.loads(provider.messages[1][-1]["content"])
    assert provider.calls == 2
    assert "Remove unsupported references" in repair["instruction"]
    assert repair["validation_error"] == "CRITIC_SOURCE_REF_INVALID"
    assert repair["validation_detail"] == {
        "finding_index": 0,
        "invalid_reference_count": 1,
        "allowed_reference_count": 1,
    }
    assert assessment.status.value == "PASS"
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]
    assert "hidden-source" not in json.dumps(assessment.critic_report)


def test_critic_source_ref_failure_persists_only_safe_validation_counts(quality_project, session):
    chapter = quality_project[3]
    invalid = json.loads(critic_response())
    invalid["findings"] = [{
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "Synthetic finding.",
        "start_offset": None,
        "end_offset": None,
        "excerpt": None,
        "source_refs": [{"source_type": "SCENE", "source_id": "private-invalid-id"}],
    }]
    provider = FakeModelProvider([json.dumps(invalid)] * 3)

    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "critic-source-ref-failure-diagnostics"},
        provider=provider,
        model="critic-test",
    )

    expected_detail = {
        "finding_index": 0,
        "invalid_reference_count": 1,
        "allowed_reference_count": 1,
    }
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id))
    assert assessment.status.value == "FAILED"
    assert provider.calls == 3
    assert assessment.critic_report["validation_error"] == "CRITIC_SOURCE_REF_INVALID"
    assert assessment.critic_report["validation_detail"] == expected_detail
    assert trace.validation_report == {
        "validation_error": "CRITIC_SOURCE_REF_INVALID",
        "validation_detail": expected_detail,
    }
    assert "private-invalid-id" not in json.dumps(assessment.critic_report)
    assert "private-invalid-id" not in json.dumps(trace.validation_report)


def test_critic_unique_exact_excerpt_normalizes_incorrect_offsets():
    prose = "开门后，她把钥匙放回桌上。"
    excerpt = "把钥匙放回桌上"
    finding = {
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "note",
        "start_offset": 0,
        "end_offset": len(excerpt),
        "excerpt": excerpt,
        "source_refs": [],
    }

    parsed = CriticOutputValidator().parse(critic_response(findings=[finding]), prose, [])

    assert parsed["findings"][0]["start_offset"] == prose.index(excerpt)
    assert parsed["findings"][0]["end_offset"] == prose.index(excerpt) + len(excerpt)


def test_critic_near_exact_excerpt_uses_the_reported_source_span():
    prose = "风从门缝里钻进来。她把档案交给同伴，随后把记录器留在桌面。"
    exact_excerpt = "她把档案交给同伴，随后把记录器留在桌面。"
    excerpt = exact_excerpt[:8] + "同" + exact_excerpt[9:]
    start = prose.index(exact_excerpt)
    finding = {
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "note",
        "start_offset": start,
        "end_offset": start + len(excerpt),
        "excerpt": excerpt,
        "source_refs": [],
    }

    parsed = CriticOutputValidator().parse(critic_response(findings=[finding]), prose, [])

    assert parsed["findings"][0]["excerpt"] == exact_excerpt
    assert parsed["findings"][0]["start_offset"] == start
    assert parsed["findings"][0]["end_offset"] == start + len(exact_excerpt)


def test_critic_wrong_quote_is_not_replaced_from_the_reported_span():
    prose = "abcdefghijklmno"
    finding = {
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "note",
        "start_offset": 0,
        "end_offset": len(prose),
        "excerpt": "123456789012345",
        "source_refs": [],
    }

    validator = CriticOutputValidator()
    parsed = validator.parse(critic_response(findings=[finding]), prose, [])

    assert parsed["findings"][0]["excerpt"] is None
    assert parsed["findings"][0]["start_offset"] is None
    assert parsed["findings"][0]["end_offset"] is None
    assert validator.validation_warnings == ["CRITIC_FINDING_SPAN_DROPPED:0:CLARITY"]


def test_critic_ambiguous_exact_excerpt_does_not_normalize_offsets():
    prose = "她说出同一句话。随后，她又说出同一句话。"
    excerpt = "同一句话"
    finding = {
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "note",
        "start_offset": 0,
        "end_offset": len(excerpt),
        "excerpt": excerpt,
        "source_refs": [],
    }

    validator = CriticOutputValidator()
    parsed = validator.parse(critic_response(findings=[finding]), prose, [])

    assert parsed["findings"][0]["excerpt"] is None
    assert parsed["findings"][0]["start_offset"] is None
    assert parsed["findings"][0]["end_offset"] is None
    assert validator.validation_warnings == ["CRITIC_FINDING_SPAN_DROPPED:0:CLARITY"]


def test_critic_hidden_ref_is_rejected():
    finding = {"category": "POV_COMPLIANCE", "severity": "BLOCKING", "message": "leak", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": [{"source_type": "TURN", "source_id": "hidden"}]}
    with pytest.raises(QualityDomainError, match="CRITIC_SOURCE_REF_INVALID"):
        CriticOutputValidator().parse(critic_response(findings=[finding]), "text", [])


def test_critic_visible_ref_is_accepted():
    finding = {"category": "CONTINUITY", "severity": "INFO", "message": "note", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": [{"source_type": "SCENE", "source_id": "s"}]}
    value = CriticOutputValidator().parse(critic_response(findings=[finding]), "text", [{"source_type": "SCENE", "source_id": "s"}])
    assert value["findings"][0]["source_refs"][0]["source_id"] == "s"


def test_critic_voice_review_uses_only_supplied_preferences_without_forcing_tics():
    messages = CriticPromptBuilder().build({
        "writer_safe_context": {"character_voice_profiles": {"character-1": {"voice": {"register": "简短克制"}}}},
        "prose": "“明天再说。”她把账本合上。",
    })
    system = messages[0]["content"]
    assert "character_voice_profiles" in system
    assert "Do not require repeated catchphrases" in system
    assert "When no profile exists, do not invent a voice contract" in system


def test_critic_prompt_freezes_exact_runtime_score_and_finding_schema():
    messages = CriticPromptBuilder().build({
        "writer_safe_context": {},
        "prose": "空房里有一张桌子。",
    })
    system = messages[0]["content"]
    output_contract = json.loads(messages[1]["content"])["OUTPUT_CONTRACT"]

    assert "Do not rename, omit, abbreviate, or add fields" in system
    assert "Findings must be an array of objects" in system
    assert "Allowed finding categories are FACTUAL_GROUNDING" in system
    assert "Use the exact uppercase enum values" in system
    assert "copy an exact contiguous substring verbatim" in system
    assert set(output_contract["scores"]) == {
        "factual_grounding", "pov_compliance", "reveal_safety", "style_naturalness",
        "repetition", "pacing", "voice_consistency", "overall",
    }
    assert set(output_contract["findings"][0]) == {
        "category", "severity", "message", "start_offset", "end_offset", "excerpt", "source_refs",
    }
    assert set(output_contract["findings"][0]["source_refs"][0]) == {"source_type", "source_id"}


@pytest.mark.parametrize(
    "builder,findings",
    [(CriticPromptBuilder, None), (QualityRepairPromptBuilder, [])],
)
def test_quality_prompts_do_not_repeat_full_scene_data_in_source_manifest(builder, findings):
    scene = {
        "ordinal": 1,
        "scene_id": "scene-1",
        "location": "control room",
        "participants": ["engineer-1"],
        "narrative_details": "The full structured scene remains available in formal history.",
    }
    context = {
        "prose": "A synthetic chapter draft.",
        "writer_safe_context": {
            "formal_history": {"scenes": [scene]},
            "source_manifest": {"scenes": [scene], "chapter_id": "chapter-1"},
        },
    }

    if findings is None:
        messages = builder().build(context)
    else:
        messages = builder().build(context, findings)
    prompt_context = json.loads(messages[1]["content"])["quality_context"]

    if builder is CriticPromptBuilder:
        assert prompt_context["writer_safe_context"]["formal_history"]["scenes"] == [{
            "ordinal": 1,
            "scene_id": "scene-1",
            "location": "control room",
            "participants": ["engineer-1"],
            "turns": [],
        }]
        assert prompt_context["writer_safe_context"]["source_manifest"]["scenes"] == [{
            "ordinal": 1,
            "scene_id": "scene-1",
        }]
        assert "narrative_details" not in messages[1]["content"]
    else:
        assert prompt_context["writer_safe_context"]["formal_history"]["scenes"] == [scene]
        assert prompt_context["writer_safe_context"]["source_manifest"]["scenes"] == [{
            "ordinal": 1,
            "scene_id": "scene-1",
            "location": "control room",
            "participants": ["engineer-1"],
        }]
        assert messages[1]["content"].count("narrative_details") == 1
    assert context["writer_safe_context"]["source_manifest"]["scenes"] == [scene]


@pytest.mark.parametrize(
    "builder,findings",
    [(CriticPromptBuilder, None), (QualityRepairPromptBuilder, [])],
)
def test_quality_prompt_projection_removes_large_duplicate_scene_payload(builder, findings):
    scene_details = "经过核实的现场记录内容。" * 160
    scenes = [
        {
            "ordinal": ordinal,
            "scene_id": f"scene-{ordinal}",
            "location": "潮镜调度中心",
            "participants": ["engineer-1"],
            "narrative_details": scene_details,
        }
        for ordinal in range(1, 9)
    ]
    context = {
        "prose": "合成章节文本。",
        "writer_safe_context": {
            "formal_history": {"scenes": scenes},
            "source_manifest": {"scenes": scenes},
        },
    }

    if findings is None:
        messages = builder().build(context)
    else:
        messages = builder().build(context, findings)
    prompt = messages[1]["content"]
    prompt_context = json.loads(prompt)["quality_context"]["writer_safe_context"]
    duplicated_payload_chars = len(json.dumps(scenes, ensure_ascii=False, separators=(",", ":")))
    projected_manifest_chars = len(json.dumps(
        prompt_context["source_manifest"]["scenes"],
        ensure_ascii=False,
        separators=(",", ":"),
    ))
    removed_chars = duplicated_payload_chars - projected_manifest_chars

    if builder is CriticPromptBuilder:
        assert "narrative_details" not in prompt
        assert len(prompt_context["formal_history"]["scenes"]) == len(scenes)
    else:
        assert prompt.count("narrative_details") == len(scenes)
    assert removed_chars > 15000


def test_critic_prompt_compacts_history_and_retains_grounding_evidence():
    scene = {
        "ordinal": 1,
        "scene_id": "scene-1",
        "location": "潮镜调度中心",
        "world_time": "2026-11-29T10:00:00Z",
        "participants": ["engineer-1"],
        "checkpoint_id": "checkpoint-private-1",
        "binding_id": "binding-private-1",
        "state_changes": [],
        "state_delta_items": [],
        "turns": [{
            "id": "turn-1",
            "actor_character_id": "engineer-1",
            "observable_action": "她比对两份警报记录。",
            "spoken_content": "时间戳早了二十年。",
            "visibility": "PUBLIC",
            "scene_beat_refs": ["beat-1"],
            "resolution_id": "resolution-1",
            "decision": {
                "id": "decision-1",
                "decision_type": "INVESTIGATE",
                "chosen_action": "打开旧档案核对时间戳。",
                "knowledge_used": [{"knowledge_id": "fact-1", "accepted_statuses": ["CONFIRMED"]}],
                "memory_refs": [{"memory_id": "memory-1"}],
            },
        }],
        "resolutions": [{
            "id": "resolution-1",
            "turn_id": "turn-1",
            "actor_character_id": "engineer-1",
            "recipient_character_ids": ["engineer-1"],
            "public_observation": "公开屏幕上的时间异常。",
            "actor_observation": "她注意到纸张受潮。",
            "objective_facts": [],
            "renderable": True,
        }],
    }
    context_refs = [
        {"source_type": "SCENE", "source_id": "scene-1"},
        {"source_type": "TURN", "source_id": "turn-1"},
        {"source_type": "WORLD_RESOLUTION", "source_id": "resolution-1"},
    ]
    context = {
        "prose": "她比对两份警报记录。",
        "renderable_source_refs": context_refs,
        "writer_safe_context": {
            "chapter": {"number": 4, "title": "潮声"},
            "formal_history": {"scenes": [scene]},
            "pov_subjective_context": [{
                "scene_id": "scene-1",
                "character_id": "engineer-1",
                "chosen_action": "打开旧档案核对时间戳。",
                "motivation": "她需要确认误差来源。",
                "knowledge": [{"knowledge_id": "fact-1", "status": "CONFIRMED"}],
                "memories": [{"id": "memory-1", "content": "她记得旧档案受潮。", "renderable": True}],
            }],
            "planning_task": {"objective": "确认警报时间来源。"},
            "rendering_contract": {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": "engineer-1"},
            "source_manifest": {
                "chapter_id": "chapter-4",
                "scenes": [scene],
                "planning_task": {"objective": "确认警报时间来源。"},
            },
            "renderable_source_refs": context_refs,
            "writer_context_fingerprint": "writer-fingerprint",
            "fingerprints": {"chapter_source": "source-fingerprint"},
        },
    }

    messages = CriticPromptBuilder().build(context)
    body = json.loads(messages[1]["content"])
    writer_context = body["quality_context"]["writer_safe_context"]
    compact_scene = writer_context["formal_history"]["scenes"][0]
    compact_turn = compact_scene["turns"][0]
    compact_resolution = compact_scene["resolutions"][0]

    assert compact_scene["scene_id"] == "scene-1"
    assert compact_turn["observable_action"] == "她比对两份警报记录。"
    assert compact_turn["decision"]["chosen_action"] == "打开旧档案核对时间戳。"
    assert "knowledge_used" not in compact_turn["decision"]
    assert compact_resolution["public_observation"] == "公开屏幕上的时间异常。"
    assert writer_context["pov_subjective_context"][0]["motivation"] == "她需要确认误差来源。"
    assert writer_context["pov_subjective_context"][0]["memories"] == [{
        "id": "memory-1", "content": "她记得旧档案受潮。", "renderable": True,
    }]
    assert "chosen_action" not in writer_context["pov_subjective_context"][0]
    assert "checkpoint_id" not in compact_scene
    assert "binding_id" not in compact_scene
    assert "renderable_source_refs" not in writer_context
    assert "writer_context_fingerprint" not in writer_context
    assert writer_context["source_manifest"]["scenes"] == [{"ordinal": 1, "scene_id": "scene-1"}]
    assert body["quality_context"]["renderable_source_refs"] == context_refs


@pytest.mark.parametrize("builder", [CriticPromptBuilder, QualityRepairPromptBuilder])
def test_quality_prompt_keeps_chinese_context_unescaped(builder):
    prose = "她核对原始记录，逐项比较互相冲突的时间戳。" * 120
    context = {
        "prose": prose,
        "writer_safe_context": {"planning_task": {"objective": "复核潮镜档案。"}},
    }
    messages = builder().build(context, []) if builder is QualityRepairPromptBuilder else builder().build(context)
    prompt = messages[1]["content"]
    escaped_prompt = json.dumps(
        json.loads(prompt),
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    )

    assert prose in prompt
    assert "\\u5979" not in prompt
    assert len(prompt) * 2 < len(escaped_prompt)


@pytest.mark.parametrize("refs", [[], [{"source_type": "SCENE", "source_id": "scene-1"}, {"source_type": "TURN", "source_id": "turn-1"}]])
def test_repair_prompt_deduplicates_equal_refs_without_losing_authority(refs):
    task = {
        "objective": "核对合成记录。",
        "must_events": [{"event_ref": "event-1", "label": "确认记录来源"}],
        "forbidden_events": [{"event_ref": "event-2", "label": "虚构未发生的事件"}],
    }
    history = {"scenes": [{"scene_id": "scene-1", "turns": [{"id": "turn-1", "spoken_content": "合成对白", "observable_action": "对照记录"}]}]}
    rendering = {"min_words": 2700, "target_words": 3000, "max_words": 3600}
    context = {
        "prose": "合成章节文本。",
        "renderable_source_refs": refs,
        "writer_safe_context": {
            "renderable_source_refs": deepcopy(refs),
            "planning_task": task,
            "formal_history": history,
            "rendering_contract": {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": "pov-1"},
            "source_manifest": {"scenes": [], "rendering_config": rendering},
        },
    }
    findings = [{"source": "CRITIC", "message": "合成中文发现", "source_refs": refs}]
    before = deepcopy(context)
    findings_before = deepcopy(findings)

    messages = QualityRepairPromptBuilder().build(context, findings)
    raw = messages[1]["content"]
    body = json.loads(raw)
    safe = body["quality_context"]
    writer = safe["writer_safe_context"]

    assert "renderable_source_refs" not in writer
    assert safe["renderable_source_refs"] == refs
    expected_context = deepcopy(before)
    expected_context["writer_safe_context"].pop("renderable_source_refs")
    assert safe == expected_context
    assert safe["prose"] == context["prose"]
    assert writer["planning_task"] == task
    assert writer["formal_history"] == history
    assert writer["rendering_contract"] == context["writer_safe_context"]["rendering_contract"]
    assert writer["source_manifest"]["rendering_config"] == rendering
    assert body["findings"] == findings
    assert body["OUTPUT_CONTRACT"]["pov_character_id"]["required_exact_value"] == "pov-1"
    assert body["OUTPUT_CONTRACT"]["prose"]["minimum_chinese_character_count"] == 2700
    assert body["OUTPUT_CONTRACT"]["prose"]["target_chinese_character_count"] == 3000
    assert body["OUTPUT_CONTRACT"]["prose"]["maximum_chinese_character_count"] == 3600
    assert "quality_context.renderable_source_refs" in messages[0]["content"]
    assert "合成中文发现" in raw and "合成对白" in raw and "\\u" not in raw
    assert json.loads(json.dumps(body, ensure_ascii=True)) == body
    assert context == before
    assert findings == findings_before


@pytest.mark.parametrize("top_refs", ["missing", None, [], [{"source_type": "SCENE", "source_id": "other"}], [{"source_type": "TURN", "source_id": "turn-1"}, {"source_type": "SCENE", "source_id": "scene-1"}]])
def test_repair_prompt_preserves_nested_refs_when_top_level_is_not_identical(top_refs):
    nested = [{"source_type": "SCENE", "source_id": "scene-1"}, {"source_type": "TURN", "source_id": "turn-1"}]
    context = {"prose": "合成文本。", "writer_safe_context": {"renderable_source_refs": nested}}
    if top_refs != "missing":
        context["renderable_source_refs"] = top_refs
    before = deepcopy(context)

    body = json.loads(QualityRepairPromptBuilder().build(context, [])[1]["content"])

    assert body["quality_context"]["writer_safe_context"]["renderable_source_refs"] == nested
    assert ("renderable_source_refs" in body["quality_context"]) == (top_refs != "missing")
    if top_refs != "missing":
        assert body["quality_context"]["renderable_source_refs"] == top_refs
    assert context == before


def test_repair_prompt_serialization_preserves_existing_finding_fingerprint():
    finding = {
        "source": "CRITIC", "category": "CLARITY", "severity": "MINOR", "rule_code": "SYNTHETIC",
        "message": "合成中文发现", "source_refs": [{"source_type": "SCENE", "source_id": "合成场景"}],
    }
    before = finding_fingerprint(finding)
    QualityRepairPromptBuilder().build({"prose": "合成文本。"}, [finding])
    assert finding_fingerprint(finding) == before == "quality-finding-v1:48acbc3c8dbe4ec3c9d82eb4cda54f5410de49c2473b3abba3b9d55ad9966b23"


def test_critic_prompt_keeps_event_contracts_once_and_preserves_repair_task():
    task = {
        "objective": "核对三份风暴警报的时间来源。",
        "scene_beats": ["比较旧档案上的时间戳。"],
        "must_events": [{"event_ref": "alert-time", "label": "确认旧警报早于系统建成", "aliases": ["旧警报时间早于系统建成"]}],
        "forbidden_events": [{"event_ref": "future-secret", "label": "提前说出幸存者名单", "aliases": ["公布幸存者名单"]}],
        "event_contracts": {
            "must_events": [{"event_ref": "alert-time", "label": "确认旧警报早于系统建成", "aliases": ["旧警报时间早于系统建成"]}],
            "forbidden_events": [{"event_ref": "future-secret", "label": "提前说出幸存者名单", "aliases": ["公布幸存者名单"]}],
            "scene_beats": [{"event_ref": "compare-timestamps", "label": "比较旧档案上的时间戳", "aliases": []}],
        },
    }
    context = {
        "prose": "林澄将档案上的时间戳与系统建成年份并排写下。",
        "writer_safe_context": {"planning_task": task, "source_manifest": {"scenes": [], "planning_task": task}},
    }

    critic_prompt = CriticPromptBuilder().build(context)[1]["content"]
    critic_body = json.loads(critic_prompt)
    projected_task = critic_body["quality_context"]["writer_safe_context"]["planning_task"]
    assert projected_task["objective"] == task["objective"]
    assert projected_task["scene_beats"] == task["scene_beats"]
    assert "must_events" not in projected_task
    assert "forbidden_events" not in projected_task
    assert projected_task["event_contracts"] == {"scene_beats": task["event_contracts"]["scene_beats"]}
    assert "planning_task" not in critic_body["quality_context"]["writer_safe_context"]["source_manifest"]
    assert critic_body["mandatory_event_contract"] == required_event_specs(task)
    assert critic_body["forbidden_event_contract"] == forbidden_event_specs(task)
    unprojected_body = json.loads(critic_prompt)
    unprojected_body["quality_context"]["writer_safe_context"]["planning_task"] = task
    unprojected_prompt = json.dumps(unprojected_body, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    assert len(unprojected_prompt) - len(critic_prompt) > 100

    repair_prompt = QualityRepairPromptBuilder().build(context, [])[1]["content"]
    repair_context = json.loads(repair_prompt)["quality_context"]["writer_safe_context"]
    repair_task = repair_context["planning_task"]
    assert repair_task == task
    assert "planning_task" not in repair_context["source_manifest"]
    assert context["writer_safe_context"]["source_manifest"]["planning_task"] == task


@pytest.mark.parametrize(
    "builder,findings",
    [(CriticPromptBuilder, None), (QualityRepairPromptBuilder, [])],
)
def test_quality_prompt_preserves_distinct_source_manifest_task(builder, findings):
    current_task = {"objective": "继续核对档案", "must_events": ["确认警报时间"]}
    source_task = {"objective": "记录原始草稿任务", "must_events": ["确认原始警报时间"]}
    context = {
        "prose": "一段合成的章节文本。",
        "writer_safe_context": {
            "planning_task": current_task,
            "source_manifest": {"scenes": [], "planning_task": source_task},
        },
    }

    if findings is None:
        messages = builder().build(context)
    else:
        messages = builder().build(context, findings)

    prompt_context = json.loads(messages[1]["content"])["quality_context"]["writer_safe_context"]
    assert prompt_context["planning_task"]["objective"] == current_task["objective"]
    if findings is None:
        assert "must_events" not in prompt_context["planning_task"]
    else:
        assert prompt_context["planning_task"] == current_task
    assert prompt_context["source_manifest"]["planning_task"] == source_task


@pytest.mark.parametrize(
    "builder,findings",
    [(CriticPromptBuilder, None), (QualityRepairPromptBuilder, [])],
)
def test_quality_prompt_deduplicates_task_in_legacy_manifest_without_scenes(builder, findings):
    task = {"objective": "检查归档记录"}
    context = {
        "prose": "一段合成的章节文本。",
        "writer_safe_context": {
            "planning_task": task,
            "source_manifest": {"chapter_id": "chapter-1", "planning_task": task},
        },
    }

    if findings is None:
        messages = builder().build(context)
    else:
        messages = builder().build(context, findings)

    prompt_context = json.loads(messages[1]["content"])["quality_context"]["writer_safe_context"]
    assert prompt_context["planning_task"]["objective"] == task["objective"]
    assert "planning_task" not in prompt_context["source_manifest"]
    assert context["writer_safe_context"]["source_manifest"]["planning_task"] == task


def test_critic_prompt_includes_literal_event_locator_hints_without_treating_them_as_proof():
    task = {"must_events": [{"event_ref": "three-alerts", "label": "三条警报", "aliases": ["三条警报同时出现"]}]}
    prose = "值班台上，三条警报同时出现。三条记录互相矛盾。"
    messages = CriticPromptBuilder().build({
        "writer_safe_context": {"planning_task": task},
        "prose": prose,
    })
    body = json.loads(messages[1]["content"])

    assert "LITERAL_EVENT_LOCATOR_HINTS contain exact text copied from PROSE_CANDIDATE" in messages[0]["content"]
    assert body["LITERAL_EVENT_LOCATOR_HINTS"][0]["requirement_ref"] == "must_events:three-alerts"
    hint = body["LITERAL_EVENT_LOCATOR_HINTS"][0]
    assert prose[hint["start_offset"]:hint["end_offset"]] == hint["excerpt"]
    assert hint["excerpt"] == "三条警报同时出现"
    assert prose[hint["sentence_locator_start_offset"]:hint["sentence_locator_end_offset"]] == hint["sentence_locator_excerpt"]
    assert hint["sentence_locator_excerpt"] == "值班台上，三条警报同时出现。"
    assert "not proof" in messages[0]["content"]


def test_critic_required_event_review_requires_exact_prose_evidence():
    task = {"must_events": [{"event_ref": "key", "label": "拿到钥匙", "aliases": ["钥匙到手"]}]}
    review = {"requirement_ref": "must_events:key", "confirmed": True, "start_offset": 3, "end_offset": 7, "excerpt": "拿到钥匙", "reason": "正文明确写出"}
    payload = critic_response()
    raw = json.loads(payload)
    raw["mandatory_event_reviews"] = [review]
    value = CriticOutputValidator().parse(json.dumps(raw, ensure_ascii=False), "她终于拿到钥匙。", [], task)
    assert value["mandatory_event_reviews"][0]["event_ref"] == "key"

    raw["mandatory_event_reviews"][0].update({
        "confirmed": True,
        "start_offset": 3,
        "end_offset": 8,
        "excerpt": "没有这句话",
    })
    validator = CriticOutputValidator()
    value = validator.parse(json.dumps(raw, ensure_ascii=False), "她终于拿到钥匙。", [], task)
    review = value["mandatory_event_reviews"][0]
    assert review["confirmed"] is False
    assert review["start_offset"] is None
    assert review["end_offset"] is None
    assert review["excerpt"] is None
    assert validator.event_review_warnings == [
        "CRITIC_MANDATORY_EVENT_CONFIRMATION_DROPPED_INVALID_EVIDENCE:0",
    ]


def test_critic_confirmation_without_span_is_unconfirmed_not_retried_as_invalid():
    task = {"must_events": [{"event_ref": "key", "label": "拿到钥匙"}]}
    raw = json.loads(critic_response())
    raw["mandatory_event_reviews"] = [{
        "requirement_ref": "must_events:key",
        "confirmed": True,
        "requirement_type": "must_events",
        "event_ref": "key",
        "label": "拿到钥匙",
        "start_offset": None,
        "end_offset": None,
        "excerpt": None,
        "reason": "事件已经发生。",
    }]
    validator = CriticOutputValidator()

    parsed = validator.parse(
        json.dumps(raw, ensure_ascii=False),
        "她回到走廊，桌上仍空着。",
        [],
        task,
    )
    review = parsed["mandatory_event_reviews"][0]
    evidence = build_required_event_evidence(
        "她回到走廊，桌上仍空着。",
        task,
        parsed["mandatory_event_reviews"],
        "content-fingerprint",
    )

    assert review["confirmed"] is False
    assert review["start_offset"] is None
    assert review["end_offset"] is None
    assert review["excerpt"] is None
    assert review["reason"] == "未提供可核验的逐字引文，无法确认。"
    assert validator.event_review_warnings == [
        "CRITIC_MANDATORY_EVENT_CONFIRMATION_DROPPED_NO_EVIDENCE:0",
    ]
    assert evidence["verified"] is False
    assert evidence["issues"][0]["code"] == "PLAN_REQUIRED_EVENT_NOT_CONFIRMED"


@pytest.mark.parametrize("review_kind", ["mandatory", "forbidden"])
def test_event_review_near_match_quote_is_not_silently_corrected(review_kind):
    prose = "记录员逐项核对现场表格，纸页边角留下清楚的蓝色标记。"
    excerpt = "记录员逐项核对现场表格，纸页边角留下清楚的蓝色标记。"
    wrong_excerpt = excerpt[:-2] + "红色标记。"
    start = prose.index(excerpt)
    raw = json.loads(critic_response())
    if review_kind == "mandatory":
        task = {"must_events": [{"event_ref": "check", "label": "核对现场表格"}]}
        raw["mandatory_event_reviews"] = [{
            "requirement_ref": "must_events:check",
            "confirmed": True,
            "requirement_type": "must_events",
            "event_ref": "check",
            "label": "核对现场表格",
            "start_offset": start,
            "end_offset": start + len(wrong_excerpt),
            "excerpt": wrong_excerpt,
            "reason": "引文看似对应。",
        }]
    else:
        task = {"forbidden_events": [{"event_ref": "mark", "label": "留下红色标记"}]}
        raw["forbidden_event_reviews"] = [{
            "requirement_ref": "forbidden_events:mark",
            "event_ref": "mark",
            "label": "留下红色标记",
            "present": True,
            "start_offset": start,
            "end_offset": start + len(wrong_excerpt),
            "excerpt": wrong_excerpt,
            "reason": "引文看似对应。",
        }]

    validator = CriticOutputValidator()
    parsed = validator.parse(json.dumps(raw, ensure_ascii=False), prose, [], task)

    if review_kind == "mandatory":
        review = parsed["mandatory_event_reviews"][0]
        evidence = build_required_event_evidence(prose, task, [review], "content-fingerprint")
        assert review["confirmed"] is False
        assert evidence["verified"] is False
        assert evidence["issues"][0]["code"] == "PLAN_REQUIRED_EVENT_NOT_CONFIRMED"
        assert validator.event_review_warnings == [
            "CRITIC_MANDATORY_EVENT_CONFIRMATION_DROPPED_INVALID_EVIDENCE:0",
        ]
    else:
        review = parsed["forbidden_event_reviews"][0]
        evidence = build_forbidden_event_evidence(prose, task, [review], "content-fingerprint")
        assert review["present"] is True
        assert evidence["verified"] is False
        assert evidence["issues"][0]["code"] == "CRITIC_FORBIDDEN_EVENT_EVIDENCE_INVALID"
        assert validator.event_review_warnings == [
            "CRITIC_FORBIDDEN_EVENT_PRESENCE_UNVERIFIED_INVALID_EVIDENCE:0",
        ]
    assert review["excerpt"] is None
    assert review["start_offset"] is None
    assert review["end_offset"] is None


def test_critic_confirmation_without_span_cannot_pass_required_event_gate(quality_project, session):
    from app.models import PlanChapterStatus, StoryPlan, StoryPlanChapter
    from app.writer import WriterChapterSourceBuilder, WriterContextBuilder

    project, _actor, _scene, chapter, draft = quality_project
    plan = StoryPlan(
        project_id=project.id,
        version=1,
        status=StoryPlanStatus.APPROVED,
        framing={},
        source_fingerprint="required-event-no-span-test-plan",
    )
    task = StoryPlanChapter(
        project_id=project.id,
        plan_id=plan.id,
        number=chapter.number,
        volume_number=1,
        arc_number=1,
        title="Door",
        summary="Check the required event review.",
        objective="Verify whether the key was received.",
        conflict="The chapter text lacks that event.",
        must_events=[{"event_ref": "key", "label": "拿到钥匙"}],
        scene_beats=["Review the door"],
        end_state={"review": "pending"},
        status=PlanChapterStatus.LOCKED,
        locked=True,
    )
    session.add(plan)
    session.flush()
    task.plan_id = plan.id
    session.add(task)
    session.flush()

    source = WriterChapterSourceBuilder().build(session, chapter.id)
    writer_context = WriterContextBuilder().build(
        session,
        source,
        QualityContextBuilder.writer_request(draft),
    )
    draft.writer_context_fingerprint = writer_context["writer_context_fingerprint"]
    draft.source_manifest = {
        **(draft.source_manifest or {}),
        "planning_task": writer_context["planning_task"],
    }
    chapter.writer_context_fingerprint = draft.writer_context_fingerprint
    session.flush()

    requirement = required_event_specs(writer_context["planning_task"])[0]
    critic = json.loads(critic_response())
    critic["mandatory_event_reviews"] = [{
        "requirement_ref": requirement["requirement_ref"],
        "confirmed": True,
        "requirement_type": requirement["requirement_type"],
        "event_ref": requirement["event_ref"],
        "label": requirement["label"],
        "start_offset": None,
        "end_offset": None,
        "excerpt": None,
        "reason": "事件已经发生。",
    }]
    provider = FakeModelProvider(json.dumps(critic, ensure_ascii=False))

    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "required-event-confirmation-without-span"},
        provider=provider,
        model="critic-test",
    )

    assert provider.calls == 1
    assert assessment.status.value == "REPAIR_REQUIRED"
    assert assessment.critic_report["mandatory_event_reviews"][0]["confirmed"] is False
    assert assessment.critic_report["mandatory_event_evidence"]["verified"] is False
    assert assessment.critic_report["mandatory_event_evidence"]["issues"][0]["code"] == "PLAN_REQUIRED_EVENT_NOT_CONFIRMED"
    assert chapter.status != "QUALITY_APPROVED"
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "CRITIC"))
    assert trace.validation_report["event_review_warnings"] == [
        "CRITIC_MANDATORY_EVENT_CONFIRMATION_DROPPED_NO_EVIDENCE:0",
    ]


def test_unconfirmed_required_event_wrong_quote_is_discarded_without_confirmation():
    task = {"must_events": [{"event_ref": "key", "label": "拿到钥匙"}]}
    exact_excerpt = "她把钥匙放回桌上，随后关上抽屉，并将记录页折起收好。"
    prose = "风吹过走廊。" + exact_excerpt
    reported_excerpt = exact_excerpt[:7] + "锁" + exact_excerpt[8:]
    start = prose.index(exact_excerpt)
    raw = json.loads(critic_response())
    raw["mandatory_event_reviews"] = [{
        "requirement_ref": "must_events:key",
        "confirmed": False,
        "start_offset": start,
        "end_offset": start + len(reported_excerpt),
        "excerpt": reported_excerpt,
        "reason": "当前措辞不满足要求。",
    }]

    validator = CriticOutputValidator()
    parsed = validator.parse(
        json.dumps(raw, ensure_ascii=False), prose, [], task
    )

    review = parsed["mandatory_event_reviews"][0]
    assert review["confirmed"] is False
    assert review["start_offset"] is None
    assert review["end_offset"] is None
    assert review["excerpt"] is None
    assert validator.event_review_warnings == [
        "CRITIC_MANDATORY_EVENT_CONFIRMATION_DROPPED_INVALID_EVIDENCE:0",
    ]


def test_critic_normalizes_wrong_offset_for_unique_exact_event_quote():
    prose = "她翻开了潮镜记录。" * 90 + "三条警报同时亮起，建议彼此冲突。"
    task = {"must_events": [{"event_ref": "three-alerts", "label": "三条警报彼此冲突"}]}
    excerpt = "三条警报同时亮起，建议彼此冲突。"
    exact_start = prose.index(excerpt)
    raw = json.loads(critic_response())
    raw["mandatory_event_reviews"] = [{
        "requirement_ref": "must_events:three-alerts",
        "requirement_type": "must_events",
        "event_ref": "three-alerts",
        "label": "三条警报彼此冲突",
        "confirmed": True,
        "start_offset": exact_start + 5,
        "end_offset": exact_start + 5 + len(excerpt),
        "excerpt": excerpt,
        "reason": "正文用一条连续语句描述了建议之间的冲突。",
    }]

    parsed = CriticOutputValidator().parse(json.dumps(raw, ensure_ascii=False), prose, [], task)
    review = parsed["mandatory_event_reviews"][0]

    assert review["start_offset"] == exact_start
    assert review["end_offset"] == exact_start + len(excerpt)
    assert prose[review["start_offset"]:review["end_offset"]] == review["excerpt"]


def test_critic_forbidden_event_review_requires_exact_prose_evidence():
    task = {"forbidden_events": [{"event_ref": "archive-burned", "label": "烧毁档案"}]}
    prose = "她烧毁档案。"
    start = prose.index("烧毁档案")
    raw = json.loads(critic_response())
    raw["forbidden_event_reviews"] = [{
        "requirement_ref": "forbidden_events:archive-burned",
        "event_ref": "archive-burned", "label": "烧毁档案", "present": True,
        "start_offset": start, "end_offset": start + 4,
        "excerpt": prose[start:start + 4], "reason": "正文明确写出。",
    }]
    value = CriticOutputValidator().parse(json.dumps(raw, ensure_ascii=False), prose, [], task)
    assert value["forbidden_event_reviews"][0]["requirement_type"] == "forbidden_events"

    raw["forbidden_event_reviews"][0]["excerpt"] = "未烧毁档案"
    validator = CriticOutputValidator()
    parsed = validator.parse(json.dumps(raw, ensure_ascii=False), prose, [], task)
    review = parsed["forbidden_event_reviews"][0]
    evidence = build_forbidden_event_evidence(
        prose, task, parsed["forbidden_event_reviews"], "content-fingerprint"
    )
    assert review["present"] is True
    assert review["start_offset"] is None
    assert review["end_offset"] is None
    assert review["excerpt"] is None
    assert evidence["verified"] is False
    assert evidence["issues"][0]["code"] == "CRITIC_FORBIDDEN_EVENT_EVIDENCE_INVALID"
    assert validator.event_review_warnings == [
        "CRITIC_FORBIDDEN_EVENT_PRESENCE_UNVERIFIED_INVALID_EVIDENCE:0",
    ]

    raw["forbidden_event_reviews"] = []
    with pytest.raises(QualityDomainError, match="CRITIC_FORBIDDEN_EVENT_REVIEW_INCOMPLETE"):
        CriticOutputValidator().parse(json.dumps(raw, ensure_ascii=False), prose, [], task)


def _install_forbidden_event_task(session, project, chapter):
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": chapter.number, "target_words_per_chapter": 3000, "pov": "OBJECTIVE"},
        "chapters": [{
            "number": chapter.number, "volume_number": 1, "arc_number": 1,
            "title": "档案", "summary": "处理档案", "objective": "保管档案",
            "conflict": "档案面临损毁", "pov_mode": "OBJECTIVE",
            "forbidden_events": [{"event_ref": "archive-burned", "label": "烧毁档案"}],
        }],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()
    return chapter_task_context(session, project.id, chapter.number, required=True)


def test_unconfirmed_required_event_persists_as_repair_required(quality_project, session):
    project, _, _, chapter, _ = quality_project
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": chapter.number, "target_words_per_chapter": 3000, "pov": "OBJECTIVE"},
        "chapters": [{
            "number": chapter.number, "volume_number": 1, "arc_number": 1,
            "title": "档案", "summary": "处理档案", "objective": "保管档案",
            "conflict": "档案面临损毁", "pov_mode": "OBJECTIVE",
            "must_events": [{"event_ref": "folder-open", "label": "打开资料夹"}],
        }],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()
    writer = WriterProjectionService().render(
        session,
        chapter.id,
        {"pov_mode": "OBJECTIVE", "client_request_id": "required-event-unconfirmed-writer"},
        provider=FakeModelProvider(writer_response(chapter, "她停在柜前，没有打开资料夹。")),
        model="writer-test",
    )
    assert writer.status == WriterDraftStatus.VALIDATED
    WriterProjectionService().adopt(session, writer.id)
    critic = json.loads(critic_response(decision="REPAIR_REQUIRED"))
    critic["mandatory_event_reviews"] = [{
        "requirement_ref": "must_events:folder-open",
        "confirmed": False,
        "reason": "正文没有支持该事件。",
    }]

    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {},
        provider=FakeModelProvider(json.dumps(critic, ensure_ascii=False)),
        model="critic-test",
    )

    assert assessment.status.value == "REPAIR_REQUIRED"
    assert not assessment.critic_report["mandatory_event_evidence"]["verified"]
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]
    with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
        QualityGateService().approve(session, assessment.id)


@pytest.mark.parametrize(
    ("prose", "present", "expected_status"),
    [
        ("她把档案锁进柜中。", False, "PASS"),
        ("她烧毁档案。", True, "REPAIR_REQUIRED"),
    ],
)
def test_forbidden_event_evidence_controls_quality_gate_and_is_auditable(quality_project, session, prose, present, expected_status):
    project, _, _, chapter, _ = quality_project
    task = _install_forbidden_event_task(session, project, chapter)
    project.autonomy_settings = {"quality_gate": {"require_critic": False}}
    writer = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"},
        provider=FakeModelProvider(writer_response(chapter, prose)), model="writer-test",
    )
    WriterProjectionService().adopt(session, writer.id)
    spec = forbidden_event_specs(task)[0]
    start = prose.index("烧毁档案") if present else None
    critic = json.loads(critic_response())
    critic["forbidden_event_reviews"] = [{
        "requirement_ref": spec["requirement_ref"], "event_ref": spec["event_ref"],
        "label": spec["label"], "present": present,
        "start_offset": start, "end_offset": start + 4 if present else None,
        "excerpt": prose[start:start + 4] if present else None,
        "reason": "正文证据已逐项核对。",
    }]
    assessment = QualityGateService().assess(
        session, chapter.id, {}, provider=FakeModelProvider(json.dumps(critic, ensure_ascii=False)), model="critic-test",
    )
    assert assessment.status.value == expected_status
    assert assessment.critic_report["forbidden_event_review_protocol"]
    assert assessment.critic_report["forbidden_event_evidence"]["verified"]
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]
    if present:
        assert any(item.rule_code == "PLAN_FORBIDDEN_EVENT_PRESENT" for item in session.scalars(
            select(ChapterQualityFinding).where(ChapterQualityFinding.assessment_id == assessment.id)
        ).all())
        with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
            QualityGateService().approve(session, assessment.id)
    else:
        QualityGateService().approve(session, assessment.id)


def test_forbidden_event_presence_without_exact_evidence_fails_closed(quality_project, session):
    project, _actor, _scene, chapter, _ = quality_project
    task = _install_forbidden_event_task(session, project, chapter)
    prose = "她烧毁档案。"
    writer = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"},
        provider=FakeModelProvider(writer_response(chapter, prose)), model="writer-test",
    )
    WriterProjectionService().adopt(session, writer.id)
    spec = forbidden_event_specs(task)[0]
    critic = json.loads(critic_response())
    critic["forbidden_event_reviews"] = [{
        "requirement_ref": spec["requirement_ref"],
        "event_ref": spec["event_ref"],
        "label": spec["label"],
        "present": True,
        "start_offset": None,
        "end_offset": None,
        "excerpt": None,
        "reason": "该禁用事件已发生。",
    }]

    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {},
        provider=FakeModelProvider(json.dumps(critic, ensure_ascii=False)),
        model="critic-test",
    )

    assert assessment.status.value == "REPAIR_REQUIRED"
    assert not assessment.critic_report["forbidden_event_evidence"]["verified"]
    assert assessment.critic_report["forbidden_event_evidence"]["issues"][0]["code"] == "CRITIC_FORBIDDEN_EVENT_EVIDENCE_INVALID"
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]
    with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
        QualityGateService().approve(session, assessment.id)


def test_forbidden_event_evidence_is_bound_to_exact_prose_and_review():
    task = {"forbidden_events": [{"event_ref": "archive-burned", "label": "烧毁档案"}]}
    prose = "她把档案锁进柜中。"
    review = {
        "requirement_ref": "forbidden_events:archive-burned",
        "event_ref": "archive-burned", "label": "烧毁档案", "present": False,
        "start_offset": None, "end_offset": None, "excerpt": None, "reason": "未发生。",
    }
    report = build_forbidden_event_evidence(prose, task, [review], "writer-content:test")
    assert report["verified"] and report["confirmed_present_count"] == 0
    assert not build_forbidden_event_evidence(prose, task, [], "writer-content:test")["verified"]
    assert build_forbidden_event_evidence(prose + "后来档案被烧毁。", task, [review], "writer-content:changed")["content_fingerprint"] != report["content_fingerprint"]


def test_quality_audit_rejects_removed_forbidden_event_protocol(quality_project, session):
    project, _, _, chapter, _ = quality_project
    _install_forbidden_event_task(session, project, chapter)
    writer = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"},
        provider=FakeModelProvider(writer_response(chapter, "她把档案锁进柜中。")), model="writer-test",
    )
    WriterProjectionService().adopt(session, writer.id)
    critic = json.loads(critic_response())
    critic["forbidden_event_reviews"] = [{
        "requirement_ref": "forbidden_events:archive-burned", "event_ref": "archive-burned",
        "label": "烧毁档案", "present": False, "reason": "未发生。",
    }]
    assessment = QualityGateService().assess(
        session, chapter.id, {}, provider=FakeModelProvider(json.dumps(critic, ensure_ascii=False)), model="critic-test",
    )
    assessment.critic_report.pop("forbidden_event_review_protocol")
    assessment.critic_report.pop("forbidden_event_evidence")
    assessment.deterministic_report["continuity"].pop("forbidden_event_evidence")
    assessment.deterministic_report["continuity"]["metrics"].pop("forbidden_event_count")
    assessment.deterministic_report["continuity"]["metrics"].pop("reviewed_forbidden_event_count")

    with pytest.raises(QualityDomainError, match="QUALITY_FORBIDDEN_EVENT_REVIEW_REQUIRED"):
        QualityAssessmentAudit().audit(session, assessment.id)
    with pytest.raises(QualityDomainError, match="QUALITY_FORBIDDEN_EVENT_REVIEW_REQUIRED"):
        QualityGateService().approve(session, assessment.id)
    assert chapter.status == "DRAFT"


def test_required_event_evidence_blocks_adoption_without_critic_confirmation(quality_project, session):
    from app.quality import NovelContinuityQualityChecker
    draft = quality_project[4]
    context = {
        "chapter": quality_project[3], "prose": "她终于拿到钥匙。", "writer_draft": draft,
        "writer_safe_context": {"planning_task": {"must_events": ["拿到钥匙"], "forbidden_events": [], "scene_beats": []}, "source_manifest": {"scenes": []}},
    }
    report = NovelContinuityQualityChecker().evaluate(session, context, reviewer_enabled=True, mandatory_event_reviews=[])
    assert any(item["rule_code"] == "CRITIC_MANDATORY_EVENT_REVIEW_MISSING" for item in report["findings"])


def test_current_continuity_protocol_blocks_prose_below_writer_length_contract(quality_project, session):
    from app.quality import NovelContinuityQualityChecker

    project, _actor, _scene, chapter, draft = quality_project
    context = {
        "chapter": chapter,
        "writer_draft": draft,
        "prose": "短稿 one。",
        "writer_safe_context": {
            "planning_task": {"must_events": [], "forbidden_events": [], "scene_beats": []},
            "source_manifest": {
                "scenes": [],
                "rendering_config": {"min_words": 10, "max_words": 20},
            },
        },
    }

    report = NovelContinuityQualityChecker().evaluate(session, context)
    length_findings = [
        item for item in report["findings"]
        if item["rule_code"] == "WRITER_WORD_COUNT_OUT_OF_RANGE"
    ]

    assert report["protocol"] == "novel-continuity-v4"
    assert len(length_findings) == 1
    assert length_findings[0]["severity"] == "BLOCKING"
    assert length_findings[0]["metadata"]["prose_word_count"] == 3
    assert length_findings[0]["metadata"]["minimum_words"] == 10
    assert report["metrics"]["within_range"] is False


def test_current_continuity_protocol_enforces_length_without_a_planning_task(quality_project, session):
    from app.quality import NovelContinuityQualityChecker

    project, _actor, _scene, chapter, draft = quality_project
    context = {
        "chapter": chapter,
        "writer_draft": draft,
        "prose": "短稿 one。",
        "writer_safe_context": {
            "planning_task": None,
            "source_manifest": {
                "scenes": [],
                "rendering_config": {"min_words": 10, "max_words": 20},
            },
        },
    }

    report = NovelContinuityQualityChecker().evaluate(session, context)

    assert report["enabled"] is False
    assert report["metrics"]["within_range"] is False
    assert [item["rule_code"] for item in report["findings"]] == ["WRITER_WORD_COUNT_OUT_OF_RANGE"]


def test_historical_short_pass_becomes_stale_and_reassesses_under_current_length_contract(
    quality_project, session, monkeypatch,
):
    _project, _actor, _scene, chapter, _draft = quality_project
    _project.target_chapter_words = 15
    _project.min_chapter_words = 10
    _project.max_chapter_words = 20
    plan = persist_plan(session, _project, {
        "framing": {"target_chapters": chapter.number, "target_words_per_chapter": 15, "pov": "OBJECTIVE"},
        "chapters": [{
            "number": chapter.number,
            "volume_number": 1,
            "arc_number": 1,
            "title": "Door",
            "summary": "Review the door record.",
            "objective": "Review the record.",
            "conflict": "The record is incomplete.",
            "must_events": [],
            "forbidden_events": [],
            "scene_beats": [],
        }],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()

    valid_source = WriterProjectionService().render(
        session,
        chapter.id,
        {"pov_mode": "OBJECTIVE"},
        provider=FakeModelProvider(writer_response(
            chapter,
            "one two three four five six seven eight nine ten eleven twelve.",
        )),
        model="writer-test",
    )
    assert valid_source.word_count == 12
    WriterProjectionService().adopt(session, valid_source.id)
    from app.authoring import AuthorDraftService
    short_draft = AuthorDraftService().save(session, chapter.id, {
        "content": "Too short.",
        "base_draft_id": valid_source.id,
        "expected_current_draft_id": valid_source.id,
        "client_request_id": "short-author-edit-for-legacy-assessment",
    })
    assert short_draft.word_count == 2

    with monkeypatch.context() as legacy_policy:
        current_evaluate = NovelContinuityQualityChecker.evaluate

        def replay_legacy_protocol(self, db, context, **kwargs):
            kwargs["protocol"] = "novel-continuity-v2"
            return current_evaluate(self, db, context, **kwargs)

        legacy_policy.setattr(NovelContinuityQualityChecker, "evaluate", replay_legacy_protocol)
        legacy_pass = QualityGateService().assess(
            session,
            chapter.id,
            {"client_request_id": "legacy-v2-short-pass"},
            provider=FakeModelProvider(critic_response()),
            model="critic-test",
        )
    assert legacy_pass.status.value == "PASS"

    freshness = QualityAssessmentFreshnessChecker().check(session, legacy_pass, require_current=True)
    assert not freshness["fresh"]
    assert "QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE" in freshness["reasons"]

    current_assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "current-short-assessment"},
        provider=FakeModelProvider(critic_response()),
        model="critic-test",
    )

    assert legacy_pass.status.value == "STALE"
    assert not legacy_pass.active
    assert chapter.status == "DRAFT"
    assert current_assessment.status.value == "REPAIR_REQUIRED"
    assert any(
        finding.rule_code == "WRITER_WORD_COUNT_OUT_OF_RANGE"
        and finding.severity.value == "BLOCKING"
        for finding in session.scalars(
            select(ChapterQualityFinding).where(
                ChapterQualityFinding.assessment_id == current_assessment.id,
            )
        ).all()
    )
    with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
        QualityGateService().approve(session, legacy_pass.id)


def test_quality_current_reports_source_rebuild_failure_and_current_length_violation(
    quality_project, session,
):
    project, _actor, _scene, chapter, _draft = quality_project
    assessment = assess_pass(session, chapter)
    QualityGateService().approve(session, assessment.id)
    project.min_chapter_words = 10
    project.max_chapter_words = 20
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": chapter.number, "target_words_per_chapter": 15, "pov": "OBJECTIVE"},
        "chapters": [{
            "number": chapter.number,
            "volume_number": 1,
            "arc_number": 1,
            "title": "Door",
            "summary": "Review the door record.",
            "objective": "Review the record.",
            "conflict": "The record is incomplete.",
            "must_events": [],
            "forbidden_events": [],
            "scene_beats": [],
        }],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()

    result = api.quality_current(project.id, chapter.id, session)

    assert result["stored_status"] == "PASS"
    assert result["effective_status"] == "STALE"
    assert result["stale"] is True
    assert "WRITER_SOURCE_CHANGED" in result["freshness_reasons"]
    assert result["freshness_component_mismatches"]
    assert set(result["freshness_component_mismatches"]) <= set(WriterContextFingerprintBuilder.component_names)
    assert all(not name.startswith("writer-context-component") for name in result["freshness_component_mismatches"])
    assert "QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE" in result["freshness_reasons"]
    assert result["chapter_status"] == "QUALITY_APPROVED"


def test_required_event_evidence_is_reviewed_content_bound_and_fail_closed():
    task = {"must_events": [{"event_ref": "key", "label": "拿到钥匙", "aliases": ["钥匙到手"]}]}
    prose = "她终于拿到钥匙。"
    start = prose.index("拿到钥匙")
    review = {"requirement_ref": "must_events:key", "requirement_type": "must_events", "event_ref": "key", "label": "拿到钥匙", "confirmed": True, "start_offset": start, "end_offset": start + 4, "excerpt": prose[start:start + 4], "reason": "动作已完成。"}
    report = build_required_event_evidence(prose, task, [review], "writer-content:test")
    critic = {"mandatory_event_reviews": [review], "mandatory_event_evidence": report}
    assert report["verified"]
    assert validate_required_event_evidence(prose, task, critic, "writer-content:test") == []
    assert validate_required_event_evidence(prose + "她松开手。", task, critic, "writer-content:changed")
    unconfirmed = {**review, "confirmed": False}
    assert not build_required_event_evidence(prose, task, [unconfirmed], "writer-content:test")["verified"]


def test_quality_repair_adoption_cannot_bypass_pending_chapter_world_branch(quality_project, session):
    project, _actor, _scene, chapter, source = quality_project
    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key="repair-branch-adoption",
        run_mode="AUTHOR_GUIDED_VOLUME",
    )
    session.add(run); session.flush()
    branch = ChapterWorldBranch(
        project_id=project.id,
        run_id=run.id,
        chapter_id=chapter.id,
        chapter_number=chapter.number,
        status=ChapterWorldBranchStatus.OPEN,
        base_world_fingerprint="base-world",
        base_history_fingerprint="base-history",
        current_fingerprint="branch-world",
    )
    session.add(branch); session.flush()
    chapter.pending_world_branch_id = branch.id
    repair = ChapterWriterDraft(
        project_id=project.id,
        chapter_id=chapter.id,
        version=source.version + 1,
        status=WriterDraftStatus.VALIDATED,
        origin=WriterDraftOrigin.QUALITY_REPAIR,
        request_fingerprint="repair-request",
        chapter_structure_fingerprint=source.chapter_structure_fingerprint,
        chapter_source_fingerprint=source.chapter_source_fingerprint,
        writer_context_fingerprint=source.writer_context_fingerprint,
        source_structure_status=source.source_structure_status,
        source_scene_ids=source.source_scene_ids,
        source_manifest=source.source_manifest,
        writing_bible_fingerprint=source.writing_bible_fingerprint,
        pov_mode=source.pov_mode,
        pov_character_id=source.pov_character_id,
        content="未经分支采用的修复正文",
        content_fingerprint="repair-content-fingerprint",
        word_count=10,
        scene_coverage=source.scene_coverage,
        source_refs=source.source_refs,
        validation_report={"valid": True},
    )
    session.add(repair); session.flush()

    with pytest.raises(QualityDomainError, match="CHAPTER_WORLD_BRANCH_REQUIRES_REVIEW_ADOPTION"):
        QualityRepairService().adopt(session, repair.id)

    assert chapter.content == source.content
    assert chapter.current_writer_draft_id == source.id


def test_quality_context_uses_current_adopted_draft(quality_project, session):
    context = QualityContextBuilder().build(session, quality_project[3].id, {}, critic_provider="fake", critic_model="critic")
    assert context["writer_draft"].id == quality_project[4].id and context["prose"] == quality_project[3].content


def test_quality_context_contains_safe_writer_context_only(quality_project, session):
    context = QualityContextBuilder().build(session, quality_project[3].id, {}, critic_provider="fake", critic_model="critic")
    encoded = json.dumps(context["writer_safe_context"], default=str)
    assert "before_value" not in encoded and "after_value" not in encoded and "raw prompt" not in encoded


def test_quality_preview_is_read_only(quality_project, session):
    counts = tuple(session.scalar(select(func.count(model.id))) for model in (ChapterQualityAssessment, ChapterQualityFinding, ChapterWriterDraft))
    result = QualityGateService().preview(session, quality_project[3].id)
    assert result["deterministic_report"]["metrics"]["char_count"] > 0
    assert counts == tuple(session.scalar(select(func.count(model.id))) for model in (ChapterQualityAssessment, ChapterQualityFinding, ChapterWriterDraft))


def test_critic_pass_creates_pass_assessment(quality_project, session):
    assessment = assess_pass(session, quality_project[3])
    assert assessment.status.value == "PASS" and assessment.active and assessment.overall_score == 95


def test_assessment_does_not_auto_approve(quality_project, session):
    assessment = assess_pass(session, quality_project[3])
    assert assessment.status.value == "PASS" and quality_project[3].status == "DRAFT" and quality_project[3].current_quality_assessment_id is None


def test_assessment_idempotency_skips_second_critic(quality_project, session):
    provider = FakeModelProvider(critic_response())
    first = QualityGateService().assess(session, quality_project[3].id, {"client_request_id": "same"}, provider=provider, model="critic")
    second = QualityGateService().assess(session, quality_project[3].id, {"client_request_id": "same"}, provider=provider, model="critic")
    assert first.id == second.id and provider.calls == 1


def test_assessment_repairs_one_invalid_critic_response(quality_project, session):
    provider = FakeModelProvider(["not-json", critic_response()])
    assessment = QualityGateService().assess(session, quality_project[3].id, {"client_request_id": "critic-repair"}, provider=provider, model="critic")
    assert assessment.status.value == "PASS" and provider.calls == 2


def test_assessment_gives_event_evidence_a_targeted_critic_repair(monkeypatch, quality_project, session):
    provider = FakeModelProvider([critic_response(), critic_response()])
    original_parse = CriticOutputValidator.parse
    calls = {"count": 0}

    def parse_with_one_bad_event_span(self, content, prose, allowed_refs, task=None):
        calls["count"] += 1
        if calls["count"] == 1:
            raise QualityDomainError("CRITIC_MANDATORY_EVENT_EVIDENCE_INVALID", {
                "requirement_ref": "must_events:key",
                "exact_occurrence_count": 1,
                "offsets_are_zero_based_code_points": True,
            })
        return original_parse(self, content, prose, allowed_refs, task)

    monkeypatch.setattr(CriticOutputValidator, "parse", parse_with_one_bad_event_span)

    assessment = QualityGateService().assess(
        session,
        quality_project[3].id,
        {"client_request_id": "critic-event-span-repair"},
        provider=provider,
        model="critic",
    )

    repair_instruction = json.loads(provider.messages[1][-1]["content"])
    assert assessment.status.value == "PASS"
    assert provider.calls == 2
    assert calls["count"] == 2
    assert repair_instruction["validation_error"] == "CRITIC_MANDATORY_EVENT_EVIDENCE_INVALID"
    assert repair_instruction["validation_detail"]["requirement_ref"] == "must_events:key"
    assert "zero-based Unicode code-point offsets" in repair_instruction["instruction"]


def test_required_critic_failure_never_passes_and_can_be_retried(quality_project, session):
    chapter = quality_project[3]
    provider = FakeModelProvider(["not-json", "still-not-json"])
    request = {"client_request_id": "critic-invalid"}
    assessment = QualityGateService().assess(session, chapter.id, request, provider=provider, model="critic")
    assert assessment.status.value == "FAILED" and not assessment.active
    assert assessment.decision_reason_codes == ["CRITIC_OUTPUT_INVALID"]
    assert assessment.critic_report["attempts"] == 3 and assessment.overall_score is None
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id))
    assert trace.status == "FAILED"
    with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
        QualityGateService().approve(session, assessment.id)
    assert QualityGateService().assess(session, chapter.id, request, provider=provider, model="critic").id == assessment.id
    assert provider.calls == 3
    retry = QualityGateService().assess(session, chapter.id, {"client_request_id": "critic-retry"}, provider=FakeModelProvider(critic_response()), model="critic")
    assert retry.status.value == "PASS" and retry.id != assessment.id


def test_assessment_keeps_critic_finding_and_audits_dropped_span_warning(quality_project, session):
    chapter = quality_project[3]
    finding = {
        "category": "CLARITY",
        "severity": "MINOR",
        "message": "The chronology could be clearer.",
        "start_offset": 0,
        "end_offset": 12,
        "excerpt": "not an exact quote",
        "source_refs": [],
    }
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "critic-optional-span-warning"},
        provider=FakeModelProvider(critic_response(findings=[finding])),
        model="critic-test",
    )

    assert assessment.status.value == "PASS"
    assert assessment.critic_report["findings"][0]["message"] == finding["message"]
    assert assessment.critic_report["findings"][0]["excerpt"] is None
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "CRITIC"))
    assert trace.validation_report == {
        "finding_span_warnings": ["CRITIC_FINDING_SPAN_DROPPED:0:CLARITY"],
    }
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]
    assert "not an exact quote" not in json.dumps(trace.validation_report)


def test_deepseek_critic_uses_non_thinking_mode_and_bounded_json_output(quality_project, session):
    class OptionalThinkingCritic(FakeModelProvider):
        name = "openai_compatible"

        def __init__(self):
            super().__init__(critic_response())
            self.generation_options = {"max_tokens": 32768}

        def configure_generation_options(self, **options):
            self.generation_options.update(options)

    provider = OptionalThinkingCritic()
    assessment = QualityGateService().assess(
        session,
        quality_project[3].id,
        {"client_request_id": "deepseek-critic-non-thinking"},
        provider=provider,
        model="deepseek-v4.1-flash-1017",
    )

    assert assessment.status.value == "PASS"
    assert provider.generation_options == {
        "max_tokens": 12288,
        "thinking": {"type": "disabled"},
    }
    assert provider.calls == 1


def test_legacy_required_critic_fallback_cannot_authorize_adoption(quality_project, session):
    chapter = quality_project[3]
    legacy = assess_pass(session, chapter)
    legacy.critic_report = {"fallback": "DETERMINISTIC_ONLY", "reason": "CRITIC_OUTPUT_INVALID"}
    legacy.overall_score = None
    session.flush()
    with pytest.raises(QualityDomainError, match="QUALITY_CRITIC_REQUIRED"):
        QualityGateService().approve(session, legacy.id)
    assert chapter.status != "QUALITY_APPROVED"
    replacement = assess_pass(session, chapter)
    assert replacement.id != legacy.id and replacement.status.value == "PASS"
    assert legacy.status.value == "SUPERSEDED"


def test_decision_engine_requires_critic_evidence_when_enabled():
    status, reasons = QualityDecisionEngine.decide([], None, {"require_critic": True}, None)
    assert status.value == "FAILED" and reasons == ["CRITIC_REQUIRED"]


def test_assessment_request_mismatch_is_rejected(quality_project, session):
    provider = FakeModelProvider(critic_response())
    QualityGateService().assess(session, quality_project[3].id, {"client_request_id": "same"}, provider=provider, model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_REQUEST_MISMATCH"):
        QualityGateService().assess(session, quality_project[3].id, {"client_request_id": "same", "config": {"min_overall_score": 99}}, provider=provider, model="critic")


def test_current_context_fast_path_reuses_assessment(quality_project, session):
    first = assess_pass(session, quality_project[3])
    provider = FakeModelProvider(critic_response())
    second = QualityGateService().assess(session, quality_project[3].id, {}, provider=provider, model="critic-test")
    assert first.id == second.id and provider.calls == 0


def test_deterministic_block_dominates_critic_pass(quality_project, session):
    project, _, _, chapter, draft = quality_project
    bible = AntiAIBible(project_id=project.id, version=1, active=True, disabled_expressions=["door"])
    session.add(bible); session.flush()
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response()), model="critic")
    assert assessment.status.value == "REPAIR_REQUIRED" and "BLOCKING_FINDINGS" in assessment.decision_reason_codes


def test_low_critic_score_requires_repair(quality_project, session):
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=FakeModelProvider(critic_response(overall=20)), model="critic")
    assert assessment.status.value == "REPAIR_REQUIRED" and "OVERALL_SCORE_BELOW_MINIMUM" in assessment.decision_reason_codes


@pytest.mark.parametrize("category", ["FACTUAL_GROUNDING", "POV_COMPLIANCE", "REVEAL_SAFETY"])
def test_blocking_grounding_findings_require_repair(quality_project, session, category):
    finding = {"category": category, "severity": "BLOCKING", "message": "unsupported prose", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=FakeModelProvider(critic_response(decision="REPAIR_REQUIRED", findings=[finding])), model="critic")
    assert assessment.status.value == "REPAIR_REQUIRED"


def test_provider_failure_persists_failed_assessment(quality_project, session):
    provider = FakeModelProvider(error=ModelProviderError(MODEL_TIMEOUT))
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=provider, model="critic")
    assert assessment.status.value == "FAILED" and assessment.active is False and assessment.decision_reason_codes == [MODEL_TIMEOUT]
    assert quality_project[3].status == "DRAFT"
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.source_id == assessment.id,
        ExecutionTrace.stage == "CRITIC",
    ))
    assert trace is not None and trace.model == "critic" and trace.reported_model is None


def test_trace_does_not_store_raw_prose(quality_project, session):
    assess_pass(session, quality_project[3])
    traces = session.scalars(select(ExecutionTrace).where(ExecutionTrace.project_id == quality_project[0].id, ExecutionTrace.stage == "CRITIC")).all()
    assert traces and quality_project[3].content not in json.dumps([item.validation_report for item in traces])


def test_findings_have_contiguous_ordinals(quality_project, session):
    finding = {"category": "CLARITY", "severity": "MINOR", "message": "note", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=FakeModelProvider(critic_response(findings=[finding])), model="critic")
    rows = session.scalars(select(ChapterQualityFinding).where(ChapterQualityFinding.assessment_id == assessment.id).order_by(ChapterQualityFinding.ordinal)).all()
    assert [item.ordinal for item in rows] == list(range(1, len(rows) + 1))


def test_quality_assessment_audit_passes(quality_project, session):
    assessment = assess_pass(session, quality_project[3])
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]


def test_quality_finding_tamper_fails_audit(quality_project, session):
    finding = {"category": "CLARITY", "severity": "MINOR", "message": "note", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=FakeModelProvider(critic_response(findings=[finding])), model="critic")
    row = session.scalar(select(ChapterQualityFinding).where(ChapterQualityFinding.assessment_id == assessment.id)); row.message = "tampered"
    with pytest.raises(QualityDomainError, match="QUALITY_FINDING_INTEGRITY_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)


def test_explicit_approval_sets_quality_approved(quality_project, session):
    assessment = assess_pass(session, quality_project[3])
    chapter = QualityGateService().approve(session, assessment.id)
    assert chapter.status == "QUALITY_APPROVED" and chapter.current_quality_assessment_id == assessment.id and chapter.quality_status == "PASS"


def test_nonpass_assessment_cannot_be_approved(quality_project, session):
    assessment = QualityGateService().assess(session, quality_project[3].id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_ASSESSMENT_NOT_PASS"):
        QualityGateService().approve(session, assessment.id)


def test_content_tamper_blocks_approval(quality_project, session):
    assessment = assess_pass(session, quality_project[3]); quality_project[3].content = "tampered"
    with pytest.raises(QualityDomainError):
        QualityGateService().approve(session, assessment.id)


def test_stale_approval_marks_assessment_stale(quality_project, session):
    assessment = assess_pass(session, quality_project[3]); quality_project[3].content = "tampered"
    with pytest.raises(QualityDomainError, match="QUALITY_SOURCE_CHANGED"):
        QualityGateService().approve(session, assessment.id)
    assert assessment.status.value == "STALE" and not assessment.active and assessment.stale_at is not None


def test_new_writer_adopt_invalidates_quality(quality_project, session):
    project, _, _, chapter, _ = quality_project
    assessment = assess_pass(session, chapter); QualityGateService().approve(session, assessment.id)
    draft = WriterProjectionService().render(session, chapter.id, {"pov_mode": "OBJECTIVE", "client_request_id": "new"}, provider=FakeModelProvider(writer_response(chapter, "The door closes.")), model="writer")
    WriterProjectionService().adopt(session, draft.id)
    assert chapter.status == "DRAFT" and chapter.quality_status == "STALE" and chapter.current_quality_assessment_id is None
    assert assessment.status.value == "STALE" and not assessment.active


def test_repair_is_candidate_only(quality_project, session):
    project, _, _, chapter, original = quality_project
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    repair = FakeModelProvider(writer_response(chapter, "The door opens quietly."))
    draft, child = QualityRepairService().repair(session, assessment.id, {}, repair_provider=repair, repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert draft.origin.value == "QUALITY_REPAIR" and draft.status.value == "VALIDATED" and child.status.value == "PASS"
    component_key = WriterContextFingerprintBuilder.component_metadata_key
    assert draft.source_manifest[component_key] == original.source_manifest[component_key]
    assert chapter.current_writer_draft_id == original.id and chapter.content == original.content


def test_quality_repair_can_refine_validated_candidate_without_replacing_current_draft(quality_project, session):
    _project, _actor, _scene, chapter, original = quality_project
    candidate = WriterProjectionService().render(
        session,
        chapter.id,
        {"pov_mode": "OBJECTIVE", "client_request_id": "parallel-writer-candidate"},
        provider=FakeModelProvider(writer_response(chapter, "The door remains open.")),
        model="writer-test",
    )
    assert candidate.status.value == "VALIDATED"
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "parallel-candidate-needs-repair"},
        provider=FakeModelProvider(critic_response(decision="REPAIR_REQUIRED", overall=60)),
        model="critic-test",
        draft=candidate,
        require_current=False,
    )
    repair_provider = FakeModelProvider(writer_response(chapter, "The door remains open after the latch settles."))

    repaired, child = QualityRepairService().repair(
        session,
        assessment.id,
        {"client_request_id": "parallel-candidate-repair"},
        repair_provider=repair_provider,
        repair_model="repair-test",
        critic_provider=FakeModelProvider(critic_response()),
        critic_model="critic-test",
    )

    assert repaired.parent_draft_id == candidate.id
    assert repaired.status.value == "VALIDATED"
    assert child is not None
    assert chapter.current_writer_draft_id == original.id
    assert chapter.content == original.content


def test_critic_trace_persists_reported_model_separately_from_requested_model(quality_project, session):
    chapter = quality_project[3]

    class Provider:
        name = "synthetic-critic"

        def generate(self, _messages, model):
            return ModelResult(
                content=critic_response(), latency_ms=12, request_id="synthetic-critic-request",
                provider=self.name, model=model, reported_model="provider-critic-v2",
            )

    assessment = QualityGateService().assess(
        session, chapter.id, {"client_request_id": "reported-critic-model"},
        provider=Provider(), model="requested-critic-v1",
    )
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.project_id == chapter.project_id,
        ExecutionTrace.stage == "CRITIC",
        ExecutionTrace.source_id == assessment.id,
    ))

    assert assessment.status.value == "PASS"
    assert trace is not None and trace.model == "requested-critic-v1"
    assert trace.reported_model == "provider-critic-v2"
    assert trace.request_id == "synthetic-critic-request"


def test_quality_repair_trace_persists_reported_model_separately_from_requested_model(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(
        session, chapter.id, {"client_request_id": "reported-repair-model-source"},
        provider=FakeModelProvider(critic_response(overall=1)), model="critic-test",
    )

    class Provider:
        name = "synthetic-repair"

        def generate(self, _messages, model):
            return ModelResult(
                content=writer_response(chapter, "A repaired chapter."), latency_ms=18,
                request_id="synthetic-repair-request", provider=self.name, model=model,
                reported_model="provider-repair-v3",
            )

    draft, child = QualityRepairService().repair(
        session, assessment.id, {"client_request_id": "reported-repair-model"},
        repair_provider=Provider(), repair_model="requested-repair-v1", assess_child=False,
    )
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.project_id == chapter.project_id,
        ExecutionTrace.stage == "REPAIR",
        ExecutionTrace.source_id == assessment.id,
    ))

    assert draft.status.value == "VALIDATED" and child is None
    assert trace is not None and trace.model == "requested-repair-v1"
    assert trace.reported_model == "provider-repair-v3"
    assert trace.request_id == "synthetic-repair-request"


def test_quality_repair_rejects_candidate_below_writer_length_contract(quality_project, session):
    _project, _actor, _scene, chapter, _original = quality_project
    writer = FakeModelProvider([
        writer_response(chapter, "The door opens."),
        writer_response(chapter, "The heavy door opens carefully and reveals a bright corridor."),
    ])
    source = WriterProjectionService().render(
        session,
        chapter.id,
        {"pov_mode": "OBJECTIVE", "min_words": 10, "target_words": 12, "max_words": 20},
        provider=writer,
        model="writer-test",
    )
    assert source.status.value == "VALIDATED"
    assert source.word_count == 10
    WriterProjectionService().adopt(session, source.id)
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"client_request_id": "quality-repair-length-contract"},
        provider=FakeModelProvider(critic_response(decision="REPAIR_REQUIRED", overall=60)),
        model="critic-test",
    )

    repaired, child = QualityRepairService().repair(
        session,
        assessment.id,
        {"client_request_id": "quality-repair-too-short"},
        repair_provider=FakeModelProvider(writer_response(chapter, "The door opens.")),
        repair_model="repair-test",
        assess_child=False,
    )

    assert repaired.status.value == "REJECTED"
    assert repaired.word_count == 3
    assert child is None
    assert repaired.validation_report["issues"][0] == {
        "code": "WRITER_WORD_COUNT_OUT_OF_RANGE",
        "blocking": True,
        "word_count": 3,
        "minimum_words": 10,
        "maximum_words": 20,
    }
    assert chapter.current_writer_draft_id == source.id
    assert chapter.content == source.content


@pytest.mark.parametrize("seal_before_adoption", [True, False])
def test_repair_adoption_respects_sealed_volume_and_idempotency(quality_project, session, seal_before_adoption):
    project, _, _, chapter, original = quality_project
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    draft, child = QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed before sealing.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    if not seal_before_adoption:
        QualityRepairService().adopt(session, draft.id)
    session.add(VolumeContract(project_id=project.id, volume_number=1, status=VolumeContractStatus.SEALED, actual_chapter_start=chapter.number, actual_chapter_end=chapter.number))
    session.flush()
    if seal_before_adoption:
        with pytest.raises(QualityDomainError, match="VOLUME_SEALED"):
            QualityRepairService().adopt(session, draft.id)
        assert chapter.content == original.content and chapter.current_writer_draft_id == original.id
        assert draft.status.value == "VALIDATED" and not child.active
    else:
        assert QualityRepairService().adopt(session, draft.id).id == chapter.id
        assert chapter.content == draft.content and chapter.current_quality_assessment_id == child.id


def test_repair_provenance_is_auditable(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    draft, _ = QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert draft.source_quality_assessment_id == assessment.id and draft.parent_draft_id == quality_project[4].id


def test_repair_foreign_source_ref_is_rejected(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    output = writer_response(chapter, "Fixed.", source_refs=[{"source_type": "TURN", "source_id": "foreign"}])
    draft, child = QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(output), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert draft.status.value == "REJECTED" and child is None


def test_repair_retries_once_when_model_output_does_not_match_writer_protocol(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {},
        provider=FakeModelProvider(critic_response(overall=1)),
        model="critic",
    )
    repair = FakeModelProvider(["not json", writer_response(chapter, "Fixed after protocol correction.")])

    draft, child = QualityRepairService().repair(
        session,
        assessment.id,
        {},
        repair_provider=repair,
        repair_model="repair",
        assess_child=False,
    )

    assert draft.status.value == "VALIDATED", (draft.validation_report, repair.calls, repair.messages[-1][-1]["content"] if repair.messages else None)
    assert child is None
    assert repair.calls == 2
    assert "exactly one corrected JSON object" in repair.messages[1][-1]["content"]
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "REPAIR"))
    assert trace.validation_report["model_attempts"] == [
        {"attempt": 1, "purpose": "INITIAL_REPAIR", "outcome": "OUTPUT_INVALID", "error_code": "MODEL_OUTPUT_INVALID", "request_id": "fake-request"},
        {"attempt": 2, "purpose": "OUTPUT_CONTRACT_CORRECTION", "outcome": "VALIDATED", "request_id": "fake-request"},
    ]
    assert "Fixed after protocol correction." not in json.dumps(trace.validation_report)


def test_repair_trace_records_exhausted_output_correction_without_response_text(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {},
        provider=FakeModelProvider(critic_response(overall=1)),
        model="critic",
    )
    repair = FakeModelProvider(["not json", "still not json"])

    draft, child = QualityRepairService().repair(
        session,
        assessment.id,
        {},
        repair_provider=repair,
        repair_model="repair",
        assess_child=False,
    )

    assert draft.status.value == "FAILED"
    assert child is None
    assert draft.validation_report["issues"][0]["code"] == "MODEL_OUTPUT_INVALID"
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "REPAIR"))
    assert trace.error_code == "MODEL_OUTPUT_INVALID"
    assert trace.validation_report["model_attempts"] == [
        {"attempt": 1, "purpose": "INITIAL_REPAIR", "outcome": "OUTPUT_INVALID", "error_code": "MODEL_OUTPUT_INVALID", "request_id": "fake-request"},
        {"attempt": 2, "purpose": "OUTPUT_CONTRACT_CORRECTION", "outcome": "OUTPUT_INVALID", "error_code": "MODEL_OUTPUT_INVALID", "request_id": "fake-request"},
    ]
    assert "not json" not in json.dumps(trace.validation_report)


def test_repair_retries_once_when_writer_changes_the_locked_pov_id(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {},
        provider=FakeModelProvider(critic_response(overall=40)),
        model="critic",
    )
    invalid = writer_response(chapter, "正文修订。", pov_character_id="wrong-character-id")
    corrected = writer_response(chapter, "正文修订。", pov_character_id=None)
    assert WriterProjectionService._parse(invalid)["pov_character_id"] == "wrong-character-id"
    repair = FakeModelProvider([invalid, corrected])

    draft, _ = QualityRepairService().repair(
        session,
        assessment.id,
        {},
        repair_provider=repair,
        repair_model="repair",
        assess_child=False,
    )

    assert draft.status.value == "VALIDATED", (draft.validation_report, repair.calls, repair.messages[-1][-1]["content"] if repair.messages else None)
    assert repair.calls == 2
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "REPAIR"))
    assert trace.validation_report["model_attempts"] == [
        {"attempt": 1, "purpose": "INITIAL_REPAIR", "outcome": "GROUNDING_INVALID", "issue_codes": ["WRITER_POV_MISMATCH"], "request_id": "fake-request"},
        {"attempt": 2, "purpose": "GROUNDING_CORRECTION", "outcome": "VALIDATED", "request_id": "fake-request"},
    ]
    correction = json.loads(repair.messages[1][-1]["content"])
    assert correction["blocking_issue_codes"] == ["WRITER_POV_MISMATCH"]
    assert correction["expected_pov_character_id"] is None


def test_repair_limit_is_enforced(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"max_repair_attempts": 1}}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_REPAIR_LIMIT_REACHED"):
        QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed twice.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")


def test_author_run_repair_attempt_limit_can_use_project_configured_budget(quality_project, session):
    chapter = quality_project[3]
    project_config = session.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == chapter.project_id))
    if project_config:
        project_config.max_repair_attempts = 2
    else:
        session.add(ProjectModelConfig(project_id=chapter.project_id, max_repair_attempts=2))
    session.flush()
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"config": {"max_repair_attempts": 1}},
        provider=FakeModelProvider(critic_response(overall=1)),
        model="critic",
    )

    first, _ = QualityRepairService().repair(
        session,
        assessment.id,
        {"idempotency_key": "author-repair-1"},
        repair_provider=FakeModelProvider(writer_response(chapter, "First controlled repair.")),
        repair_model="repair",
        assess_child=False,
        repair_attempt_limit=2,
    )
    second, _ = QualityRepairService().repair(
        session,
        assessment.id,
        {"idempotency_key": "author-repair-2"},
        repair_provider=FakeModelProvider(writer_response(chapter, "Second controlled repair.")),
        repair_model="repair",
        assess_child=False,
        repair_attempt_limit=2,
    )

    assert first.status.value == "VALIDATED"
    assert second.status.value == "VALIDATED"
    assert second.parent_draft_id == quality_project[4].id


def test_repair_request_is_idempotent(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    repair_provider = FakeModelProvider(writer_response(chapter, "Fixed once."))
    first, first_child = QualityRepairService().repair(session, assessment.id, {"client_request_id": "repair"}, repair_provider=repair_provider, repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    second, second_child = QualityRepairService().repair(session, assessment.id, {"client_request_id": "repair"}, repair_provider=repair_provider, repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert first.id == second.id and first_child.id == second_child.id and repair_provider.calls == 1


def test_repair_adopt_requires_pass_assessment(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    draft, _ = QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Still weak.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response(overall=1)), critic_model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_REPAIR_ASSESSMENT_NOT_PASS"):
        QualityRepairService().adopt(session, draft.id)


def test_repair_adopt_is_explicit_and_atomic(quality_project, session):
    chapter, original = quality_project[3], quality_project[4]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    draft, child = QualityRepairService().repair(session, assessment.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    result = QualityRepairService().adopt(session, draft.id)
    assert result.status == "QUALITY_APPROVED" and result.current_writer_draft_id == draft.id and result.current_quality_assessment_id == child.id
    assert draft.status.value == "ADOPTED" and original.status.value == "SUPERSEDED"


def test_quality_api_preview_is_safe_and_read_only(quality_project, session, monkeypatch):
    project, _, _, chapter, _ = quality_project
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    result = TestClient(app).post(f"/projects/{project.id}/chapters/{chapter.id}/quality/preview", json={})
    assert result.status_code == 200 and "writer_safe_context" not in result.json()


def test_quality_api_assess_and_detail(quality_project, session, monkeypatch):
    project, _, _, chapter, _ = quality_project
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    monkeypatch.setattr(api, "_quality_provider", lambda *args: (FakeModelProvider(critic_response()), "critic", None))
    client = TestClient(app)
    assessed = client.post(f"/projects/{project.id}/chapters/{chapter.id}/quality/assess", json={})
    assert assessed.status_code == 200
    detail = client.get(f"/projects/{project.id}/chapters/{chapter.id}/quality/assessments/{assessed.json()['id']}")
    assert detail.status_code == 200 and "writer_safe_context" not in detail.text
    assert "raw prompt" not in detail.text and "messages" not in detail.text and chapter.content not in detail.text


def test_quality_api_cross_project_is_404(quality_project, session, monkeypatch):
    other = Project(name="Other"); session.add(other); session.commit()
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    result = TestClient(app).get(f"/projects/{other.id}/chapters/{quality_project[3].id}/quality")
    assert result.status_code == 404


def test_assessment_unique_active_constraint_sqlite(quality_project, session):
    chapter, draft = quality_project[3], quality_project[4]
    base = dict(project_id=chapter.project_id, chapter_id=chapter.id, writer_draft_id=draft.id, status="RUNNING", active=True, request_fingerprint="r", content_fingerprint=draft.content_fingerprint, writer_context_fingerprint=draft.writer_context_fingerprint, chapter_source_fingerprint=draft.chapter_source_fingerprint, anti_ai_bible_fingerprint="a", writing_bible_fingerprint=draft.writing_bible_fingerprint, quality_config={}, quality_config_fingerprint="c", quality_context_fingerprint="q", deterministic_report={}, critic_report={}, decision_reason_codes=[])
    session.add(ChapterQualityAssessment(version=1, **base)); session.flush(); session.add(ChapterQualityAssessment(version=2, **base))
    with pytest.raises(IntegrityError):
        session.flush()


def test_writer_draft_origin_defaults_to_writer(quality_project):
    assert quality_project[4].origin.value == WriterDraftOrigin.WRITER.value and quality_project[4].source_quality_assessment_id is None


def test_no_ai_probability_field_exists_in_report():
    encoded = json.dumps(AntiAIStyleRuleEngine().evaluate("plain prose", AntiAIBibleResolver.DEFAULT))
    assert "probability" not in encoded.lower()


def test_warning_finding_does_not_prevent_pass(quality_project, session):
    project, _, _, chapter, _ = quality_project
    session.add(AntiAIBible(project_id=project.id, version=1, active=True, warning_expressions=["door"])); session.flush()
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response()), model="critic")
    assert assessment.status.value == "PASS"
    assert session.scalar(select(func.count(ChapterQualityFinding.id)).where(ChapterQualityFinding.assessment_id == assessment.id)) == 1


def test_auto_repair_config_never_auto_creates_draft(quality_project, session):
    chapter = quality_project[3]
    before = session.scalar(select(func.count(ChapterWriterDraft.id)))
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"auto_repair_enabled": True}}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    assert assessment.status.value == "REPAIR_REQUIRED"
    assert session.scalar(select(func.count(ChapterWriterDraft.id))) == before


def test_quality_context_fingerprint_is_timestamp_independent(quality_project, session):
    first = QualityContextBuilder().build(session, quality_project[3].id, {}, critic_provider="fake", critic_model="critic")
    second = QualityContextBuilder().build(session, quality_project[3].id, {}, critic_provider="fake", critic_model="critic")
    assert first["quality_context_fingerprint"] == second["quality_context_fingerprint"]


def test_assessment_payload_never_contains_prose_or_safe_context(quality_project, session):
    assessment = assess_pass(session, quality_project[3])
    encoded = json.dumps(assessment_payload(session, assessment, include_findings=True))
    assert quality_project[3].content not in encoded and "writer_safe_context" not in encoded and "messages" not in encoded


def test_decision_engine_is_single_authority_for_score_tamper(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=20)), model="critic")
    assert assessment.status.value == "REPAIR_REQUIRED"
    assessment.status = "PASS"; assessment.decision_reason_codes = []
    with pytest.raises(QualityDomainError, match="QUALITY_DECISION_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)
    before = (chapter.status, chapter.current_quality_assessment_id, chapter.quality_report.copy())
    with pytest.raises(QualityDomainError, match="QUALITY_DECISION_INVALID"):
        QualityGateService().approve(session, assessment.id)
    assert (chapter.status, chapter.current_quality_assessment_id, chapter.quality_report) == before
    assert QualityDecisionEngine.decide([], "PASS", assessment.quality_config, 20)[0].value == "REPAIR_REQUIRED"


def test_audit_rejects_major_minor_and_critic_policy_tamper(quality_project, session):
    chapter = quality_project[3]
    major = {"category": "CLARITY", "severity": "MAJOR", "message": "major", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(findings=[major])), model="critic")
    assessment.status = "PASS"; assessment.decision_reason_codes = []
    with pytest.raises(QualityDomainError, match="QUALITY_DECISION_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)
    session.rollback()
    minor = {"category": "CLARITY", "severity": "MINOR", "message": "minor", "start_offset": None, "end_offset": None, "excerpt": None, "source_refs": []}
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"allow_minor_findings": False}}, provider=FakeModelProvider(critic_response(findings=[minor])), model="critic")
    assessment.status = "PASS"; assessment.decision_reason_codes = []
    with pytest.raises(QualityDomainError, match="QUALITY_DECISION_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)
    session.rollback()
    assessment = assess_pass(session, chapter)
    assessment.critic_report = {**assessment.critic_report, "decision": "BLOCKED"}
    with pytest.raises(QualityDomainError, match="QUALITY_DECISION_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)


def test_current_quality_api_is_freshness_aware_and_excludes_candidate(quality_project, session, monkeypatch):
    project, _, _, chapter, _ = quality_project
    root = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    candidate, child = QualityRepairService().repair(session, root.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert child.status.value == "PASS" and candidate.id != chapter.current_writer_draft_id
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    current = TestClient(app).get(f"/projects/{project.id}/chapters/{chapter.id}/quality").json()
    assert current["current_assessment"]["writer_draft_id"] == chapter.current_writer_draft_id
    assert current["current_assessment"]["id"] == root.id


def test_approved_bible_version_change_is_effectively_stale(quality_project, session, monkeypatch):
    project, _, _, chapter, _ = quality_project
    first = AntiAIBible(project_id=project.id, version=1, active=True)
    session.add(first); session.flush()
    assessment = assess_pass(session, chapter); QualityGateService().approve(session, assessment.id); session.commit()
    first.active = False; session.add(AntiAIBible(project_id=project.id, version=2, active=True)); session.commit()
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    current = TestClient(app).get(f"/projects/{project.id}/chapters/{chapter.id}/quality").json()
    assert current["stored_status"] == "PASS" and current["effective_status"] == "STALE" and current["stale"] is True
    assert not QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)["fresh"]


def test_failed_reassessment_keeps_prior_approved_state_consistent(quality_project, session):
    project, _, _, chapter, _ = quality_project
    first = AntiAIBible(project_id=project.id, version=1, active=True)
    session.add(first); session.flush()
    approved = assess_pass(session, chapter); QualityGateService().approve(session, approved.id); session.commit()
    first.active = False; session.add(AntiAIBible(project_id=project.id, version=2, active=True)); session.flush()
    failed = QualityGateService().assess(session, chapter.id, {"client_request_id": "reassess"}, provider=FakeModelProvider(error=ModelProviderError(MODEL_TIMEOUT)), model="critic")
    assert failed.status.value == "FAILED" and not failed.active
    assert approved.active and chapter.current_quality_assessment_id == approved.id and chapter.status == "QUALITY_APPROVED"


def test_repair_chain_budget_and_lineage_are_root_bounded(quality_project, session):
    chapter = quality_project[3]
    project_config = session.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == chapter.project_id))
    if project_config:
        project_config.max_repair_attempts = 2
    else:
        session.add(ProjectModelConfig(project_id=chapter.project_id, max_repair_attempts=2))
    session.flush()
    first = QualityGateService().assess(session, chapter.id, {"config": {"max_repair_attempts": 2}}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    second_draft, second = QualityRepairService().repair(session, first.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "First repair.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response(overall=1)), critic_model="critic")
    third_draft, third = QualityRepairService().repair(session, second.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Second repair.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    assert second_draft.parent_draft_id == quality_project[4].id and second_draft.source_quality_assessment_id == first.id
    assert third_draft.parent_draft_id == second_draft.id and third_draft.source_quality_assessment_id == second.id and third.status.value == "PASS"
    assert first.quality_config["resolved"]["max_repair_attempts"] == 2 and second.quality_config["resolved"]["max_repair_attempts"] == 2
    with pytest.raises(QualityDomainError, match="QUALITY_REPAIR_LIMIT_REACHED"):
        QualityRepairService().repair(session, third.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Third repair.")), repair_model="repair")


def test_repair_provider_failure_is_counted_and_idempotent(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"max_repair_attempts": 1}}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    provider = FakeModelProvider(error=ModelProviderError(MODEL_TIMEOUT, request_id="repair-timeout-id"))
    first, child = QualityRepairService().repair(session, assessment.id, {"client_request_id": "failed"}, repair_provider=provider, repair_model="repair")
    same, same_child = QualityRepairService().repair(session, assessment.id, {"client_request_id": "failed"}, repair_provider=provider, repair_model="repair")
    assert first.status.value == "FAILED" and child is None and same.id == first.id and same_child is None and provider.calls == 1
    trace = session.scalar(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "REPAIR"))
    assert trace.validation_report["model_attempts"] == [{
        "attempt": 1,
        "purpose": "INITIAL_REPAIR",
        "outcome": "PROVIDER_ERROR",
        "error_code": MODEL_TIMEOUT,
        "request_id": "repair-timeout-id",
    }]
    with pytest.raises(QualityDomainError, match="QUALITY_REPAIR_LIMIT_REACHED"):
        QualityRepairService().repair(session, assessment.id, {"client_request_id": "new"}, repair_provider=provider, repair_model="repair")


def test_repair_adopt_failure_rolls_back_in_fresh_session(quality_project, session):
    chapter, original = quality_project[3], quality_project[4]
    source = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    repair, child = QualityRepairService().repair(session, source.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    session.commit(); original_id, repair_id, child_id = original.id, repair.id, child.id
    service = QualityRepairService(failure_injector=lambda stage: (_ for _ in ()).throw(RuntimeError(stage)))
    with pytest.raises(RuntimeError, match="AFTER_CHAPTER_CONTENT_BEFORE_QUALITY_FINALIZATION"):
        service.adopt(session, repair_id)
    session.rollback()
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        current = fresh.get(Chapter, chapter.id); old = fresh.get(ChapterWriterDraft, original_id); candidate = fresh.get(ChapterWriterDraft, repair_id); assessed = fresh.get(ChapterQualityAssessment, child_id)
        assert current.content == old.content and current.current_writer_draft_id == old.id and old.status.value == "ADOPTED"
        assert candidate.status.value == "VALIDATED" and current.current_quality_assessment_id is None and assessed.status.value == "PASS"


def test_child_repair_retry_honors_root_budget(quality_project, session):
    chapter = quality_project[3]
    first = QualityGateService().assess(session, chapter.id, {"config": {"max_repair_attempts": 1}}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    _, child = QualityRepairService().repair(session, first.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Still weak.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response(overall=1)), critic_model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_REPAIR_LIMIT_REACHED"):
        QualityRepairService().repair(session, child.id, {}, repair_provider=FakeModelProvider(writer_response(chapter, "Never generated.")), repair_model="repair")


def test_repair_idempotency_rejects_semantic_request_change(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response(overall=1)), model="critic")
    QualityRepairService().repair(session, assessment.id, {"client_request_id": "stable", "note": "first"}, repair_provider=FakeModelProvider(writer_response(chapter, "Fixed.")), repair_model="repair", critic_provider=FakeModelProvider(critic_response()), critic_model="critic")
    with pytest.raises(QualityDomainError, match="QUALITY_REQUEST_MISMATCH"):
        QualityRepairService().repair(session, assessment.id, {"client_request_id": "stable", "note": "changed"}, repair_provider=FakeModelProvider(writer_response(chapter, "Other.")), repair_model="repair")


def test_deterministic_report_tamper_fails_read_only_audit(quality_project, session):
    project, _, _, chapter, _ = quality_project
    session.add(AntiAIBible(project_id=project.id, version=1, active=True, warning_expressions=["door"])); session.flush()
    assessment = QualityGateService().assess(session, chapter.id, {}, provider=FakeModelProvider(critic_response()), model="critic")
    assessment.deterministic_report = {**assessment.deterministic_report, "finding_count": 99}
    with pytest.raises(QualityDomainError, match="QUALITY_DETERMINISTIC_REPORT_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)
    assert assessment.deterministic_report["finding_count"] == 99


def test_current_approval_audit_detects_bible_freshness_change(quality_project, session):
    project, _, _, chapter, _ = quality_project
    first = AntiAIBible(project_id=project.id, version=1, active=True)
    session.add(first); session.flush()
    assessment = assess_pass(session, chapter); QualityGateService().approve(session, assessment.id)
    first.active = False; session.add(AntiAIBible(project_id=project.id, version=2, active=True)); session.flush()
    with pytest.raises(QualityDomainError, match="QUALITY_APPROVAL_FRESHNESS_INVALID"):
        QualityAssessmentAudit().audit(session, assessment.id)


def test_freshness_reports_writer_context_component_names_only(quality_project, session):
    project, _actor, _scene, chapter, _draft = quality_project
    assessment = assess_pass(session, chapter)
    session.add(WritingBible(project_id=project.id, version=1, active=True, rules={"tone": "changed"}))
    session.flush()

    freshness = QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)

    assert not freshness["fresh"]
    assert "writing_rules" in freshness["mismatched_writer_context_components"]
    assert set(freshness["mismatched_writer_context_components"]) <= set(WriterContextFingerprintBuilder.component_names)
    assert not any("sha256" in name or ":" in name for name in freshness["mismatched_writer_context_components"])


def test_legacy_draft_freshness_keeps_generic_writer_source_changed(quality_project, session):
    project, _actor, _scene, chapter, draft = quality_project
    component_key = WriterContextFingerprintBuilder.component_metadata_key
    draft.source_manifest = {
        key: value for key, value in draft.source_manifest.items()
        if key != component_key
    }
    assessment = assess_pass(session, chapter)
    session.add(WritingBible(project_id=project.id, version=1, active=True, rules={"tone": "changed"}))
    session.flush()

    freshness = QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)

    assert not freshness["fresh"]
    assert "WRITER_SOURCE_CHANGED" in freshness["reasons"]
    assert "mismatched_writer_context_components" not in freshness


def test_deterministic_only_assessment_skips_critic_and_audits(quality_project, session):
    chapter = quality_project[3]
    critic = FakeModelProvider(critic_response())
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}}, provider=critic, model="must-not-run")
    traces = session.scalars(select(ExecutionTrace).where(ExecutionTrace.source_id == assessment.id, ExecutionTrace.stage == "CRITIC")).all()
    assert assessment.status.value == "PASS" and assessment.critic_report == {"skipped": True, "reason": "CRITIC_DISABLED"}
    assert assessment.overall_score is None and assessment.critic_provider is None and assessment.critic_model is None
    assert critic.calls == 0 and not traces and assessment.quality_config["resolved"]["require_critic"] is False
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]


def test_deterministic_only_disabled_expression_requires_repair_and_never_calls_critic(quality_project, session):
    project, _, _, chapter, _ = quality_project
    session.add(AntiAIBible(project_id=project.id, version=1, active=True, disabled_expressions=["opens"])); session.flush()
    critic = FakeModelProvider(critic_response())
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}}, provider=critic)
    assert assessment.status.value == "REPAIR_REQUIRED" and assessment.overall_score is None and critic.calls == 0
    assert QualityAssessmentAudit().audit(session, assessment.id)["valid"]


def test_deterministic_only_pass_can_be_explicitly_approved(quality_project, session):
    chapter = quality_project[3]
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    result = QualityGateService().approve(session, assessment.id)
    assert result.status == "QUALITY_APPROVED" and result.current_quality_assessment_id == assessment.id


def test_project_inherited_quality_config_change_marks_assessment_stale(quality_project, session, monkeypatch):
    project, _, _, chapter, _ = quality_project
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 70}}
    assessment = assess_pass(session, chapter)
    assert assessment.quality_config["explicit_overrides"] == {}
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 90}}
    freshness = QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)
    assert not freshness["fresh"] and "QUALITY_SOURCE_CHANGED" in freshness["reasons"]
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    current = TestClient(app).get(f"/projects/{project.id}/chapters/{chapter.id}/quality").json()
    assert current["effective_status"] == "STALE" and current["stale"] is True


def test_explicit_quality_override_remains_fresh_across_project_default_change(quality_project, session):
    project, _, _, chapter, _ = quality_project
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 70}}
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"min_overall_score": 70}}, provider=FakeModelProvider(critic_response()), model="critic")
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 90}}
    freshness = QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)
    assert freshness["fresh"] and assessment.quality_config["explicit_overrides"] == {"min_overall_score": 70}


def test_partial_quality_override_stales_when_other_project_setting_changes(quality_project, session):
    project, _, _, chapter, _ = quality_project
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 70, "max_major_findings": 0}}
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"min_overall_score": 80}}, provider=FakeModelProvider(critic_response()), model="critic")
    project.autonomy_settings = {"quality_gate": {"min_overall_score": 70, "max_major_findings": 2}}
    assert not QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)["fresh"]


def test_inherited_require_critic_change_stales_assessment(quality_project, session):
    project, _, _, chapter, _ = quality_project
    project.autonomy_settings = {"quality_gate": {"require_critic": True}}
    assessment = assess_pass(session, chapter)
    project.autonomy_settings = {"quality_gate": {"require_critic": False}}
    assert not QualityAssessmentFreshnessChecker().check(session, assessment, require_current=True)["fresh"]
