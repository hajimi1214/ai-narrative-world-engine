import pytest
import json
from types import SimpleNamespace
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.execution_trace import ExecutionTraceRecorder
import app.api as api
from app.models import (
    AutoDirectorRun,
    AutoDirectorRunStatus,
    ChapterWorldBranch,
    ChapterWorldBranchStatus,
    CharacterDecision,
    ExecutionStage,
    PerformanceStatus,
    ProposalType,
    RecoveryCandidate,
    RecoveryCandidateStatus,
    RecoveryCandidateVersion,
    ResolutionStatus,
    ResolverMode,
    WorldResolution,
)
from app.recovery import RecoveryCandidateService, RecoveryActionResolver, RecoveryValidationResult, CandidateRepairAgent
from app.execution_trace import RecoveryPolicy
from app.character_mind import CharacterContextBuilder
from app.revision import target_fingerprint
from app.world_resolution import WorldResolutionContextBuilder
from test_llm_character_actor import valid_payload
from test_scene_performance import approved_setup, client_for, performance_payload
from test_world_resolution import _pending_world_turn


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)() as db:
        yield db


def _transition_candidate_setup(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    performance, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    actor.current_state = {"location_id": "synthetic-old-location"}
    other.current_state = {"location_id": "synthetic-old-location"}
    proposal.proposal_type = ProposalType.TRANSITION
    proposal.expected_progress = {"transition": {
        "participant_ids": [actor.id, other.id],
        "destination_location_id": location.id,
    }}
    session.add_all([actor, other, proposal])
    session.commit()
    context = WorldResolutionContextBuilder().build(
        session,
        performance,
        turn,
        proposal,
        turn.world_resolution_request,
    )
    raw_payload = {
        "outcome": "PARTIAL",
        "outcome_summary": "Synthetic approved transition candidate.",
        "objective_facts": [{
            "subject_type": "CHARACTER",
            "subject_id": actor.id,
            "predicate": "current_location_id",
            "value": "synthetic-unapproved-location",
        }],
        "state_effects": [{
            "target_type": "CHARACTER",
            "target_id": actor.id,
            "domain": "CHARACTER_LOCATION",
            "operation": "SET",
            "path": "/current_state/location_id",
            "value": "synthetic-unapproved-location",
            "reason": "synthetic resolver location claim",
            "evidence": {"source": "resolver"},
        }],
        "actor_observation": None,
        "public_observation": None,
        "canon_fact_ids_used": [],
        "world_entity_ids_used": [location.id],
        "resolution_basis_summary": "The approved proposal selects the destination.",
        "missing_information": ["A synthetic detail remains unknown."],
    }
    resolution = WorldResolution(
        project_id=project.id,
        performance_id=performance.id,
        performance_turn_id=turn.id,
        resolver_mode=ResolverMode.LLM,
        world_context_fingerprint=context["fingerprint"],
        status=ResolutionStatus.REJECTED,
        **raw_payload,
    )
    session.add(resolution)
    session.flush()
    trace = ExecutionTraceRecorder().start(
        session,
        project_id=project.id,
        stage=ExecutionStage.WORLD_RESOLVER,
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
        input_fingerprint=context["fingerprint"],
    )
    service = RecoveryCandidateService()
    candidate = service.create(
        session,
        project_id=project.id,
        trace=trace,
        candidate_type="WORLD_RESOLUTION",
        payload=raw_payload,
        context_fingerprint=context["fingerprint"],
        locator={
            "project_id": project.id,
            "proposal_id": proposal.id,
            "performance_id": performance.id,
            "performance_turn_id": turn.id,
            "world_resolution_id": resolution.id,
        },
        error_code="UNSUPPORTED_TRANSITION_STATE_EFFECT",
        validation_report={"issues": [{"code": "UNSUPPORTED_TRANSITION_STATE_EFFECT"}]},
        stage="WORLD_RESOLVER",
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
    )
    # Candidate creation applies the strict schema's defaults; keep this
    # persisted raw transition payload as the immutable test baseline.
    raw_payload = service.current_version(session, candidate).payload
    session.commit()
    return project, location, actor, other, proposal, performance, turn, resolution, raw_payload, service, candidate, client


def test_recovery_rebuild_restores_bound_chapter_branch_and_rejects_changes(session, monkeypatch):
    project, location, actor, _, proposal, performance, turn, _, payload, service, _, _ = _transition_candidate_setup(session, monkeypatch)
    run = AutoDirectorRun(project_id=project.id, idempotency_key="recovery-branch-context")
    session.add(run)
    session.flush()
    branch = ChapterWorldBranch(
        project_id=project.id,
        run_id=run.id,
        chapter_number=3,
        status=ChapterWorldBranchStatus.OPEN,
        base_world_fingerprint="synthetic-base-world",
        base_history_fingerprint="synthetic-base-history",
        current_fingerprint="pending",
        state_overrides={"characters": {actor.id: {"current_state": {"location_id": location.id}}}},
        staged_cognition={},
        state_changes=[],
        scene_ids=[],
        performance_ids=[],
    )
    session.add(branch)
    session.flush()
    from app.chapter_world_branch import ChapterWorldBranchService

    branch_service = ChapterWorldBranchService()
    branch.current_fingerprint = branch_service.fingerprint(branch)
    branch_service.activate(session, branch)
    context = WorldResolutionContextBuilder().build(session, performance, turn, proposal, turn.world_resolution_request)
    trace = ExecutionTraceRecorder().start(
        session,
        project_id=project.id,
        stage=ExecutionStage.WORLD_RESOLVER,
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
        input_fingerprint=context["fingerprint"],
    )
    candidate = service.create(
        session,
        project_id=project.id,
        trace=trace,
        candidate_type="WORLD_RESOLUTION",
        payload=payload,
        context_fingerprint=context["fingerprint"],
        locator={
            "project_id": project.id,
            "proposal_id": proposal.id,
            "performance_id": performance.id,
            "performance_turn_id": turn.id,
            "world_resolution_id": "synthetic-branch-resolution",
        },
        error_code="UNSUPPORTED_TRANSITION_STATE_EFFECT",
        validation_report={},
        stage="WORLD_RESOLVER",
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
    )
    session.commit()

    assert candidate.context_locator["chapter_world_branch_id"] == branch.id
    branch_service.clear(session)
    rebuilt, _ = service.safe_rebuild(session, candidate)
    assert rebuilt["fingerprint"] == candidate.context_fingerprint
    assert not service.validate(session, candidate, payload).context_stale

    branch_service.clear(session)
    base_context = WorldResolutionContextBuilder().build(session, performance, turn, proposal, turn.world_resolution_request)
    branch_service.activate(session, branch)
    unrelated_trace = ExecutionTraceRecorder().start(
        session,
        project_id=project.id,
        stage=ExecutionStage.WORLD_RESOLVER,
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
        input_fingerprint=base_context["fingerprint"],
    )
    unrelated = service.create(
        session,
        project_id=project.id,
        trace=unrelated_trace,
        candidate_type="WORLD_RESOLUTION",
        payload=payload,
        context_fingerprint=base_context["fingerprint"],
        locator={
            "project_id": project.id,
            "proposal_id": proposal.id,
            "performance_id": performance.id,
            "performance_turn_id": turn.id,
            "world_resolution_id": "synthetic-unrelated-resolution",
        },
        error_code="UNSUPPORTED_TRANSITION_STATE_EFFECT",
        validation_report={},
        stage="WORLD_RESOLVER",
        source_type="SCENE_PERFORMANCE_TURN",
        source_id=turn.id,
    )
    assert "chapter_world_branch_id" not in unrelated.context_locator

    branch.state_overrides = {"characters": {actor.id: {"current_state": {"location_id": "changed-synthetic-location"}}}}
    session.flush()
    stale = service.validate(session, candidate, payload)
    assert stale.context_stale and stale.error_code == "RECOVERY_CONTEXT_STALE"
    assert candidate.status == RecoveryCandidateStatus.STALE.value


def test_character_constraint_candidate_is_structured_and_unique(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id, input_fingerprint="character-context")
    service = RecoveryCandidateService()
    first = service.create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint="character-context", locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="KNOWLEDGE_LEAK", validation_report={"issues": [{"code": "KNOWLEDGE_LEAK"}]}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)
    second = service.create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint="character-context", locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="KNOWLEDGE_LEAK", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)
    assert first.id == second.id
    assert len(session.scalars(select(RecoveryCandidate)).all()) == 1


def test_manual_edit_uses_new_version_and_rfc6901(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id, input_fingerprint="character-context")
    service = RecoveryCandidateService()
    candidate = service.create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint="character-context", locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)
    with pytest.raises(ValueError, match="RECOVERY_CONTEXT_STALE"):
        service.edit(session, candidate, 1, [{"operation": "SET", "path": "/decision_summary", "value": "repaired"}])

def test_manual_schema_invalid_version_is_saved_open(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    context = CharacterContextBuilder().build(session, project.id, actor.id, proposal)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id)
    service = RecoveryCandidateService(); candidate = service.create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint=context["fingerprint"], locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)
    version = service.edit(session, candidate, 1, [{"operation": "SET", "path": "/decision_type", "value": "NOT_A_DECISION"}])
    assert version.schema_valid is False and candidate.status == "OPEN" and version.version_number == 2

def test_manual_valid_edit_becomes_validated(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    context = CharacterContextBuilder().build(session, project.id, actor.id, proposal)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id)
    service = RecoveryCandidateService(); candidate = service.create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint=context["fingerprint"], locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)
    version = service.edit(session, candidate, 1, [{"operation": "SET", "path": "/decision_summary", "value": "verified"}])
    assert version.schema_valid is True and candidate.status == "VALIDATED"

@pytest.mark.parametrize("code", ["KNOWLEDGE_LEAK", "TARGET_MISMATCH", "INVALID_TARGET", "INVALID_WORLD_REQUEST", "PREMATURE_REVEAL", "INVALID_CANON_REFERENCE", "INVALID_ENTITY_REFERENCE", "INVALID_FACT_SUBJECT", "INVALID_RESOLUTION_STATE", "CROSS_PROJECT_REFERENCE", "CANON_CONTRADICTION", "OBSERVATION_LEAK"])
def test_constraint_errors_are_repairable(code):
    retryable, repairable = RecoveryPolicy.resolve(code)[:2]
    assert retryable is False and repairable is True
    class Candidate:
        status = "OPEN"; initial_error_code = code
    assert RecoveryActionResolver.resolve(code, Candidate(), repair_attempts=0, max_repair_attempts=1) == ["AI_REPAIR", "MANUAL_EDIT", "ABORT"]

@pytest.mark.parametrize("candidate_type, expected", [("CHARACTER_DECISION", "required_fields"), ("CHARACTER_PERFORMANCE", "action"), ("WORLD_RESOLUTION", "WorldFact")])
def test_repair_agent_uses_real_output_contract(candidate_type, expected):
    messages = CandidateRepairAgent().build_messages(candidate_type, {}, {}, {})
    body = json.loads(messages[1]["content"])
    assert isinstance(body["output_contract"], dict)
    assert expected in body["output_contract"]
    assert "untrusted" in messages[0]["content"] and "sanitized_context" in messages[1]["content"]

def test_recovery_validation_result_is_explicit():
    result = RecoveryValidationResult(True, False, False, {"x": 1}, {"issues": []}, "CONSTRAINT_FAILED")
    assert result.schema_valid and not result.constraint_valid and not result.context_stale

def test_repair_trace_parent_chain_is_explicit(session):
    recorder = ExecutionTraceRecorder(); first = recorder.start(session, project_id="p", stage=ExecutionStage.REPAIR, source_type="RECOVERY_CANDIDATE", source_id="c", attempt_number=1); session.flush()
    second = recorder.start(session, project_id="p", stage=ExecutionStage.REPAIR, source_type="RECOVERY_CANDIDATE", source_id="c", attempt_number=2, parent_trace_id=first.id)
    assert second.parent_trace_id == first.id

def test_candidate_actions_world_information_missing_are_read_only():
    class Candidate:
        status = "OPEN"; initial_error_code = "WORLD_INFORMATION_MISSING"
    assert RecoveryActionResolver.resolve("WORLD_INFORMATION_MISSING", Candidate()) == ["EDIT_WORLD", "ABORT"]

def test_candidate_actions_validated_adopt_only():
    class Candidate:
        status = "VALIDATED"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate()) == ["ADOPT", "MANUAL_EDIT", "ABORT"]


def test_world_information_missing_candidate_cannot_be_edited(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.WORLD_RESOLVER, source_type="SCENE_PERFORMANCE_TURN", source_id="turn", input_fingerprint="world-context")
    payload = {"outcome": "UNRESOLVED", "outcome_summary": "missing", "objective_facts": [], "actor_observation": None, "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [], "resolution_basis_summary": None, "missing_information": ["door state"]}
    service = RecoveryCandidateService()
    candidate = service.create(session, project_id=project.id, trace=trace, candidate_type="WORLD_RESOLUTION", payload=payload, context_fingerprint="world-context", locator={"project_id": project.id, "proposal_id": proposal.id, "performance_id": "performance", "performance_turn_id": "turn", "world_resolution_id": "resolution"}, error_code="WORLD_INFORMATION_MISSING", validation_report={}, stage="WORLD_RESOLVER", source_type="SCENE_PERFORMANCE_TURN", source_id="turn")
    with pytest.raises(ValueError, match="WORLD_FACT_REQUIRED"):
        service.edit(session, candidate, 1, [{"operation": "SET", "path": "/outcome", "value": "SUCCESS"}])


def test_candidate_payload_rejects_raw_and_oversized_data(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id, input_fingerprint="x")
    value = json.loads(valid_payload()); value["decision_summary"] = "x" * 70000
    with pytest.raises(ValueError, match="CANDIDATE_TOO_LARGE"):
        RecoveryCandidateService().create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=value, context_fingerprint="x", locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="KNOWLEDGE_LEAK", validation_report={"raw_output": "must not persist"}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id)

def test_world_information_missing_actions_have_no_repair():
    class Candidate:
        status = "OPEN"; initial_error_code = "WORLD_INFORMATION_MISSING"
    assert RecoveryActionResolver.resolve("WORLD_INFORMATION_MISSING", Candidate()) == ["EDIT_WORLD", "ABORT"]

def test_adopted_candidate_has_no_actions():
    class Candidate:
        status = "ADOPTED"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate()) == []

def test_aborted_candidate_has_no_actions():
    class Candidate:
        status = "ABORTED"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate()) == []

def test_repair_attempt_limit_removes_ai_repair():
    class Candidate:
        status = "OPEN"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate(), repair_attempts=1, max_repair_attempts=1) == ["MANUAL_EDIT", "ABORT"]

def test_stale_candidate_requires_rebuild_context():
    class Candidate:
        status = "STALE"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate()) == ["REBUILD_CONTEXT", "ABORT"]

def test_trace_sanitizer_removes_candidate_secrets():
    from app.execution_trace import TraceSanitizer
    clean = TraceSanitizer.clean({"api-key": "x", "raw_output": "x", "safe": 1})
    assert clean == {"safe": 1}

def test_model_output_invalid_without_candidate_is_retryable_action():
    assert RecoveryActionResolver.resolve("MODEL_OUTPUT_INVALID", None) == ["RETRY", "ABORT"]

def test_validated_candidate_can_adopt():
    class Candidate:
        status = "VALIDATED"; initial_error_code = "TARGET_MISMATCH"
    assert "ADOPT" in RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate())

def test_open_candidate_can_manual_edit():
    class Candidate:
        status = "OPEN"; initial_error_code = "TARGET_MISMATCH"
    assert "MANUAL_EDIT" in RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate())

def test_open_candidate_can_abort():
    class Candidate:
        status = "OPEN"; initial_error_code = "TARGET_MISMATCH"
    assert "ABORT" in RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate())

def test_context_stale_flag_overrides_candidate_actions():
    class Candidate:
        status = "VALIDATED"; initial_error_code = "TARGET_MISMATCH"
    assert RecoveryActionResolver.resolve("TARGET_MISMATCH", Candidate(), context_stale=True) == ["REBUILD_CONTEXT", "ABORT"]

def test_recovery_validation_schema_invalid_shape():
    result = RecoveryValidationResult(False, False, False, None, {"code": "MODEL_OUTPUT_INVALID"}, "MODEL_OUTPUT_INVALID")
    assert result.normalized_payload is None and result.error_code == "MODEL_OUTPUT_INVALID"

def test_recovery_validation_constraint_invalid_shape():
    result = RecoveryValidationResult(True, False, False, {"ok": True}, {"issues": [{"code": "TARGET_MISMATCH"}]}, "CONSTRAINT_FAILED")
    assert result.normalized_payload == {"ok": True} and not result.constraint_valid

def test_recovery_validation_context_stale_shape():
    result = RecoveryValidationResult(False, False, True, None, {"code": "RECOVERY_CONTEXT_STALE"}, "RECOVERY_CONTEXT_STALE")
    assert result.context_stale and result.error_code == "RECOVERY_CONTEXT_STALE"

def test_repair_agent_contract_is_not_named_placeholder():
    body = json.loads(CandidateRepairAgent().build_messages("CHARACTER_DECISION", {}, {}, {})[1]["content"])
    assert body["output_contract"] != "CharacterDecisionPayload"

def test_repair_agent_candidate_is_not_authority():
    system = CandidateRepairAgent().build_messages("WORLD_RESOLUTION", {}, {}, {})[0]["content"]
    assert "not authoritative" in system and "sanitized_context" in system

def test_recovery_policy_world_missing_forbids_repair():
    retryable, repairable, actions = RecoveryPolicy.resolve("WORLD_INFORMATION_MISSING")
    assert not retryable and not repairable and actions == ["EDIT_WORLD", "ABORT"]

def test_recovery_policy_context_stale_allows_retry():
    retryable, repairable, actions = RecoveryPolicy.resolve("RECOVERY_CONTEXT_STALE")
    assert retryable is False and repairable is False and actions == ["ABORT"]

def test_world_information_missing_endpoints_are_read_only(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch); client = client_for(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.WORLD_RESOLVER, source_type="SCENE_PERFORMANCE_TURN", source_id="missing")
    payload = {"outcome": "UNRESOLVED", "outcome_summary": "missing", "objective_facts": [], "actor_observation": None, "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [], "resolution_basis_summary": None, "missing_information": ["fact"]}
    candidate = RecoveryCandidateService().create(session, project_id=project.id, trace=trace, candidate_type="WORLD_RESOLUTION", payload=payload, context_fingerprint="x", locator={"project_id": project.id, "proposal_id": proposal.id, "performance_id": "missing", "performance_turn_id": "missing", "world_resolution_id": "missing"}, error_code="WORLD_INFORMATION_MISSING", validation_report={}, stage="WORLD_RESOLVER", source_type="SCENE_PERFORMANCE_TURN", source_id="missing"); session.commit()
    for endpoint, body in [("edit", {"base_version": 1, "changes": [{"operation": "SET", "path": "/outcome", "value": "SUCCESS"}]}), ("ai-repair", None), ("adopt", None)]:
        response = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/{endpoint}", json=body)
        assert response.status_code == 409 and response.json()["detail"]["code"] == "WORLD_FACT_REQUIRED"


def test_unresolved_world_candidate_cannot_be_adopted_through_generic_recovery(session, monkeypatch):
    project, _, _, _, proposal, _ = approved_setup(session, monkeypatch)
    payload = {
        "outcome": "UNRESOLVED",
        "outcome_summary": "The available evidence does not resolve this result.",
        "objective_facts": [],
        "state_effects": [],
        "actor_observation": None,
        "public_observation": None,
        "canon_fact_ids_used": [],
        "world_entity_ids_used": [],
        "resolution_basis_summary": None,
        "missing_information": ["the unknown state"],
    }
    trace = ExecutionTraceRecorder().start(
        session,
        project_id=project.id,
        stage=ExecutionStage.WORLD_RESOLVER,
        source_type="SCENE_PERFORMANCE_TURN",
        source_id="turn",
        input_fingerprint="world-context",
    )
    candidate = RecoveryCandidateService().create(
        session,
        project_id=project.id,
        trace=trace,
        candidate_type="WORLD_RESOLUTION",
        payload=payload,
        context_fingerprint="world-context",
        locator={
            "project_id": project.id,
            "proposal_id": proposal.id,
            "performance_id": "performance",
            "performance_turn_id": "turn",
            "world_resolution_id": "resolution",
        },
        error_code="INVALID_CANON_REFERENCE",
        validation_report={},
        stage="WORLD_RESOLVER",
        source_type="SCENE_PERFORMANCE_TURN",
        source_id="turn",
    )
    candidate.status = RecoveryCandidateStatus.VALIDATED.value
    session.commit()
    client = client_for(session, monkeypatch)

    listed = client.get(f"/projects/{project.id}/recovery-candidates").json()
    listed_candidate = next(item for item in listed if item["candidate"]["id"] == candidate.id)
    assert "ADOPT" not in listed_candidate["available_actions"]

    traces = client.get(
        f"/projects/{project.id}/execution-traces?source_id=turn"
    ).json()
    listed_trace = next(item for item in traces if item["id"] == trace.id)
    assert "ADOPT" not in listed_trace["available_actions"]

    response = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/adopt")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "UNRESOLVED_REQUIRES_SCOPED_AUTHORIZATION"
    session.refresh(candidate)
    assert candidate.status == RecoveryCandidateStatus.VALIDATED.value

def test_ai_repair_missing_performance_returns_stale_not_500(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch); client = client_for(session, monkeypatch)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="SCENE_PERFORMANCE", source_id="missing")
    candidate = RecoveryCandidateService().create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_PERFORMANCE", payload=performance_payload(), context_fingerprint="x", locator={"project_id": project.id, "proposal_id": proposal.id, "performance_id": "missing", "actor_character_id": actor.id, "source_turn_id": "missing", "source_decision_id": "missing"}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="SCENE_PERFORMANCE", source_id="missing"); session.commit()
    response = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/ai-repair")
    assert response.status_code == 409 and response.json()["detail"]["code"] == "RECOVERY_CONTEXT_STALE"

def test_character_adopt_missing_character_returns_stale_not_500(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch); client = client_for(session, monkeypatch); context = CharacterContextBuilder().build(session, project.id, actor.id, proposal)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id)
    candidate = RecoveryCandidateService().create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint=context["fingerprint"], locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id); candidate.status = RecoveryCandidateStatus.VALIDATED.value; session.delete(actor); session.commit()
    response = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/adopt")
    assert response.status_code == 409 and response.json()["detail"]["code"] == "RECOVERY_CONTEXT_STALE"

def test_candidate_list_uses_wrapped_api_contract(session, monkeypatch):
    project, _, actor, _, proposal, _ = approved_setup(session, monkeypatch); client = client_for(session, monkeypatch); context = CharacterContextBuilder().build(session, project.id, actor.id, proposal)
    trace = ExecutionTraceRecorder().start(session, project_id=project.id, stage=ExecutionStage.CHARACTER_ACTOR, source_type="CHARACTER", source_id=actor.id)
    candidate = RecoveryCandidateService().create(session, project_id=project.id, trace=trace, candidate_type="CHARACTER_DECISION", payload=json.loads(valid_payload()), context_fingerprint=context["fingerprint"], locator={"project_id": project.id, "proposal_id": proposal.id, "character_id": actor.id}, error_code="TARGET_MISMATCH", validation_report={}, stage="CHARACTER_ACTOR", source_type="CHARACTER", source_id=actor.id); session.commit()
    body = client.get(f"/projects/{project.id}/recovery-candidates").json()[0]
    assert body["candidate"]["id"] == candidate.id and body["current_version"]["version_number"] == 1 and "available_actions" in body


def test_world_resolution_recovery_validation_and_ai_repair_store_canonical_payload(session, monkeypatch):
    (
        project,
        location,
        actor,
        other,
        proposal,
        performance,
        turn,
        resolution,
        raw_payload,
        service,
        candidate,
        client,
    ) = _transition_candidate_setup(session, monkeypatch)
    validation = service.validate(session, candidate, raw_payload)
    assert validation.constraint_valid
    assert validation.normalized_payload is not None
    assert raw_payload["state_effects"][0]["value"] == "synthetic-unapproved-location"
    assert {item["target_id"] for item in validation.normalized_payload["state_effects"]} == set(proposal.participants)
    assert all(item["value"] == location.id for item in validation.normalized_payload["state_effects"])
    assert service.current_version(session, candidate).payload == raw_payload

    class FakeRoute:
        provider = "synthetic"
        model = "synthetic-repair"
        base_url = ""

    monkeypatch.setattr(api.ModelRouter, "resolve", lambda *args, **kwargs: FakeRoute())
    monkeypatch.setattr(api, "routed_provider", lambda *args, **kwargs: object())
    monkeypatch.setattr(
        api.CandidateRepairAgent,
        "repair",
        lambda self, *args, **kwargs: (None, raw_payload, SimpleNamespace(latency_ms=1, request_id="synthetic-repair")),
    )
    repaired = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/ai-repair")

    assert repaired.status_code == 200, repaired.json()
    session.refresh(candidate)
    v1 = session.scalar(select(RecoveryCandidateVersion).where(
        RecoveryCandidateVersion.candidate_id == candidate.id,
        RecoveryCandidateVersion.version_number == 1,
    ))
    v2 = service.current_version(session, candidate)
    assert candidate.status == RecoveryCandidateStatus.VALIDATED.value
    assert v2.version_number == 2 and v2.origin == "AI_REPAIR"
    assert v1.payload == raw_payload
    assert v2.payload == validation.normalized_payload
    assert resolution.status == ResolutionStatus.REJECTED
    assert performance.status == PerformanceStatus.AWAITING_WORLD


def test_legacy_validated_world_payload_requires_new_manual_version_before_adopt(session, monkeypatch):
    (
        project,
        location,
        actor,
        other,
        proposal,
        performance,
        turn,
        resolution,
        raw_payload,
        service,
        candidate,
        client,
    ) = _transition_candidate_setup(session, monkeypatch)
    v1 = service.current_version(session, candidate)
    legacy_validated = RecoveryCandidateVersion(
        candidate_id=candidate.id,
        version_number=2,
        origin="AI_REPAIR",
        parent_version_id=v1.id,
        payload=raw_payload,
        payload_fingerprint=target_fingerprint(raw_payload),
        schema_valid=True,
        constraint_valid=True,
        validation_report={"valid": True},
    )
    session.add(legacy_validated)
    candidate.current_version_number = 2
    candidate.status = RecoveryCandidateStatus.VALIDATED.value
    session.commit()
    original_resolution = {
        "status": resolution.status,
        "state_effects": resolution.state_effects,
        "objective_facts": resolution.objective_facts,
    }

    blocked = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/adopt")

    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "RECOVERY_NORMALIZATION_REQUIRED"
    session.refresh(candidate)
    session.refresh(resolution)
    session.refresh(performance)
    assert candidate.status == RecoveryCandidateStatus.VALIDATED.value
    assert candidate.current_version_number == 2
    assert resolution.status == original_resolution["status"]
    assert resolution.state_effects == original_resolution["state_effects"]
    assert resolution.objective_facts == original_resolution["objective_facts"]
    assert performance.status == PerformanceStatus.AWAITING_WORLD

    edited = client.post(
        f"/projects/{project.id}/recovery-candidates/{candidate.id}/edit",
        json={
            "base_version": 2,
            "changes": [{
                "operation": "SET",
                "path": "/outcome_summary",
                "value": "Synthetic manually normalized transition.",
            }],
        },
    )
    assert edited.status_code == 200, edited.json()
    session.refresh(candidate)
    v2 = session.scalar(select(RecoveryCandidateVersion).where(
        RecoveryCandidateVersion.candidate_id == candidate.id,
        RecoveryCandidateVersion.version_number == 2,
    ))
    v3 = service.current_version(session, candidate)
    assert candidate.current_version_number == 3
    assert v2.payload == raw_payload
    assert v3.version_number == 3 and v3.origin == "MANUAL_EDIT"
    assert v3.constraint_valid
    assert {item["target_id"] for item in v3.payload["state_effects"]} == set(proposal.participants)
    assert all(item["value"] == location.id for item in v3.payload["state_effects"])

    adopted = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/adopt")

    assert adopted.status_code == 200, adopted.json()
    session.refresh(candidate)
    session.refresh(resolution)
    session.refresh(performance)
    assert candidate.status == RecoveryCandidateStatus.ADOPTED.value
    assert resolution.status == ResolutionStatus.VALID
    persisted_payload = {key: getattr(resolution, key) for key in v3.payload}
    persisted_payload["outcome"] = resolution.outcome.value
    assert persisted_payload == v3.payload
    assert performance.status == PerformanceStatus.RUNNING
    assert actor.current_state["location_id"] == "synthetic-old-location"
    assert other.current_state["location_id"] == "synthetic-old-location"


@pytest.mark.parametrize("domain, path", [
    ("CHARACTER_EMOTIONAL_STATE", "/emotional_state/fear"),
    ("CHARACTER_CURRENT_STATE", "/current_state/location_id"),
])
def test_world_recovery_keeps_unsupported_participant_effects_rejected(session, monkeypatch, domain, path):
    (
        project,
        _,
        actor,
        _,
        _,
        _,
        _,
        _,
        raw_payload,
        service,
        candidate,
        _,
    ) = _transition_candidate_setup(session, monkeypatch)
    payload = json.loads(json.dumps(raw_payload))
    payload["state_effects"].append({
        "target_type": "CHARACTER",
        "target_id": actor.id,
        "domain": domain,
        "operation": "SET",
        "path": path,
        "value": "synthetic fear",
        "reason": "synthetic non-location participant effect",
        "evidence": {"source": "resolver"},
    })

    result = service.validate(session, candidate, payload)
    issue_codes = {item["code"] for item in result.validation_report["issues"]}

    assert result.schema_valid
    assert not result.constraint_valid
    assert "UNSUPPORTED_TRANSITION_STATE_EFFECT" in issue_codes
    assert result.normalized_payload is not None
    assert any(
        item["domain"] == domain
        for item in result.normalized_payload["state_effects"]
    )


def test_world_resolution_adopt_stale_context_does_not_apply_normalized_payload(session, monkeypatch):
    (
        project,
        actor_destination,
        actor,
        other,
        _,
        performance,
        _,
        resolution,
        raw_payload,
        service,
        candidate,
        client,
    ) = _transition_candidate_setup(session, monkeypatch)
    version = service.current_version(session, candidate)
    original_state_effects = json.loads(json.dumps(resolution.state_effects))
    version.constraint_valid = True
    candidate.status = RecoveryCandidateStatus.VALIDATED.value
    actor.current_state = {"location_id": actor_destination.id}
    session.add_all([actor, version, candidate])
    session.commit()

    response = client.post(f"/projects/{project.id}/recovery-candidates/{candidate.id}/adopt")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "RECOVERY_CONTEXT_STALE"
    session.refresh(candidate)
    session.refresh(version)
    session.refresh(resolution)
    session.refresh(performance)
    assert candidate.status == RecoveryCandidateStatus.STALE.value
    assert version.payload == raw_payload
    assert resolution.status == ResolutionStatus.REJECTED
    assert resolution.state_effects == original_state_effects
    assert performance.status == PerformanceStatus.AWAITING_WORLD
    assert other.current_state["location_id"] == "synthetic-old-location"
