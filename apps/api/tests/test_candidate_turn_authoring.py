from __future__ import annotations

import copy
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api
from app.chapter_world_branch import ChapterWorldBranchService
from app.db import Base
from app.director import DirectorContextBuilder
from app.main import app
from app.models import (
    ActionVisibility,
    AutoDirectorRun,
    AutoDirectorRunStatus,
    Chapter,
    ChapterStructureStatus,
    ChapterWorldBranch,
    ChapterWorldBranchStatus,
    CharacterDecision,
    CharacterDecisionStatus,
    CharacterDecisionType,
    PerformanceMode,
    PerformanceStatus,
    ProposalStatus,
    ResolutionOutcome,
    ResolutionStatus,
    ResolverMode,
    Scene,
    SceneExecutionBinding,
    ScenePerformance,
    ScenePerformanceTurn,
    SceneStatus,
    WorldResolution,
)
from app.performance import PerformanceCharacterContextBuilder
from app.writer import WriterChapterSourceBuilder
from test_character_mind import seed


@pytest.fixture()
def session():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)() as db:
        yield db
    engine.dispose()


def client_for(session, monkeypatch):
    monkeypatch.setattr(
        api,
        "SessionLocal",
        sessionmaker(bind=session.bind, autoflush=False, expire_on_commit=False),
    )
    return TestClient(app)


def chapter_branch_setup(session, monkeypatch, *, additional_turns=0):
    project, location, actor, other, _outsider, proposal = seed(session)
    proposal.status = ProposalStatus.APPROVED
    proposal.participants = [actor.id, other.id]
    proposal.entry_state = {"visible_context": {}}
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]

    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key=f"candidate-edit-{uuid.uuid4()}",
        status=AutoDirectorRunStatus.PAUSED,
    )
    session.add(run)
    session.flush()
    branch = ChapterWorldBranch(
        project_id=project.id,
        run_id=run.id,
        chapter_number=6,
        status=ChapterWorldBranchStatus.OPEN,
        base_world_fingerprint="test-world-base",
        base_history_fingerprint="test-history-base",
        current_fingerprint="pending",
    )
    session.add(branch)
    session.flush()
    chapter = Chapter(
        project_id=project.id,
        number=6,
        active=False,
        structure_status=ChapterStructureStatus.PROVISIONAL,
        pending_world_branch_id=branch.id,
        world_branch_id=branch.id,
    )
    session.add(chapter)
    session.flush()
    branch.chapter_id = chapter.id

    performance = ScenePerformance(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        take_number=1,
        proposal_context_fingerprint=proposal.context_fingerprint,
        mode=PerformanceMode.HEURISTIC,
        status=PerformanceStatus.COMPLETED,
        participant_order=[actor.id, other.id],
        active_participant_ids=[actor.id, other.id],
        max_turns=2,
        turn_count=1,
    )
    session.add(performance)
    session.flush()
    context = PerformanceCharacterContextBuilder().build(
        session, project.id, actor.id, proposal, performance.id, [],
    )
    decision = CharacterDecision(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        character_id=actor.id,
        context_fingerprint=context["fingerprint"],
        decision_type=CharacterDecisionType.OBSERVE,
        intent="compare currently visible entries",
        chosen_action="inspect the visible entries",
        motivation="verify the current record",
        target_character_id=None,
        target_entity_id=None,
        goal_refs=[],
        knowledge_used=[],
        memory_refs=[],
        ability_refs=[],
        inventory_refs=[],
        relationship_factors={},
        perceived_risk=None,
        accepted_cost=None,
        expected_personal_result=None,
        uncertainties=["the requested record may not be available"],
        refused_options=[],
        boundary_override_reason=None,
        decision_summary="check the information already visible",
        status=CharacterDecisionStatus.VALID,
    )
    session.add(decision)
    session.flush()
    request = {
        "kind": "INSPECT",
        "description": "inspect the visible record",
        "target_entity_id": location.id,
        "target_character_id": None,
    }
    turn = ScenePerformanceTurn(
        project_id=project.id,
        performance_id=performance.id,
        sequence=1,
        actor_character_id=actor.id,
        actor_context_fingerprint=context["fingerprint"],
        character_decision_id=decision.id,
        action_visibility=ActionVisibility.PRIVATE,
        observable_action="inspects the visible record",
        spoken_content=None,
        recipient_character_ids=[],
        requires_world_resolution=True,
        world_resolution_request=request,
        scene_beat_refs=[],
        validation_result={"decision": {"valid": True}, "action": {"valid": True}},
    )
    session.add(turn)
    session.flush()
    scene = Scene(
        project_id=project.id,
        world_branch_id=branch.id,
        sequence=48,
        location=location.name,
        participants=[actor.id, other.id],
        intent="review existing information",
        facts=[],
        result={"resolutions": []},
        summary=None,
        story_threads=[],
        status=SceneStatus.OCCURRED,
        history_status="STAGED",
    )
    session.add(scene)
    session.flush()
    resolution = WorldResolution(
        project_id=project.id,
        performance_id=performance.id,
        performance_turn_id=turn.id,
        resolver_mode=ResolverMode.HEURISTIC,
        world_context_fingerprint="unresolved-test-context",
        status=ResolutionStatus.UNRESOLVED,
        outcome=ResolutionOutcome.UNRESOLVED,
        outcome_summary="Required information is unavailable.",
        objective_facts=[],
        state_effects=[],
        actor_observation=None,
        public_observation=None,
        recipient_character_ids=[],
        canon_fact_ids_used=[],
        world_entity_ids_used=[],
        resolution_basis_summary=None,
        missing_information=["the requested record result"],
    )
    session.add(resolution)
    all_turns = [turn]
    all_decisions = [decision]
    all_resolutions = [resolution]
    for sequence in range(2, additional_turns + 2):
        prior_context = PerformanceCharacterContextBuilder().build(
            session, project.id, actor.id, proposal, performance.id, all_turns,
        )
        later_decision = CharacterDecision(
            project_id=project.id,
            scene_proposal_id=proposal.id,
            character_id=actor.id,
            context_fingerprint=prior_context["fingerprint"],
            decision_type=CharacterDecisionType.OBSERVE,
            intent="review visible information",
            chosen_action="continue inspecting visible fields",
            motivation="verify the current record",
            target_character_id=None,
            target_entity_id=None,
            goal_refs=[],
            knowledge_used=[],
            memory_refs=[],
            ability_refs=[],
            inventory_refs=[],
            relationship_factors={},
            perceived_risk=None,
            accepted_cost=None,
            expected_personal_result=None,
            uncertainties=["the requested record result remains unknown"],
            refused_options=[],
            boundary_override_reason=None,
            decision_summary="continue checking only the visible information",
            status=CharacterDecisionStatus.VALID,
        )
        session.add(later_decision)
        session.flush()
        later_turn = ScenePerformanceTurn(
            project_id=project.id,
            performance_id=performance.id,
            sequence=sequence,
            actor_character_id=actor.id,
            actor_context_fingerprint=prior_context["fingerprint"],
            character_decision_id=later_decision.id,
            action_visibility=ActionVisibility.PRIVATE,
            observable_action="continues inspecting the visible record",
            spoken_content=None,
            recipient_character_ids=[],
            requires_world_resolution=True,
            world_resolution_request=copy.deepcopy(request),
            scene_beat_refs=[],
            validation_result={"decision": {"valid": True}, "action": {"valid": True}},
        )
        session.add(later_turn)
        session.flush()
        later_resolution = WorldResolution(
            project_id=project.id,
            performance_id=performance.id,
            performance_turn_id=later_turn.id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint=f"unresolved-test-context-{sequence}",
            status=ResolutionStatus.UNRESOLVED,
            outcome=ResolutionOutcome.UNRESOLVED,
            outcome_summary="Required information is unavailable.",
            objective_facts=[],
            state_effects=[],
            actor_observation=None,
            public_observation=None,
            recipient_character_ids=[],
            canon_fact_ids_used=[],
            world_entity_ids_used=[],
            resolution_basis_summary=None,
            missing_information=["the requested record result"],
        )
        session.add(later_resolution)
        all_turns.append(later_turn)
        all_decisions.append(later_decision)
        all_resolutions.append(later_resolution)
    performance.turn_count = len(all_turns)
    session.add(SceneExecutionBinding(
        project_id=project.id,
        scene_id=scene.id,
        performance_id=performance.id,
        active=False,
    ))
    branch.scene_ids = [scene.id]
    branch.performance_ids = [performance.id]
    branch_service = ChapterWorldBranchService()
    branch.current_fingerprint = branch_service.fingerprint(branch)
    session.commit()
    baseline = WriterChapterSourceBuilder().build(session, chapter.id)
    session.commit()
    return {
        "project": project,
        "actor": actor,
        "other": other,
        "branch": branch,
        "chapter": chapter,
        "scene": scene,
        "performance": performance,
        "turn": turn,
        "decision": decision,
        "resolution": resolution,
        "turns": all_turns,
        "decisions": all_decisions,
        "resolutions": all_resolutions,
        "source_fingerprint": baseline["source_fingerprint"],
        "client": client_for(session, monkeypatch),
    }


def edit_payload(fixture, *, turn=None, decision=None, **overrides):
    turn = turn or fixture["turn"]
    decision = decision or fixture["decision"]
    body = {
        "expected_branch_fingerprint": fixture["branch"].current_fingerprint,
        "expected_source_fingerprint": overrides.pop("expected_source_fingerprint", fixture["source_fingerprint"]),
        "expected_decision_id": decision.id,
        "decision": {
            "decision_type": "OBSERVE",
            "intent": "compare only the information currently visible",
            "chosen_action": "record the visible field differences",
            "motivation": "check the facts before drawing a conclusion",
            "target_character_id": None,
            "target_entity_id": None,
            "goal_refs": [],
            "knowledge_used": [],
            "memory_refs": [],
            "ability_refs": [],
            "inventory_refs": [],
            "relationship_factors": {},
            "perceived_risk": None,
            "accepted_cost": None,
            "expected_personal_result": None,
            "uncertainties": ["the requested record result remains unknown"],
            "refused_options": [],
            "boundary_override_reason": None,
            "decision_summary": "preserve the distinction between visible fields and unknown causes",
        },
        "action": {
            "visibility": "PUBLIC",
            "observable_action": "records the visible differences",
            "spoken_content": None,
            "requires_world_resolution": True,
            "world_resolution_request": copy.deepcopy(turn.world_resolution_request),
            "disclosure_knowledge_ids": [],
            "scene_beat_refs": [],
            "target_character_id": None,
        },
    }
    body.update(overrides)
    return body


def edit_url(fixture, *, turn=None, project_id=None):
    turn = turn or fixture["turn"]
    return (
        f"/projects/{project_id or fixture['project'].id}/chapter-world-branches/"
        f"{fixture['branch'].id}/scenes/{fixture['scene'].id}/turns/"
        f"{turn.id}/author-edit"
    )


def test_candidate_turn_author_edit_versions_decision_and_preserves_unresolved_world(session, monkeypatch):
    fixture = chapter_branch_setup(session, monkeypatch)
    fixture["resolution"].actor_observation = "unverified test observation"
    fixture["resolution"].world_entity_ids_used = [fixture["actor"].id]
    session.commit()
    resolution_before = {
        "id": fixture["resolution"].id,
        "status": fixture["resolution"].status,
        "outcome": fixture["resolution"].outcome,
        "objective_facts": copy.deepcopy(fixture["resolution"].objective_facts),
        "state_effects": copy.deepcopy(fixture["resolution"].state_effects),
        "missing_information": copy.deepcopy(fixture["resolution"].missing_information),
        "actor_observation": fixture["resolution"].actor_observation,
        "world_entity_ids_used": copy.deepcopy(fixture["resolution"].world_entity_ids_used),
        "world_resolution_request": copy.deepcopy(fixture["turn"].world_resolution_request),
    }
    response = fixture["client"].post(edit_url(fixture), json=edit_payload(fixture))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["old_decision_id"] == fixture["decision"].id
    assert body["decision_id"] != fixture["decision"].id
    session.refresh(fixture["decision"])
    session.refresh(fixture["turn"])
    session.refresh(fixture["resolution"])
    session.refresh(fixture["branch"])
    session.refresh(fixture["scene"])
    session.refresh(fixture["performance"])
    assert fixture["decision"].status == CharacterDecisionStatus.SUPERSEDED
    assert fixture["turn"].character_decision_id == body["decision_id"]
    assert len(fixture["turn"].validation_result["author_edit_history"]) == 1
    assert fixture["turn"].world_resolution_request == resolution_before["world_resolution_request"]
    assert fixture["performance"].id in fixture["branch"].performance_ids
    assert fixture["scene"].id in fixture["branch"].scene_ids
    assert fixture["resolution"].id == resolution_before["id"]
    assert fixture["resolution"].status == resolution_before["status"]
    assert fixture["resolution"].outcome == resolution_before["outcome"]
    assert fixture["resolution"].objective_facts == resolution_before["objective_facts"]
    assert fixture["resolution"].state_effects == resolution_before["state_effects"]
    assert fixture["resolution"].missing_information == resolution_before["missing_information"]
    assert fixture["resolution"].actor_observation == resolution_before["actor_observation"]
    assert fixture["resolution"].world_entity_ids_used == resolution_before["world_entity_ids_used"]
    assert body["source_fingerprint"] != fixture["source_fingerprint"]


@pytest.mark.parametrize(
    ("field", "replacement", "expected_code"),
    [
        ("expected_branch_fingerprint", "stale-branch", "CANDIDATE_BRANCH_CONFLICT"),
        ("expected_source_fingerprint", "stale-source", "CANDIDATE_SOURCE_CONFLICT"),
        ("expected_decision_id", "stale-decision", "CANDIDATE_TURN_CONFLICT"),
    ],
)
def test_candidate_turn_author_edit_rejects_stale_compare_and_swap(
    session, monkeypatch, field, replacement, expected_code,
):
    fixture = chapter_branch_setup(session, monkeypatch)
    before = session.scalar(select(func.count(CharacterDecision.id)))
    payload = edit_payload(fixture, **{field: replacement})
    response = fixture["client"].post(edit_url(fixture), json=payload)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == expected_code
    assert session.scalar(select(func.count(CharacterDecision.id))) == before


@pytest.mark.parametrize(
    ("field", "replacement"),
    [
        ("objective_facts", [{"unsupported": True}]),
        ("state_effects", [{"unsupported": True}]),
        ("missing_information", []),
        ("status", ResolutionStatus.VALID),
    ],
)
def test_candidate_turn_author_edit_rejects_unresolved_resolution_with_facts_or_effects(
    session, monkeypatch, field, replacement,
):
    fixture = chapter_branch_setup(session, monkeypatch)
    setattr(fixture["resolution"], field, replacement)
    session.commit()
    before = session.scalar(select(func.count(CharacterDecision.id)))
    response = fixture["client"].post(edit_url(fixture), json=edit_payload(fixture))
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "CANDIDATE_WORLD_FACTS_LOCKED"
    assert session.scalar(select(func.count(CharacterDecision.id))) == before


def test_candidate_turn_author_edit_revalidates_later_turns_in_sequence(session, monkeypatch):
    fixture = chapter_branch_setup(session, monkeypatch, additional_turns=1)
    later_turn = fixture["turns"][1]
    later_decision = fixture["decisions"][1]
    prior_later_context = later_turn.actor_context_fingerprint

    first_response = fixture["client"].post(
        edit_url(fixture),
        json=edit_payload(fixture),
    )
    assert first_response.status_code == 200, first_response.text
    first_body = first_response.json()
    assert first_body["later_turn_count"] == 1
    assert first_body["later_turns_require_ordered_revalidation"] is True
    assert first_body["follow_up_guidance"]
    assert later_turn.actor_context_fingerprint == prior_later_context

    second_payload = edit_payload(
        fixture,
        turn=later_turn,
        decision=later_decision,
        expected_source_fingerprint=first_body["source_fingerprint"],
    )
    second_response = fixture["client"].post(
        edit_url(fixture, turn=later_turn),
        json=second_payload,
    )
    assert second_response.status_code == 200, second_response.text
    second_body = second_response.json()
    assert second_body["later_turn_count"] == 0
    assert second_body["later_turns_require_ordered_revalidation"] is False
    session.refresh(later_turn)
    session.refresh(later_decision)
    assert later_decision.status == CharacterDecisionStatus.SUPERSEDED
    assert later_turn.actor_context_fingerprint != prior_later_context
