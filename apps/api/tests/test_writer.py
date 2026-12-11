import json
from datetime import datetime
from pathlib import Path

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
    Chapter, ChapterWriterDraft, Character, CharacterDecision, ExecutionTrace, NarrativeStructureRevision, Project,
    RetconApplication, RetconApplicationStatus, Scene, WritingBible,
    SceneExecutionBinding, ScenePerformance, ScenePerformanceTurn, SceneProposal,
    SceneStateCheckpoint, StateDeltaBatch, StateDeltaItem, TimelineEvent,
    WorldResolution, WriterDraftStatus, WriterPOVMode,
)
from app.narrative_structure import NarrativeStructureService
from app.writer import (
    WriterChapterSourceBuilder, WriterContextBuilder, WriterDomainError,
    WriterContextFingerprintBuilder, WriterGroundingValidator, WriterPOVResolver, WriterProjectionAudit,
    WriterProjectionService, WriterPromptBuilder, WriterRenderConfigResolver,
    WriterVisibilityProjector, WriterWordCounter, _fp,
)


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


@pytest.fixture()
def writer_project(session):
    project = Project(name="Writer", min_chapter_words=None, max_chapter_words=None)
    session.add(project); session.flush()
    actor = Character(project_id=project.id, name="Lin")
    session.add(actor); session.flush()
    scene = Scene(project_id=project.id, sequence=1, world_time=datetime(2026, 1, 1), location="hall", participants=[actor.id], facts=[{"subject": actor.id, "predicate": "present", "value": True}], result={"outcome": "quiet"}, summary="forbidden summary", intent="forbidden intent", story_threads=[], status="OCCURRED", history_status="ACTIVE")
    session.add(scene); session.flush()
    NarrativeStructureService().sync(session, project.id)
    session.commit()
    chapter = session.scalar(select(Chapter).where(Chapter.project_id == project.id, Chapter.active.is_(True)))
    return project, actor, scene, chapter


@pytest.fixture()
def formal_writer_project(writer_project, session):
    project, actor, scene, chapter = writer_project
    hidden_actor = Character(project_id=project.id, name="Hidden Actor")
    hidden_target = Character(project_id=project.id, name="Hidden Target")
    session.add_all([hidden_actor, hidden_target]); session.flush()
    scene.participants = [actor.id, hidden_actor.id, hidden_target.id]
    proposal = SceneProposal(project_id=project.id, context_fingerprint="formal", proposal_type="CONTINUE_THREAD", participants=scene.participants, scene_goal="formal", character_motivations={}, entry_state={}, expected_progress={}, allowed_reveals=[], forbidden_reveals=[], required_canon=[], possible_outcomes=[], new_entity_requests=[], risk_flags=[], director_reasoning_summary="formal", status="EXECUTED")
    session.add(proposal); session.flush()
    decision = CharacterDecision(project_id=project.id, scene_proposal_id=proposal.id, character_id=actor.id, context_fingerprint="formal", decision_type="OBSERVE", intent="observe", chosen_action="observe", motivation="observe", goal_refs=[], knowledge_used=[], memory_refs=[], ability_refs=[], inventory_refs=[], relationship_factors={}, uncertainties=[], refused_options=[], decision_summary="observe", status="VALID")
    hidden_decision = CharacterDecision(project_id=project.id, scene_proposal_id=proposal.id, character_id=hidden_actor.id, context_fingerprint="formal-hidden", decision_type="ACT", intent="act unseen", chosen_action="strike the glass unseen", motivation="concealed", goal_refs=[], knowledge_used=[], memory_refs=[], ability_refs=[], inventory_refs=[], relationship_factors={}, uncertainties=[], refused_options=[], decision_summary="hidden", status="VALID")
    session.add_all([decision, hidden_decision]); session.flush()
    performance = ScenePerformance(project_id=project.id, scene_proposal_id=proposal.id, take_number=1, proposal_context_fingerprint="formal", mode="HEURISTIC", status="COMPLETED", participant_order=scene.participants, active_participant_ids=scene.participants, max_turns=2, turn_count=2)
    session.add(performance); session.flush()
    turn = ScenePerformanceTurn(project_id=project.id, performance_id=performance.id, sequence=1, actor_character_id=actor.id, actor_context_fingerprint="formal", character_decision_id=decision.id, action_visibility="PUBLIC", observable_action="observe", spoken_content="I look around.", recipient_character_ids=[], requires_world_resolution=False, world_resolution_request=None, validation_result={})
    session.add(turn); session.flush()
    resolution = WorldResolution(project_id=project.id, performance_id=performance.id, performance_turn_id=turn.id, resolver_mode="HEURISTIC", world_context_fingerprint="formal", status="VALID", outcome="SUCCESS", outcome_summary="door opened", objective_facts=[], state_effects=[], actor_observation="I see the door open.", public_observation="The door opens.", recipient_character_ids=[], canon_fact_ids_used=[], world_entity_ids_used=[], resolution_basis_summary="formal", missing_information=[])
    session.add(resolution); session.flush()
    hidden_turn = ScenePerformanceTurn(project_id=project.id, performance_id=performance.id, sequence=2, actor_character_id=hidden_actor.id, actor_context_fingerprint="formal-hidden", character_decision_id=hidden_decision.id, action_visibility="COVERT", observable_action="strike the glass unseen", spoken_content=None, recipient_character_ids=[hidden_target.id], requires_world_resolution=True, world_resolution_request={"target_id": hidden_target.id}, validation_result={})
    session.add(hidden_turn); session.flush()
    hidden_resolution = WorldResolution(project_id=project.id, performance_id=performance.id, performance_turn_id=hidden_turn.id, resolver_mode="HEURISTIC", world_context_fingerprint="formal-hidden", status="VALID", outcome="SUCCESS", outcome_summary="glass shattered", objective_facts=[{"actor_id": hidden_actor.id, "target_id": hidden_target.id}], state_effects=[], actor_observation="I shatter the glass.", public_observation="The glass shatters.", recipient_character_ids=[hidden_target.id], canon_fact_ids_used=[], world_entity_ids_used=[], resolution_basis_summary="hidden", missing_information=[])
    session.add(hidden_resolution); session.flush()
    batch = StateDeltaBatch(project_id=project.id, source_type="WORLD_RESOLUTION", source_id=resolution.id, source_performance_id=performance.id, source_turn_id=turn.id, source_resolution_id=resolution.id, base_world_fingerprint="before", input_fingerprint="formal-input", status="APPLIED", derivation_version="formal", derivation_report={}, applied_scene_id=scene.id)
    session.add(batch); session.flush()
    delta = StateDeltaItem(project_id=project.id, batch_id=batch.id, ordinal=1, target_type="WORLD_ENTITY", target_id="door", domain="WORLD_ENTITY_PROFILE", operation="SET", path="/profile/opened", before_value=False, after_value=True, causal_reason="formal", source_turn_id=turn.id, source_resolution_id=resolution.id, evidence={}, semantic_fingerprint="formal-delta-fp")
    session.add(delta)
    binding = SceneExecutionBinding(project_id=project.id, scene_id=scene.id, performance_id=performance.id, active=True)
    checkpoint = SceneStateCheckpoint(project_id=project.id, scene_id=scene.id, sequence=scene.sequence, pre_snapshot_id="formal-pre", post_snapshot_id="formal-post", current_scene_id=scene.id, capture_protocol_version=3, version=1, active=True, checkpoint_fingerprint="formal-checkpoint")
    event = TimelineEvent(project_id=project.id, event_type="STATE_CHANGE", source_type="STATE_DELTA_ITEM", source_id="formal-delta", source_key="formal-event", scene_id=scene.id, sequence=scene.sequence, ordinal=1, origin="NORMAL_COMMIT", active=True, target_type="WORLD_ENTITY", target_id="door", path="/profile/opened", before_value=False, after_value=True, structured_payload={}, event_fingerprint="formal-event-fp")
    session.add_all([binding, checkpoint, event]); session.flush()
    return {"project": project, "actor": actor, "hidden_actor": hidden_actor, "hidden_target": hidden_target, "scene": scene, "chapter": chapter, "proposal": proposal, "decision": decision, "hidden_decision": hidden_decision, "performance": performance, "turn": turn, "hidden_turn": hidden_turn, "resolution": resolution, "hidden_resolution": hidden_resolution, "batch": batch, "delta": delta, "binding": binding, "checkpoint": checkpoint, "event": event}


def response(content="The hall remains quiet.", scene_ids=None, pov_character_id=None, **extra):
    return json.dumps({"prose": content, "chapter_title": "Quiet", "scene_coverage": scene_ids or [], "source_refs": [], "pov_character_id": pov_character_id, **extra})


def render(session, chapter, **request):
    request.setdefault("pov_mode", "OBJECTIVE")
    return WriterProjectionService().render(session, chapter.id, request, provider=FakeModelProvider(response(scene_ids=chapter.source_scene_ids)), model="fake-writer")


def grounded(context, **changes):
    value = {"prose": "prose", "chapter_title": None, "scene_coverage": [item["scene_id"] for item in context["source_manifest"]["scenes"]], "source_refs": [], "pov_character_id": context["pov_character_id"]}
    value.update(changes)
    return value


def test_word_counter_counts_cjk_characters():
    assert WriterWordCounter().count("你好世界") == 4


def test_word_counter_counts_latin_runs():
    assert WriterWordCounter().count("hello writer 2026") == 3


def test_word_counter_mixes_scripts():
    assert WriterWordCounter().count("你好 hello-world") == 4


def test_word_counter_counts_supplementary_cjk_characters():
    assert WriterWordCounter().count("𠀀汉A𠀁BC") == 5


def test_word_counter_empty_is_zero():
    assert WriterWordCounter().count(None) == 0


def test_writer_source_requires_chapter(session):
    with pytest.raises(WriterDomainError, match="CHAPTER_NOT_FOUND"):
        WriterChapterSourceBuilder().build(session, "missing")


def test_writer_source_uses_active_structure(writer_project, session):
    _, _, scene, chapter = writer_project
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    assert source["source_scene_ids"] == [scene.id]


def test_writer_source_has_protocol(writer_project, session):
    source = WriterChapterSourceBuilder().build(session, writer_project[3].id)
    assert source["source_fingerprint"].startswith("writer-chapter-source-v1:")


def test_writer_source_legacy_fallback_is_structured(writer_project, session):
    source = WriterChapterSourceBuilder().build(session, writer_project[3].id)
    row = source["scenes"][0]
    assert row["legacy_source"] and row["legacy_facts"] and row["legacy_result"]


def test_summary_does_not_change_source(writer_project, session):
    _, _, scene, chapter = writer_project
    before = WriterChapterSourceBuilder().build(session, chapter.id)["source_fingerprint"]
    scene.summary = "different prose"; scene.intent = "also different"; session.flush()
    assert WriterChapterSourceBuilder().build(session, chapter.id)["source_fingerprint"] == before


def test_structured_fact_changes_source(writer_project, session):
    _, _, scene, chapter = writer_project
    before = WriterChapterSourceBuilder().build(session, chapter.id)["source_fingerprint"]
    scene.facts = [{"subject": "new", "predicate": "present", "value": True}]; session.flush()
    assert WriterChapterSourceBuilder().build(session, chapter.id)["source_fingerprint"] != before


def test_pending_replay_blocks_source(writer_project, session):
    project, _, _, chapter = writer_project
    session.add(RetconApplication(project_id=project.id, retcon_request_id="request", retcon_plan_id="plan", source_revision_id="revision", status=RetconApplicationStatus.APPLIED_PENDING_REPLAY, plan_basis_fingerprint="plan", pre_apply_world_fingerprint="world"))
    session.flush()
    with pytest.raises(WriterDomainError, match="RETCON_REPLAY_REQUIRED"):
        WriterChapterSourceBuilder().build(session, chapter.id)


def test_inactive_chapter_blocked(writer_project, session):
    chapter = writer_project[3]; chapter.active = False; session.flush()
    with pytest.raises(WriterDomainError, match="NARRATIVE_STRUCTURE_REQUIRED"):
        WriterChapterSourceBuilder().build(session, chapter.id)


def test_legacy_structure_chapter_blocked(writer_project, session):
    chapter = writer_project[3]; chapter.structure_status = "LEGACY"; session.flush()
    with pytest.raises(WriterDomainError, match="NARRATIVE_STRUCTURE_REQUIRED"):
        WriterChapterSourceBuilder().build(session, chapter.id)


def test_objective_pov_needs_no_character(writer_project, session):
    mode, character_id = WriterPOVResolver().resolve(session, writer_project[3], {"pov_mode": "OBJECTIVE"})
    assert mode == WriterPOVMode.OBJECTIVE and character_id is None


def test_limited_pov_requires_character(writer_project, session):
    with pytest.raises(WriterDomainError, match="WRITER_POV_REQUIRED"):
        WriterPOVResolver().resolve(session, writer_project[3], {"pov_mode": "THIRD_PERSON_LIMITED"})


def test_limited_pov_accepts_participant(writer_project, session):
    mode, character_id = WriterPOVResolver().resolve(session, writer_project[3], {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": writer_project[1].id})
    assert mode == WriterPOVMode.THIRD_PERSON_LIMITED and character_id == writer_project[1].id


def test_planning_task_pov_is_used_when_request_has_no_mode(writer_project, session):
    actor = writer_project[1]
    mode, character_id = WriterPOVResolver().resolve(
        session, writer_project[3], {},
        planning_task={"pov_mode": "FIRST_PERSON", "pov_character_ref": actor.id},
    )
    assert mode == WriterPOVMode.FIRST_PERSON and character_id == actor.id


def test_explicit_author_pov_overrides_planning_mode(writer_project, session):
    actor = writer_project[1]
    mode, character_id = WriterPOVResolver().resolve(
        session, writer_project[3], {"pov_mode": "FIRST_PERSON", "pov_character_id": actor.id},
        planning_task={"pov_mode": "THIRD_PERSON_LIMITED"},
    )
    assert mode == WriterPOVMode.FIRST_PERSON and character_id == actor.id


def test_explicit_author_pov_character_overrides_planning_character_and_bible(writer_project, session):
    project, actor, scene, chapter = writer_project
    author_pov_character = Character(project_id=project.id, name="Author POV")
    session.add(author_pov_character)
    session.flush()
    scene.participants = [actor.id, author_pov_character.id]
    session.flush()

    mode, character_id = WriterPOVResolver().resolve(
        session,
        chapter,
        {"pov_mode": "FIRST_PERSON", "pov_character_id": author_pov_character.id},
        bible=WritingBible(project_id=project.id, version=1, rules={"pov_character_id": actor.id}, active=False),
        planning_task={"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_ref": actor.id},
    )

    assert mode == WriterPOVMode.FIRST_PERSON
    assert character_id == author_pov_character.id


def test_invalid_pov_mode_fails_with_domain_error(writer_project, session):
    with pytest.raises(WriterDomainError, match="WRITER_POV_MODE_INVALID"):
        WriterPOVResolver().resolve(session, writer_project[3], {"pov_mode": "first-person"})


def test_foreign_pov_rejected(writer_project, session):
    foreign = Project(name="Foreign"); session.add(foreign); session.flush(); actor = Character(project_id=foreign.id, name="Other"); session.add(actor); session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_POV_REQUIRED"):
        WriterPOVResolver().resolve(session, writer_project[3], {"pov_mode": "FIRST_PERSON", "pov_character_id": actor.id})


def test_default_bible_protocol(writer_project, session):
    source = WriterChapterSourceBuilder().build(session, writer_project[3].id)
    context = WriterContextBuilder().build(session, source, {"pov_mode": "OBJECTIVE"})
    assert context["fingerprints"]["writing_bible"] == "writer-default-v1"


def test_active_writing_bible_is_used(writer_project, session):
    project = writer_project[0]; session.add(WritingBible(project_id=project.id, version=1, active=True, rules={"tone": "plain"})); session.flush()
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    assert context["writing_rules"] == {"tone": "plain"}


def test_multiple_active_bibles_fail_closed(writer_project, session):
    project = writer_project[0]; session.add_all([WritingBible(project_id=project.id, version=1, active=True, rules={}), WritingBible(project_id=project.id, version=2, active=True, rules={})]); session.flush()
    with pytest.raises(WriterDomainError, match="WRITING_BIBLE_AMBIGUOUS"):
        WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})


def test_writer_context_has_required_partitions(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    assert {"writing_rules", "chapter", "formal_history", "pov_subjective_context", "entity_labels", "rendering_contract", "source_manifest", "fingerprints"} <= set(context)


def test_writer_context_uses_explicit_participant_voice_profiles_without_unapproved_fields(writer_project, session):
    project, actor, _scene, chapter = writer_project
    actor.voice_profile = {
        "register": "礼貌克制",
        "sentence_length": "短句为主，遇到心虚时会补充解释",
        "dialogue_habits": ["先确认事实再回答"],
        "sample_lines": ["这句对白包含未公开剧情：地下室里有遗嘱。"],
        "director_only": "不要放进 Writer 上下文",
        "secret": "不能由声线字段泄露的情节秘密",
        "unknown_extension": "忽略未定义字段",
    }
    context = WriterContextBuilder().build(
        session, WriterChapterSourceBuilder().build(session, chapter.id), {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": actor.id},
    )
    profile = context["character_voice_profiles"][actor.id]
    assert profile == {
        "name": actor.name,
        "voice": {
            "register": "礼貌克制",
            "sentence_length": "短句为主，遇到心虚时会补充解释",
            "dialogue_habits": ["先确认事实再回答"],
        },
    }
    encoded = json.dumps(context, ensure_ascii=False, default=str)
    assert "不能由声线字段泄露" not in encoded
    assert "地下室里有遗嘱" not in encoded
    prompt = WriterPromptBuilder().build(context)
    assert "character voice profiles" in prompt[0]["content"]
    payload = json.loads(prompt[1]["content"])
    assert payload["context"]["character_voice_profiles"][actor.id]["voice"]["dialogue_habits"] == ["先确认事实再回答"]


def test_literary_experiment_writer_conditions_change_only_the_declared_context(formal_writer_project, session):
    from app.literary_experiment_runner import create_legacy_baseline_project, ensure_legacy_baseline_chapter, normalize_writer_experiment

    task = json.loads((Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json").read_text(encoding="utf-8"))["tasks"][0]
    project, _ = create_legacy_baseline_project(session, task, "A_BASELINE", run_id="condition-prompt-test")
    chapter = ensure_legacy_baseline_chapter(session, project.id, task, 2)
    actor = session.scalar(select(Character).where(Character.project_id == project.id, Character.name == "修复师"))
    source = WriterChapterSourceBuilder().build(session, chapter.id, run_audit=False)
    shared = {
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_id": actor.id,
    }
    baseline_context = WriterContextBuilder().build(session, source, {
        **shared,
        "literary_experiment": normalize_writer_experiment({
            "condition": "A_BASELINE",
            "chapter_number": 2,
            "prior_chapter_texts": [{"chapter_number": 1, "text": "她记得上一夜的雨。"}],
            "prior_chapter_summaries": [],
            "character_memories": [],
        }),
    })
    memory_context = WriterContextBuilder().build(session, source, {
        **shared,
        "literary_experiment": normalize_writer_experiment({
            "condition": "B_MEMORY",
            "chapter_number": 2,
            "prior_chapter_texts": [{"chapter_number": 1, "text": "她记得上一夜的雨。"}],
            "prior_chapter_summaries": [{"chapter_number": 1, "summary": "她在雨中保住了那页信。"}],
            "character_memories": [{"character_id": actor.id, "memory": "她在雨中保住了那页信。"}],
        }),
    })

    baseline_messages = WriterPromptBuilder().build(baseline_context)
    memory_messages = WriterPromptBuilder().build(memory_context)
    baseline_payload = json.loads(baseline_messages[-1]["content"])
    memory_payload = json.loads(memory_messages[-1]["content"])
    assert baseline_messages[0]["content"] == memory_messages[0]["content"]
    assert "character_memories" not in baseline_payload["context"]["literary_experiment_context"]
    assert baseline_payload["context"]["literary_experiment_context"]["prior_chapter_summaries"] == []
    assert memory_payload["context"]["literary_experiment_context"]["character_memories"][0]["character_id"] == actor.id
    assert "她记得上一夜的雨。" in json.dumps(baseline_payload["context"], ensure_ascii=False)
    assert "她在雨中保住了那页信。" not in json.dumps(baseline_payload["context"], ensure_ascii=False)
    assert "她记得上一夜的雨。" in json.dumps(memory_payload["context"], ensure_ascii=False)
    assert "正式世界状态" not in json.dumps(memory_payload["context"], ensure_ascii=False)
    assert baseline_context["writer_context_fingerprint"] != memory_context["writer_context_fingerprint"]

    engine_values = formal_writer_project
    engine_project, engine_actor, _scene, engine_chapter = (
        engine_values[key] for key in ("project", "actor", "scene", "chapter")
    )
    engine_source = WriterChapterSourceBuilder().build(session, engine_chapter.id, run_audit=False)
    engine_context = WriterContextBuilder().build(session, engine_source, {
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_id": engine_actor.id,
        "literary_experiment": normalize_writer_experiment({
            "condition": "C_ENGINE",
            "chapter_number": 1,
            "prior_chapter_texts": [],
            "prior_chapter_summaries": [],
            "character_memories": [],
        }),
    })
    engine_payload = json.loads(WriterPromptBuilder().build(engine_context)[-1]["content"])
    assert engine_payload["context"]["formal_history"]["scenes"][0]["turns"]


def test_literary_experiment_writer_rejects_formal_world_input_for_ab(formal_writer_project, session):
    from app.literary_experiment_runner import normalize_writer_experiment

    values = formal_writer_project
    actor, chapter = values["actor"], values["chapter"]
    chapter.active = True
    chapter.structure_status = "PROVISIONAL"
    context = WriterContextBuilder().build(
        session,
        WriterChapterSourceBuilder().build(session, chapter.id, run_audit=False),
        {
            "pov_mode": "THIRD_PERSON_LIMITED",
            "pov_character_id": actor.id,
            "literary_experiment": normalize_writer_experiment({
                "condition": "A_BASELINE",
                "chapter_number": 1,
                "prior_chapter_texts": [],
                "prior_chapter_summaries": [],
                "character_memories": [],
            }),
        },
    )

    with pytest.raises(ValueError, match="LITERARY_EXPERIMENT_AB_REQUIRES_LEGACY_SCENES"):
        WriterPromptBuilder().build(context)


def test_character_voice_profile_changes_writer_context_fingerprint(writer_project, session):
    project, actor, _scene, chapter = writer_project
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    request = {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": actor.id}
    first = WriterContextBuilder().build(session, source, request)
    actor.voice_profile = {"register": "少言，直说结论"}
    second = WriterContextBuilder().build(session, source, request)
    assert first["writer_context_fingerprint"] != second["writer_context_fingerprint"]


def test_context_excludes_scene_summary(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    assert "forbidden summary" not in json.dumps(context, default=str)


def test_context_excludes_scene_intent(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    assert "forbidden intent" not in json.dumps(context, default=str)


def test_grounding_accepts_empty_structured_claims(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    assert WriterGroundingValidator().validate(grounded(context), context)["valid"]


def test_render_creates_validated_draft(writer_project, session):
    chapter = writer_project[3]
    draft = render(session, chapter)
    assert draft.status == WriterDraftStatus.VALIDATED and draft.content == "The hall remains quiet."
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    context = WriterContextBuilder().build(session, source, {"pov_mode": "OBJECTIVE"})
    fingerprint_builder = WriterContextFingerprintBuilder()
    legacy_semantic = {
        "writing_rules": context.get("writing_rules"),
        "author_guidance": context.get("author_guidance"),
        "chapter": context.get("chapter"),
        "formal_history": context.get("formal_history"),
        "pov_subjective_context": context.get("pov_subjective_context"),
        "entity_labels": context.get("entity_labels"),
        "rendering_contract": context.get("rendering_contract"),
        "source_manifest": context.get("source_manifest"),
        "renderable_source_refs": context.get("renderable_source_refs"),
        "planning_task": context.get("planning_task"),
        "fingerprints": context.get("fingerprints"),
    }
    if context.get("character_voice_profiles"):
        legacy_semantic["character_voice_profiles"] = context["character_voice_profiles"]
    if context.get("literary_experiment"):
        legacy_semantic["literary_experiment"] = context["literary_experiment"]
    assert _fp(legacy_semantic, fingerprint_builder.protocol) == context["writer_context_fingerprint"]
    component_key = fingerprint_builder.component_metadata_key
    stored_components = draft.source_manifest[component_key]
    assert draft.writer_context_fingerprint == context["writer_context_fingerprint"]
    assert stored_components == fingerprint_builder.component_fingerprints(context)

    context_with_diagnostics = {
        **context,
        "source_manifest": fingerprint_builder.source_manifest_with_component_fingerprints(
            context["source_manifest"], context,
        ),
    }
    assert fingerprint_builder.build(context_with_diagnostics) == draft.writer_context_fingerprint

    changed_context = {**context, "writing_rules": {**context["writing_rules"], "test_change": True}}
    assert fingerprint_builder.mismatched_components(draft.source_manifest, changed_context) == ["writing_rules"]
    legacy_manifest = {key: value for key, value in draft.source_manifest.items() if key != component_key}
    assert fingerprint_builder.mismatched_components(legacy_manifest, changed_context) == []


def test_render_does_not_mutate_chapter(writer_project, session):
    chapter = writer_project[3]; render(session, chapter)
    assert chapter.content is None and chapter.current_writer_draft_id is None


def test_render_records_fake_provider_metadata(writer_project, session):
    draft = render(session, writer_project[3])
    assert draft.provider == "fake" and draft.model == "fake-writer" and draft.model_request_id == "fake-request"


@pytest.mark.parametrize("reported_model", ["provider-model-v2", None])
def test_render_persists_reported_model_separately_from_requested_model(writer_project, session, reported_model):
    chapter = writer_project[3]

    class Provider:
        name = "openai_compatible"

        def generate(self, _messages, model):
            return ModelResult(
                content=response(scene_ids=chapter.source_scene_ids),
                latency_ms=12,
                request_id="synthetic-request",
                provider=self.name,
                model=model,
                reported_model=reported_model,
            )

    draft = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=Provider(), model="requested-model-v1",
    )
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.project_id == chapter.project_id,
        ExecutionTrace.stage == "WRITER",
        ExecutionTrace.source_type == "CHAPTER_WRITER_DRAFT",
        ExecutionTrace.source_id == draft.id,
    ))

    assert trace is not None and trace.status == "SUCCEEDED"
    assert trace.model == "requested-model-v1" and trace.reported_model == reported_model
    assert trace.provider == "openai_compatible" and trace.request_id == "synthetic-request"


def test_render_client_request_is_idempotent(writer_project, session):
    chapter = writer_project[3]
    first = render(session, chapter, client_request_id="same")
    second = render(session, chapter, client_request_id="same")
    assert first.id == second.id


def test_render_request_mismatch_is_blocked(writer_project, session):
    chapter = writer_project[3]; render(session, chapter, client_request_id="same")
    with pytest.raises(WriterDomainError, match="WRITER_REQUEST_MISMATCH"):
        render(session, chapter, client_request_id="same", config={"temperature": 1})


def test_render_without_key_allocates_versions(writer_project, session):
    chapter = writer_project[3]
    assert (render(session, chapter).version, render(session, chapter).version) == (1, 2)


def test_render_malformed_output_marks_failed(writer_project, session):
    draft = WriterProjectionService().render(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"}, provider=FakeModelProvider("not-json"), model="fake")
    assert draft.status == WriterDraftStatus.FAILED and draft.validation_report["issues"][0]["code"] == "MODEL_OUTPUT_INVALID"


def test_render_repairs_underlength_valid_json_once(writer_project, session):
    from app.writer import WriterWordCounter

    chapter = writer_project[3]
    first = json.loads(response(content="短句。", scene_ids=chapter.source_scene_ids, pov_character_id=None))
    expanded = "大厅静得只剩记录仪的齿轮声。林遥把记录本放在桌边，逐项核对三次读数，再询问方岑每个时间码的来源。"
    second = json.loads(response(content=expanded, scene_ids=chapter.source_scene_ids, pov_character_id=None))
    complete = expanded * 3
    third = json.loads(response(content=complete, scene_ids=chapter.source_scene_ids, pov_character_id=None))
    provider = FakeModelProvider([json.dumps(first, ensure_ascii=False), json.dumps(second, ensure_ascii=False), json.dumps(third, ensure_ascii=False)])

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        {
            "pov_mode": "OBJECTIVE",
            "target_words": 100,
            "min_words": 80,
            "max_words": 150,
            "client_request_id": "writer-underlength-repair-1",
        },
        provider=provider,
        model="fake-writer",
    )

    assert provider.calls == 3
    assert draft.status == WriterDraftStatus.VALIDATED
    assert draft.content == complete
    assert draft.validation_report["length_repair"] == {
        "attempts": 2,
        "initial_length": WriterWordCounter().count("短句。"),
        "final_length": WriterWordCounter().count(complete),
        "minimum_length_met": True,
        "maximum_length_met": True,
    }


def test_render_repairs_overlength_valid_json(writer_project, session):
    from app.writer import WriterWordCounter

    chapter = writer_project[3]
    first = response(content="超" * 170, scene_ids=chapter.source_scene_ids)
    shorter_content = "删减后的正文。" * 18
    shorter = response(content=shorter_content, scene_ids=chapter.source_scene_ids)
    provider = FakeModelProvider([first, shorter])

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        {
            "pov_mode": "OBJECTIVE",
            "target_words": 100,
            "min_words": 80,
            "max_words": 150,
            "client_request_id": "writer-overlength-repair-1",
        },
        provider=provider,
        model="fake-writer",
    )

    assert provider.calls == 2
    assert draft.status == WriterDraftStatus.VALIDATED
    assert WriterWordCounter().count(draft.content) <= 150
    assert draft.validation_report["length_repair"] == {
        "attempts": 1,
        "initial_length": 170,
        "final_length": WriterWordCounter().count(shorter_content),
        "minimum_length_met": True,
        "maximum_length_met": True,
    }


def test_render_keeps_repairing_until_prose_is_inside_both_length_bounds(writer_project, session):
    from app.writer import WriterWordCounter

    chapter = writer_project[3]
    responses = [
        "超" * 170,
        "短" * 60,
        "仍短" * 24,
        "合格" * 48,
    ]
    provider = FakeModelProvider([
        response(content=prose, scene_ids=chapter.source_scene_ids)
        for prose in responses
    ])

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        {
            "pov_mode": "OBJECTIVE",
            "target_words": 100,
            "min_words": 80,
            "max_words": 150,
            "client_request_id": "writer-length-range-repair-1",
        },
        provider=provider,
        model="fake-writer",
    )

    assert provider.calls == 4
    assert draft.status == WriterDraftStatus.VALIDATED
    assert 80 <= WriterWordCounter().count(draft.content) <= 150
    assert draft.validation_report["length_repair"] == {
        "attempts": 3,
        "initial_length": 170,
        "final_length": 96,
        "minimum_length_met": True,
        "maximum_length_met": True,
    }


def test_render_repairs_json_format_after_overlength_correction(writer_project, session):
    from app.writer import WriterWordCounter

    chapter = writer_project[3]
    overlength = response(content="超" * 170, scene_ids=chapter.source_scene_ids)
    corrected_content = "压缩后的完整正文。" * 15
    corrected = response(content=corrected_content, scene_ids=chapter.source_scene_ids)
    provider = FakeModelProvider([overlength, "not json", corrected])

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        {
            "pov_mode": "OBJECTIVE",
            "target_words": 100,
            "min_words": 80,
            "max_words": 150,
            "client_request_id": "writer-overlength-format-repair-1",
        },
        provider=provider,
        model="fake-writer",
    )

    assert provider.calls == 3
    assert draft.status == WriterDraftStatus.VALIDATED
    assert draft.content == corrected_content
    assert WriterWordCounter().count(draft.content) <= 150
    assert "Return exactly one complete JSON object" in provider.messages[2][-1]["content"]


def test_new_request_key_can_retry_a_failed_writer_draft(writer_project, session):
    chapter = writer_project[3]
    failed = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE", "client_request_id": "writer-attempt-1"},
        provider=FakeModelProvider("not-json"), model="fake",
    )
    recovered = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE", "client_request_id": "writer-attempt-2"},
        provider=FakeModelProvider(response(scene_ids=chapter.source_scene_ids)), model="fake",
    )
    assert failed.status == WriterDraftStatus.FAILED
    assert recovered.status == WriterDraftStatus.VALIDATED
    assert recovered.version == failed.version + 1


def test_writer_repairs_one_invalid_structured_response(writer_project, session):
    chapter = writer_project[3]
    provider = FakeModelProvider(["not-json", response(scene_ids=chapter.source_scene_ids)])
    draft = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=provider, model="fake",
    )
    assert draft.status == WriterDraftStatus.VALIDATED
    assert provider.calls == 2


def test_writer_uses_strict_output_contract_repair_after_two_invalid_responses(writer_project, session):
    chapter = writer_project[3]
    provider = FakeModelProvider(["not-json", "still-not-json", response(scene_ids=chapter.source_scene_ids)])

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        {"pov_mode": "OBJECTIVE", "client_request_id": "writer-strict-output-repair"},
        provider=provider,
        model="fake",
    )

    assert draft.status == WriterDraftStatus.VALIDATED
    assert provider.calls == 3
    correction = json.loads(provider.messages[2][-1]["content"])
    assert correction["required_fields"]["source_refs"].startswith("array of objects")


def test_render_provider_failure_marks_failed(writer_project, session):
    provider = FakeModelProvider(error=ModelProviderError(MODEL_TIMEOUT))
    draft = WriterProjectionService().render(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"}, provider=provider, model="fake")
    assert draft.status == WriterDraftStatus.FAILED and draft.validation_report["issues"][0]["code"] == MODEL_TIMEOUT
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.source_type == "CHAPTER_WRITER_DRAFT",
        ExecutionTrace.source_id == draft.id,
    ))
    assert trace is not None and trace.status == "FAILED" and trace.model == "fake"
    assert trace.reported_model is None


def test_render_rejects_grounding_issue(writer_project, session):
    output = response(scene_ids=writer_project[3].source_scene_ids, source_refs=[{"source_type": "SCENE", "source_id": "fabricated"}])
    draft = WriterProjectionService().render(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"}, provider=FakeModelProvider(output), model="fake")
    assert draft.status == WriterDraftStatus.REJECTED


def test_render_preserves_reported_model_when_response_is_blocked(writer_project, session):
    chapter = writer_project[3]
    output = response(scene_ids=chapter.source_scene_ids, source_refs=[{"source_type": "SCENE", "source_id": "fabricated"}])

    class Provider:
        name = "openai_compatible"

        def generate(self, _messages, model):
            return ModelResult(
                content=output,
                latency_ms=12,
                request_id="synthetic-request",
                provider=self.name,
                model=model,
                reported_model="provider-model-v2",
            )

    draft = WriterProjectionService().render(
        session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=Provider(), model="requested-model-v1",
    )
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.project_id == chapter.project_id,
        ExecutionTrace.source_type == "CHAPTER_WRITER_DRAFT",
        ExecutionTrace.source_id == draft.id,
    ))

    assert draft.status == WriterDraftStatus.REJECTED
    assert trace is not None and trace.status == "BLOCKED"
    assert trace.model == "requested-model-v1" and trace.reported_model == "provider-model-v2"


def test_writer_grounding_uses_locked_pov_id_from_safe_rendering_contract():
    from app.writer import WriterGroundingValidator

    context = {
        "pov_character_id": None,
        "rendering_contract": {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": "character-lin"},
        "source_manifest": {"scenes": [{"scene_id": "scene-1", "participants": ["character-lin"]}]},
        "renderable_source_refs": [{"source_type": "SCENE", "source_id": "scene-1"}],
    }
    output = {
        "chapter_title": "回声",
        "prose": "林岚听见墙后的回声。",
        "scene_coverage": ["scene-1"],
        "source_refs": [{"source_type": "SCENE", "source_id": "scene-1"}],
        "pov_character_id": "character-lin",
    }

    report = WriterGroundingValidator().validate(output, context)

    assert report["valid"]
    assert "WRITER_POV_MISMATCH" not in {item["code"] for item in report["issues"]}


def test_min_word_count_rejects_short_draft(writer_project, session):
    project, _, _, chapter = writer_project; project.min_chapter_words = 10; session.flush()
    assert render(session, chapter).status == WriterDraftStatus.REJECTED


def test_max_word_count_rejects_long_draft(writer_project, session):
    project, _, _, chapter = writer_project; project.max_chapter_words = 1; session.flush()
    assert render(session, chapter).status == WriterDraftStatus.REJECTED


def test_adopt_updates_chapter_atomically(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter)
    WriterProjectionService().adopt(session, draft.id)
    assert chapter.current_writer_draft_id == draft.id and chapter.content == draft.content and chapter.word_count == draft.word_count


def test_auto_adoption_does_not_treat_writer_self_report_as_forbidden_event_evidence(writer_project, session):
    from app.auto_director import AutoDirectorAdoptionService
    from app.quality import QualityGateService

    chapter = writer_project[3]
    draft = render(session, chapter)
    draft.validation_report["task_forbidden_hits"] = ["模型自报发现了禁止事件"]
    draft.validation_report["forbidden_event_check"] = {"forbidden_events": ["旧版自报命中"]}
    assessment = QualityGateService().assess(
        session,
        chapter.id,
        {"config": {"require_critic": False}},
        draft=draft,
        require_current=False,
    )

    assert assessment.status.value == "PASS"
    AutoDirectorAdoptionService().adopt(session, draft, assessment)


def test_adopt_keeps_chapter_draft_status(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter); WriterProjectionService().adopt(session, draft.id)
    assert chapter.status == "DRAFT"


def test_adopt_keeps_quality_report(writer_project, session):
    chapter = writer_project[3]; chapter.quality_report = {"legacy": True}; draft = render(session, chapter); WriterProjectionService().adopt(session, draft.id)
    assert chapter.quality_report == {"legacy": True}


def test_adopt_rejects_failed_draft(writer_project, session):
    draft = WriterProjectionService().render(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"}, provider=FakeModelProvider("bad"), model="fake")
    with pytest.raises(WriterDomainError, match="WRITER_DRAFT_NOT_VALIDATED"):
        WriterProjectionService().adopt(session, draft.id)


def test_untracked_chapter_content_requires_force(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter); chapter.content = "old untracked"; session.flush()
    with pytest.raises(WriterDomainError, match="CHAPTER_CONTENT_UNTRACKED"):
        WriterProjectionService().adopt(session, draft.id)


def test_force_replaces_untracked_content(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter); chapter.content = "old untracked"; session.flush()
    WriterProjectionService().adopt(session, draft.id, force_replace_untracked=True)
    assert chapter.content == draft.content


def test_second_adoption_supersedes_prior(writer_project, session):
    chapter = writer_project[3]; first = render(session, chapter); WriterProjectionService().adopt(session, first.id)
    second = render(session, chapter); WriterProjectionService().adopt(session, second.id)
    assert first.status == WriterDraftStatus.SUPERSEDED and second.status == WriterDraftStatus.ADOPTED


def test_projection_audit_accepts_tracked_chapter(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter); WriterProjectionService().adopt(session, draft.id)
    assert WriterProjectionAudit().audit(session, chapter.id)["valid"]


def test_projection_audit_accepts_untracked_empty_chapter(writer_project, session):
    assert WriterProjectionAudit().audit(session, writer_project[3].id) == {"valid": True, "tracked": False}


def test_projection_audit_detects_content_tamper(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter); WriterProjectionService().adopt(session, draft.id); chapter.content = "tampered"; session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_PROJECTION_INVALID"):
        WriterProjectionAudit().audit(session, chapter.id)


def test_writer_draft_version_unique(writer_project, session):
    first = render(session, writer_project[3])
    duplicate = ChapterWriterDraft(**{column.name: getattr(first, column.name) for column in first.__table__.columns if column.name not in {"id", "created_at"}})
    duplicate.client_request_id = None; session.add(duplicate)
    with pytest.raises(IntegrityError): session.flush()


def test_writer_preview_is_read_only(writer_project, session):
    before = session.scalar(select(func.count(ChapterWriterDraft.id)))
    WriterProjectionService().preview(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"})
    assert session.scalar(select(func.count(ChapterWriterDraft.id))) == before


def test_api_lists_and_reads_drafts(writer_project, session, monkeypatch):
    project, _, _, chapter = writer_project; draft = render(session, chapter); session.commit()
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    client = TestClient(app)
    assert client.get(f"/projects/{project.id}/chapters/{chapter.id}/writer/drafts").status_code == 200
    assert client.get(f"/projects/{project.id}/writer-drafts/{draft.id}").json()["content"] == draft.content


def test_api_cross_project_draft_is_404(writer_project, session, monkeypatch):
    project, _, _, chapter = writer_project; draft = render(session, chapter); other = Project(name="Other"); session.add(other); session.commit()
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    assert TestClient(app).get(f"/projects/{other.id}/writer-drafts/{draft.id}").status_code == 404


def test_grounding_requires_exact_scene_coverage(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    report = WriterGroundingValidator().validate(grounded(context, scene_coverage=[]), context)
    assert report["issues"][0]["code"] == "WRITER_SCENE_COVERAGE_INVALID"


def test_grounding_accepts_manifest_scene_ref(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    output = grounded(context, source_refs=[{"source_type": "SCENE", "source_id": writer_project[2].id}])
    assert WriterGroundingValidator().validate(output, context)["valid"]


def test_grounding_rejects_foreign_source_ref(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE"})
    output = grounded(context, source_refs=[{"source_type": "SCENE", "source_id": "foreign"}])
    assert WriterGroundingValidator().validate(output, context)["issues"][0]["code"] == "WRITER_SOURCE_REF_INVALID"


def test_grounding_rejects_pov_mismatch(writer_project, session):
    actor = writer_project[1]
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": actor.id})
    assert WriterGroundingValidator().validate(grounded(context, pov_character_id=None), context)["issues"][0]["code"] == "WRITER_POV_MISMATCH"


def test_parser_accepts_single_bare_json_object():
    raw = response(scene_ids=["scene"])
    assert WriterProjectionService._parse(raw)["prose"] == "The hall remains quiet."


def test_parser_accepts_single_markdown_json_wrapper():
    raw = response(scene_ids=["scene"])
    parsed = WriterProjectionService._parse(f"```json\n{raw}\n```")
    assert parsed["prose"] == "The hall remains quiet."


def test_parser_accepts_single_json_object_with_provider_preamble():
    raw = response(scene_ids=["scene"])
    parsed = WriterProjectionService._parse(f"Here is the chapter JSON:\n{raw}\nDone.")
    assert parsed["prose"] == "The hall remains quiet."


@pytest.mark.parametrize(
    "prefix,suffix",
    [("[", "]"), ('{"wrapper": ', "")],
    ids=["top-level-array", "unclosed-outer-object"],
)
def test_parser_rejects_non_object_or_incomplete_json_envelopes(prefix, suffix):
    raw = response(scene_ids=["scene"])
    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse(f"{prefix}{raw}{suffix}")


def test_parser_rejects_multiple_json_objects():
    raw = response(scene_ids=["scene"])
    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse(f"{raw}\n{raw}")


def test_parser_rejects_duplicate_object_keys():
    raw = response(scene_ids=["scene"]).replace(
        '"prose": "The hall remains quiet."',
        '"prose": "BAD VERSION", "prose": "The hall remains quiet."',
        1,
    )

    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse(raw)


def test_parser_rejects_unclosed_markdown_wrapper():
    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse("```json\n{}")


def test_parser_rejects_extra_server_fields():
    raw = response(scene_ids=["scene"])
    value = json.loads(raw); value["status"] = "VALIDATED"; value["events"] = [{"event_id": "scene-event"}]
    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse(json.dumps(value))


def test_parser_rejects_empty_prose():
    with pytest.raises(ValueError, match="WRITER_OUTPUT_INVALID"):
        WriterProjectionService._parse(response(content="", scene_ids=["scene"]))


def test_parser_rejects_whitespace_only_prose():
    with pytest.raises(ValueError, match="WRITER_OUTPUT_INVALID"):
        WriterProjectionService._parse(response(content="  \n\t ", scene_ids=["scene"]))


def test_parser_rejects_control_or_format_only_prose_and_preserves_unicode_text():
    for invisible in ("\u200b", "\ufeff", "\x00"):
        with pytest.raises(ValueError, match="WRITER_OUTPUT_INVALID"):
            WriterProjectionService._parse(response(content=invisible, scene_ids=["scene"]))

    prose = "潮汐🌊，Lin 的记录。\u200b"
    parsed = WriterProjectionService._parse(response(content=prose, scene_ids=["scene"]))
    assert parsed["prose"] == prose


def test_parser_rejects_mark_only_prose_and_preserves_combining_marks_in_text():
    with pytest.raises(ValueError, match="WRITER_OUTPUT_INVALID"):
        WriterProjectionService._parse(response(content="\u0301", scene_ids=["scene"]))

    prose = "潮汐 A\u0301 🌊"
    parsed = WriterProjectionService._parse(response(content=prose, scene_ids=["scene"]))
    assert parsed["prose"] == prose


def test_parser_rejects_missing_required_output_fields():
    value = json.loads(response(scene_ids=["scene"]))
    del value["scene_coverage"]
    with pytest.raises(ValueError, match="MODEL_OUTPUT_INVALID"):
        WriterProjectionService._parse(json.dumps(value))


def test_prompt_labels_fact_and_subjective_authority(writer_project, session):
    context = WriterContextBuilder().build(session, WriterChapterSourceBuilder().build(session, writer_project[3].id), {"pov_mode": "OBJECTIVE", "target_words": 3000, "min_words": 2500, "max_words": 3500})
    messages = WriterPromptBuilder().build(context)
    system = messages[0]["content"]
    output_contract = json.loads(messages[1]["content"])["output_contract"]
    assert "FORMAL_HISTORY" in system and "SUBJECTIVE_POV" in system and "prose renderer" in system
    assert "Do not rename fields" in system
    assert "Do not reuse the same short speech attribution" in system
    assert output_contract["scene_coverage"]["type"] == "array<string>"
    assert output_contract["scene_coverage"]["required_exact_ordered_values"] == [
        item["scene_id"] for item in context["source_manifest"]["scenes"]
    ]
    assert "array<{source_type: string, source_id: string}>" in output_contract["source_refs"]
    assert output_contract["task_coverage"].startswith("array<string>")
    assert output_contract["prose"]["minimum_chinese_character_count"] == 2500
    assert output_contract["prose"]["target_chinese_character_count"] == 3000
    assert output_contract["prose"]["maximum_chinese_character_count"] == 3500
    assert "complete, developed novel scene" in system


def test_adopt_retry_is_idempotent(writer_project, session):
    chapter = writer_project[3]; draft = render(session, chapter)
    first = WriterProjectionService().adopt(session, draft.id)
    second = WriterProjectionService().adopt(session, draft.id)
    assert first.id == second.id and second.current_writer_draft_id == draft.id


def test_writing_bible_change_marks_unadopted_draft_stale(writer_project, session):
    project, _, _, chapter = writer_project
    first = WritingBible(project_id=project.id, version=1, active=True, rules={"tone": "plain"}); session.add(first); session.flush()
    draft = render(session, chapter)
    first.active = False; session.add(WritingBible(project_id=project.id, version=2, active=True, rules={"tone": "lyrical"})); session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_STYLE_SOURCE_CHANGED"):
        WriterProjectionService().adopt(session, draft.id)
    assert draft.status == WriterDraftStatus.STALE


def test_preview_contains_no_full_context_or_prose(writer_project, session):
    preview = WriterProjectionService().preview(session, writer_project[3].id, {"pov_mode": "OBJECTIVE"})
    encoded = json.dumps(preview)
    assert "formal_history" not in preview and "forbidden summary" not in encoded and "forbidden intent" not in encoded


def test_idempotency_key_alias_returns_same_draft(writer_project, session):
    chapter = writer_project[3]
    first = render(session, chapter, idempotency_key="alias")
    second = render(session, chapter, idempotency_key="alias")
    assert first.id == second.id and first.client_request_id == "alias"


def test_render_api_uses_existing_routed_provider_and_does_not_adopt(writer_project, session, monkeypatch):
    project, _, _, chapter = writer_project
    provider = FakeModelProvider(response(scene_ids=chapter.source_scene_ids))
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    monkeypatch.setattr(api, "get_model_provider", lambda *args, **kwargs: provider)
    result = TestClient(app).post(f"/projects/{project.id}/chapters/{chapter.id}/writer/render", json={"pov_mode": "OBJECTIVE", "idempotency_key": "api-render"})
    assert result.status_code == 200 and result.json()["prose"] == "The hall remains quiet."
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        current = fresh.get(Chapter, chapter.id)
        assert current.content is None and current.current_writer_draft_id is None


def test_nested_adopt_api_is_explicit(writer_project, session, monkeypatch):
    project, _, _, chapter = writer_project; draft = render(session, chapter); session.commit()
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    result = TestClient(app).post(f"/projects/{project.id}/chapters/{chapter.id}/writer/drafts/{draft.id}/adopt", json={})
    assert result.status_code == 200 and result.json()["current_writer_draft_id"] == draft.id


def visibility_scene():
    turns = []
    resolutions = []
    for index, (visibility, actor, recipients) in enumerate((
        ("PUBLIC", "A", []), ("TARGETED", "A", ["B"]),
        ("PRIVATE", "A", []), ("COVERT", "A", []),
    ), 1):
        turn_id = f"turn-{index}"
        turns.append({"id": turn_id, "visibility": visibility, "actor_character_id": actor, "recipient_character_ids": recipients, "observable_action": visibility, "spoken_content": None, "decision": None})
        resolutions.append({"id": f"resolution-{index}", "turn_id": turn_id, "actor_character_id": actor, "recipient_character_ids": recipients, "actor_observation": f"actor-{visibility}", "public_observation": f"public-{visibility}", "objective_facts": [{"secret": visibility}]})
    return [{"scene_id": "scene", "participants": ["A", "B", "C"], "turns": turns, "resolutions": resolutions, "state_delta_items": [{"id": "delta", "target_type": "CHARACTER", "target_id": "C", "after_value": "terrified"}], "state_changes": [{"id": "event", "target_type": "WORLD_ENTITY", "target_id": "vault", "after_value": "Secret Vault"}]}]


@pytest.mark.parametrize(("mode", "pov", "expected"), [
    (WriterPOVMode.OBJECTIVE, None, ["turn-1"]),
    (WriterPOVMode.THIRD_PERSON_LIMITED, "B", ["turn-1", "turn-2"]),
    (WriterPOVMode.THIRD_PERSON_LIMITED, "C", ["turn-1"]),
    (WriterPOVMode.FIRST_PERSON, "A", ["turn-1", "turn-2", "turn-3", "turn-4"]),
])
def test_visibility_projector_observation_matrix(mode, pov, expected):
    rows = WriterVisibilityProjector().project(visibility_scene(), mode, pov)
    assert [item["id"] for item in rows[0]["turns"]] == expected


def test_public_resolution_does_not_require_recipient():
    rows = WriterVisibilityProjector().project(visibility_scene(), WriterPOVMode.THIRD_PERSON_LIMITED, "C")
    assert rows[0]["resolutions"][0]["public_observation"] == "public-PUBLIC"
    assert rows[0]["resolutions"][0]["actor_observation"] is None


def test_hidden_action_public_consequence_is_renderable_without_hidden_turn():
    source = visibility_scene()[0]
    source["participants"] = ["A", "B"]
    source["turns"] = [source["turns"][3]]
    source["resolutions"] = [source["resolutions"][3]]
    rows = WriterVisibilityProjector().project([source], WriterPOVMode.THIRD_PERSON_LIMITED, "B")
    by_id = {item["id"]: item for item in rows[0]["resolutions"]}
    assert "turn-4" not in {item["id"] for item in rows[0]["turns"]}
    assert by_id["resolution-4"]["public_observation"] == "public-COVERT"
    assert by_id["resolution-4"]["renderable"] is True
    assert "turn_id" not in by_id["resolution-4"] and "actor_character_id" not in by_id["resolution-4"]
    assert "A" not in rows[0]["participants"]


def test_targeted_foreign_action_public_consequence_is_renderable():
    source = visibility_scene()[0]
    source["participants"] = ["A", "B", "C"]
    source["turns"] = [source["turns"][1]]
    source["resolutions"] = [source["resolutions"][1]]
    rows = WriterVisibilityProjector().project([source], WriterPOVMode.THIRD_PERSON_LIMITED, "C")
    by_id = {item["id"]: item for item in rows[0]["resolutions"]}
    assert "turn-2" not in {item["id"] for item in rows[0]["turns"]}
    assert by_id["resolution-2"]["public_observation"] == "public-TARGETED"
    assert "turn_id" not in by_id["resolution-2"] and "actor_character_id" not in by_id["resolution-2"]


def test_hidden_turn_ref_blocked_but_public_resolution_ref_allowed():
    source = visibility_scene()[0]
    source["participants"] = ["A", "B"]
    source["turns"] = [source["turns"][3]]
    source["resolutions"] = [source["resolutions"][3]]
    rows = WriterVisibilityProjector().project([source], WriterPOVMode.THIRD_PERSON_LIMITED, "B")
    refs = WriterContextBuilder._source_refs(rows, [])
    ref_set = {(item["source_type"], item["source_id"]) for item in refs}
    assert ("WORLD_RESOLUTION", "resolution-4") in ref_set
    assert ("TURN", "turn-4") not in ref_set


def test_limited_projection_excludes_raw_world_truth_and_refs(writer_project, session):
    source = WriterChapterSourceBuilder().build(session, writer_project[3].id)
    source["scenes"][0]["state_delta_items"] = [{"id": "delta", "target_type": "CHARACTER", "target_id": "hidden", "after_value": "terrified"}]
    source["scenes"][0]["state_changes"] = [{"id": "event", "target_type": "WORLD_ENTITY", "target_id": "vault", "after_value": "Secret Vault"}]
    context = WriterContextBuilder().build(session, source, {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": writer_project[1].id})
    encoded = json.dumps(context, default=str)
    assert "terrified" not in encoded and "Secret Vault" not in encoded
    assert not {"delta", "event"} & {item["source_id"] for item in context["renderable_source_refs"]}


def test_omniscient_projection_also_excludes_raw_world_truth():
    rows = WriterVisibilityProjector().project(visibility_scene(), WriterPOVMode.THIRD_PERSON_OMNISCIENT, None)
    encoded = json.dumps(rows)
    assert "terrified" not in encoded and "Secret Vault" not in encoded


def test_writer_config_validation(writer_project):
    project = writer_project[0]
    with pytest.raises(WriterDomainError, match="INVALID_WRITER_CONFIG"):
        WriterRenderConfigResolver().resolve(project, {"min_words": 10, "max_words": 5})
    with pytest.raises(WriterDomainError, match="INVALID_WRITER_CONFIG"):
        WriterRenderConfigResolver().resolve(project, {"target_words": 0})


def test_same_rules_new_bible_version_stales_draft(writer_project, session):
    project, _, _, chapter = writer_project
    first = WritingBible(project_id=project.id, version=1, active=True, rules={"tone": "plain"}); session.add(first); session.flush()
    draft = render(session, chapter)
    first.active = False; session.add(WritingBible(project_id=project.id, version=2, active=True, rules={"tone": "plain"})); session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_STYLE_SOURCE_CHANGED"):
        WriterProjectionService().adopt(session, draft.id)
    assert draft.status == WriterDraftStatus.STALE


def test_default_config_change_stales_but_explicit_override_does_not(writer_project, session):
    project, _, _, chapter = writer_project
    draft = render(session, chapter, target_words=2000)
    project.target_chapter_words = 4000; session.flush()
    WriterProjectionService().adopt(session, draft.id)
    assert draft.status == WriterDraftStatus.ADOPTED


def test_default_config_change_stales_default_draft(writer_project, session):
    project, _, _, chapter = writer_project
    draft = render(session, chapter)
    project.target_chapter_words = 4000; session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_STYLE_SOURCE_CHANGED"):
        WriterProjectionService().adopt(session, draft.id)
    assert draft.status == WriterDraftStatus.STALE


def test_preview_and_render_prompt_fingerprint_match(writer_project, session):
    chapter = writer_project[3]
    preview = WriterProjectionService().preview(session, chapter.id, {"pov_mode": "OBJECTIVE"})
    draft = render(session, chapter)
    assert preview["prompt_fingerprint"] == draft.prompt_fingerprint


def test_author_guidance_is_preserved_in_writer_and_quality_context(writer_project, session):
    from app.quality import QualityContextBuilder

    chapter = writer_project[3]
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    guidance = "尚未获事实确认的字段保持未知，只扩展已记录场景中的可观察细节。"
    request = {"pov_mode": "OBJECTIVE", "author_guidance": guidance}
    context = WriterContextBuilder().build(session, source, request)
    prompt = WriterPromptBuilder().build(context)
    payload = json.loads(prompt[1]["content"])

    assert context["author_guidance"] == guidance
    assert context["source_manifest"]["author_guidance"] == guidance
    assert payload["context"]["author_guidance"] == guidance
    assert "AUTHOR_GUIDANCE" in prompt[0]["content"]

    draft = WriterProjectionService().render(
        session,
        chapter.id,
        request,
        provider=FakeModelProvider(response(scene_ids=chapter.source_scene_ids)),
        model="fake-writer",
    )
    restored_request = QualityContextBuilder.writer_request(draft)
    restored_context = WriterContextBuilder().build(session, source, restored_request)

    assert restored_request["author_guidance"] == guidance
    assert restored_context["author_guidance"] == guidance
    assert restored_context["writer_context_fingerprint"] == draft.writer_context_fingerprint


def test_writer_prompt_does_not_duplicate_formal_scenes_in_source_manifest(writer_project, session):
    chapter = writer_project[3]
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    context = WriterContextBuilder().build(session, source, {"pov_mode": "OBJECTIVE"})
    messages = WriterPromptBuilder().build(context)
    prompt_context = json.loads(messages[1]["content"])["context"]

    assert "scenes" in prompt_context["formal_history"]
    assert [scene["scene_id"] for scene in prompt_context["source_manifest"]["scenes"]] == source["source_scene_ids"]
    assert all(set(scene).issubset({"ordinal", "scene_id", "location", "participants"}) for scene in prompt_context["source_manifest"]["scenes"])
    assert context["source_manifest"]["scenes"]


def test_writer_prompt_keeps_chinese_unicode_unescaped(writer_project, session):
    chapter = writer_project[3]
    context = WriterContextBuilder().build(
        session,
        WriterChapterSourceBuilder().build(session, chapter.id),
        {"pov_mode": "OBJECTIVE"},
    )
    context["planning_task"] = {"objective": "中文提示"}

    prompt = WriterPromptBuilder().build(context)[1]["content"]

    assert "中文提示" in prompt
    assert "\\u4e2d\\u6587" not in prompt
    assert json.loads(prompt)["context"]["formal_history"]["scenes"]


def test_subjective_memory_is_conservatively_redacted_when_secret_exists(writer_project, session):
    project, actor, scene, chapter = writer_project
    from app.models import CanonFact, CharacterMemory
    secret = CanonFact(project_id=project.id, fact_type="SECRET_CANON", proposition="宁墨的父亲没有死")
    memory = CharacterMemory(character_id=actor.id, content="那具尸体可能根本不是父亲", confidence=0.8, importance=0.7)
    session.add_all([secret, memory]); session.flush()
    source = WriterChapterSourceBuilder().build(session, chapter.id)
    source["scenes"][0]["turns"] = [{"id": "memory-turn", "visibility": "PRIVATE", "actor_character_id": actor.id, "recipient_character_ids": [], "observable_action": None, "spoken_content": None, "decision": {"id": "missing-decision", "character_id": actor.id, "chosen_action": "remember", "memory_refs": [memory.id], "knowledge_used": []}}]
    context = WriterContextBuilder().build(session, source, {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": actor.id})
    encoded = json.dumps(context)
    assert memory.content not in encoded
    assert any(item["id"] == memory.id and item["content_redacted"] for row in context["pov_subjective_context"] for item in row["memories"])


def test_writer_pov_reads_only_prior_chapter_branch_cognition(formal_writer_project, session):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.models import AutoDirectorRun

    values = formal_writer_project
    project, actor, scene, chapter = (values[key] for key in ("project", "actor", "scene", "chapter"))
    decision = values["decision"]
    knowledge_id = "staged-knowledge-prior"
    memory_id = "staged-memory-prior"
    decision.knowledge_used = [{
        "knowledge_id": knowledge_id,
        "proposition": "ENTITY door: opened = true",
        "accepted_statuses": ["KNOWN"],
    }, {
        "knowledge_id": "staged-knowledge-current",
        "proposition": "ENTITY hall: window = broken",
        "accepted_statuses": ["KNOWN"],
    }, {
        "knowledge_id": "staged-knowledge-other-character",
        "proposition": "ENTITY key: belongs_to = hidden actor",
        "accepted_statuses": ["KNOWN"],
    }, {
        "knowledge_id": "staged-knowledge-future",
        "proposition": "ENTITY vault: contains = letter",
        "accepted_statuses": ["KNOWN"],
    }]
    decision.memory_refs = [
        memory_id,
        {"memory_id": "staged-memory-current"},
        {"memory_id": "staged-memory-future"},
    ]
    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key=f"writer-branch-cognition-{project.id}",
        run_mode="AUTHOR_GUIDED_VOLUME",
    )
    session.add(run)
    session.flush()
    branch_service = ChapterWorldBranchService()
    branch = branch_service.get_or_create(
        session,
        project.id,
        run.id,
        chapter.number,
        history_fingerprint=DirectorContextBuilder().build(session, project.id)["current_history_fingerprint"],
    )
    prior_scene_id = "staged-prior-scene"
    future_scene_id = "staged-future-scene"
    branch_service.stage_cognition(
        branch,
        prior_scene_id,
        [{
            "id": knowledge_id,
            "character_id": actor.id,
            "proposition": "ENTITY door: opened = true",
            "status": "KNOWN",
            "confidence": 1.0,
        }, {
            "id": "staged-knowledge-other-character",
            "character_id": values["hidden_actor"].id,
            "proposition": "ENTITY key: belongs_to = hidden actor",
            "status": "KNOWN",
            "confidence": 1.0,
        }],
        [{
            "id": memory_id,
            "character_id": actor.id,
            "content": "The door opened when she pressed the brass latch.",
            "confidence": 1.0,
        }],
    )
    branch_service.stage_cognition(
        branch,
        future_scene_id,
        [{
            "id": "staged-knowledge-future",
            "character_id": actor.id,
            "proposition": "ENTITY vault: contains = letter",
            "status": "KNOWN",
            "confidence": 1.0,
        }],
        [{
            "id": "staged-memory-future",
            "character_id": actor.id,
            "content": "A memory from a later chapter scene.",
            "confidence": 1.0,
        }],
    )
    branch_service.stage_cognition(
        branch,
        scene.id,
        [{
            "id": "staged-knowledge-current",
            "character_id": actor.id,
            "proposition": "ENTITY hall: window = broken",
            "status": "KNOWN",
            "confidence": 1.0,
        }],
        [{
            "id": "staged-memory-current",
            "character_id": actor.id,
            "content": "A memory created at the end of this scene.",
            "confidence": 1.0,
        }],
    )
    branch.scene_ids = [prior_scene_id, scene.id, future_scene_id]
    branch.current_fingerprint = branch_service.fingerprint(branch)
    branch_service.activate(session, branch)
    session.flush()

    source = WriterChapterSourceBuilder().build(session, chapter.id)
    context = WriterContextBuilder().build(
        session,
        source,
        {"pov_mode": "THIRD_PERSON_LIMITED", "pov_character_id": actor.id},
    )

    subjective = context["pov_subjective_context"][0]
    assert subjective["knowledge"] == [{
        "id": knowledge_id,
        "proposition": "ENTITY door: opened = true",
        "status": "KNOWN",
        "confidence": 1.0,
    }]
    assert subjective["memories"][0]["id"] == memory_id
    assert subjective["memories"][0]["content"] == "The door opened when she pressed the brass latch."
    assert {
        ("CHARACTER_KNOWLEDGE", knowledge_id),
        ("CHARACTER_MEMORY", memory_id),
    } <= {
        (item["source_type"], item["source_id"])
        for item in context["renderable_source_refs"]
    }
    assert {
        item["source_id"] for item in context["renderable_source_refs"]
        if item["source_type"] in {"CHARACTER_KNOWLEDGE", "CHARACTER_MEMORY"}
    } == {knowledge_id, memory_id}
    assert "ENTITY vault: contains = letter" not in json.dumps(context, ensure_ascii=False)


def test_adopt_title_policy(writer_project, session):
    chapter = writer_project[3]; chapter.title = "Existing"
    first = render(session, chapter); WriterProjectionService().adopt(session, first.id)
    assert chapter.title == "Existing"
    second = render(session, chapter); WriterProjectionService().adopt(session, second.id, replace_title=True)
    assert chapter.title == "Quiet"


def test_adopt_uses_candidate_title_when_missing(writer_project, session):
    chapter = writer_project[3]; chapter.title = None
    draft = render(session, chapter); WriterProjectionService().adopt(session, draft.id)
    assert chapter.title == "Quiet"


def test_adopt_failure_rolls_back_in_fresh_session(writer_project, session):
    _, _, _, chapter = writer_project
    draft = render(session, chapter); session.commit()
    service = WriterProjectionService(failure_injector=lambda stage: (_ for _ in ()).throw(RuntimeError(stage)))
    with pytest.raises(RuntimeError, match="AFTER_CHAPTER_CONTENT_BEFORE_DRAFT_FINALIZATION"):
        service.adopt(session, draft.id)
    session.rollback()
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        saved_chapter = fresh.get(Chapter, chapter.id)
        saved_draft = fresh.get(ChapterWriterDraft, draft.id)
        assert saved_chapter.content is None and saved_chapter.current_writer_draft_id is None
        assert saved_draft.status == WriterDraftStatus.VALIDATED


def test_formal_execution_lineage_is_writer_source(formal_writer_project, session):
    chapter = formal_writer_project["chapter"]
    source = WriterChapterSourceBuilder().build(session, chapter.id, run_audit=False)
    row = source["scenes"][0]
    assert row["legacy_source"] is False and row["binding_id"] and row["performance_id"]
    assert row["turns"][0]["spoken_content"] == "I look around."
    assert row["checkpoint_id"] and row["state_changes"][0]["path"] == "/profile/opened"


def test_formal_render_e2e_and_hidden_source_ref_rejection(formal_writer_project, session, monkeypatch):
    chapter = formal_writer_project["chapter"]
    monkeypatch.setattr("app.writer.NarrativeStructureAudit.audit", lambda *args: None)
    provider = FakeModelProvider(response(scene_ids=[formal_writer_project["scene"].id], source_refs=[{"source_type": "TURN", "source_id": formal_writer_project["hidden_turn"].id}]))
    draft = WriterProjectionService().render(session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=provider, model="fake-writer")
    assert draft.status == WriterDraftStatus.REJECTED
    assert draft.validation_report["issues"][0]["code"] == "WRITER_SOURCE_REF_INVALID"


def test_formal_render_prompt_contains_public_outcome_but_not_hidden_action(formal_writer_project, session, monkeypatch):
    chapter = formal_writer_project["chapter"]
    monkeypatch.setattr("app.writer.NarrativeStructureAudit.audit", lambda *args: None)
    provider = FakeModelProvider(response(scene_ids=[formal_writer_project["scene"].id], source_refs=[{"source_type": "WORLD_RESOLUTION", "source_id": formal_writer_project["hidden_resolution"].id}]))
    draft = WriterProjectionService().render(session, chapter.id, {"pov_mode": "OBJECTIVE"}, provider=provider, model="fake-writer")
    prompt = json.dumps(provider.messages)
    assert draft.status == WriterDraftStatus.VALIDATED
    assert "The glass shatters." in prompt
    assert "before_value" not in prompt and "after_value" not in prompt
    assert formal_writer_project["hidden_resolution"].id in prompt
    assert formal_writer_project["hidden_turn"].id not in prompt
    assert formal_writer_project["hidden_actor"].id not in prompt
    assert formal_writer_project["hidden_target"].id not in prompt
    assert formal_writer_project["hidden_actor"].name not in prompt
    assert formal_writer_project["hidden_target"].name not in prompt
