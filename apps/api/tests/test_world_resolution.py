import json
from datetime import datetime, timedelta
from types import SimpleNamespace
import pytest
from sqlalchemy import select
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from app.db import Base
from app.character_mind import ActorPerceptionSanitizer, CharacterDecisionConstraintChecker
from app.models import CharacterDecision, CharacterDecisionStatus, CharacterDecisionType, ExecutionStatus, ExecutionTrace, PerformanceStatus, ScenePerformance, ScenePerformanceTurn, WorldResolution, ResolutionOutcome, ResolutionStatus, ResolverMode, ActionVisibility, CanonFact, CanonType, ProposalType, RevealConstraint, RevealStatus
from app.world_resolution import PerformanceWorldStateBuilder, WorldObservationRouter, WorldResolutionContextBuilder, WorldResolutionConstraintChecker, HeuristicWorldResolver, LLMWorldResolver, WorldContextSanitizer, WorldFactPayload, WorldResolutionPayload, apply_approved_chapter_transition_effects
from app.state_effect_contract import StateEffectPayload
from app.performance import PerformanceCharacterContextBuilder
from app.ai.provider import ModelResult
from app.ai.errors import MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED, ModelProviderError
import app.runtime as runtime_module
from app.runtime import RuntimeFailure, WorldResolutionRuntimeService
from test_scene_performance import approved_setup


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)() as db:
        yield db


def _pending_world_turn(session, project, actor, other, proposal, client):
    take_json = client.post(f"/projects/{project.id}/director/proposals/{proposal.id}/performances", json={"mode": "HEURISTIC"}).json()
    take = session.get(ScenePerformance, take_json["id"])
    context = {"fingerprint": "character-context-v1:test"}
    decision = CharacterDecision(project_id=project.id, scene_proposal_id=proposal.id, character_id=actor.id, context_fingerprint=context["fingerprint"], decision_type=CharacterDecisionType.ACT, intent="inspect", chosen_action="inspect the location", motivation="need evidence", goal_refs=[], knowledge_used=[], memory_refs=[], ability_refs=[], inventory_refs=[], relationship_factors={}, perceived_risk=None, accepted_cost=None, expected_personal_result=None, uncertainties=[], refused_options=[], decision_summary="inspect")
    session.add(decision); session.flush()
    turn = ScenePerformanceTurn(project_id=project.id, performance_id=take.id, sequence=1, actor_character_id=actor.id, actor_context_fingerprint=context["fingerprint"], character_decision_id=decision.id, action_visibility=ActionVisibility.PUBLIC, observable_action="inspect the location", spoken_content=None, recipient_character_ids=[other.id], requires_world_resolution=True, world_resolution_request={"kind": "INSPECT", "description": "inspect", "target_entity_id": proposal.location_id, "target_character_id": None}, validation_result={})
    session.add(turn); take.turn_count = 1; take.status = PerformanceStatus.AWAITING_WORLD; session.add(take); session.commit()
    return take, turn


def _world_response(*, canon_ids=None):
    return {
        "outcome": "UNRESOLVED",
        "outcome_summary": "The synthetic fixture does not establish a world fact.",
        "objective_facts": [],
        "state_effects": [],
        "actor_observation": None,
        "public_observation": None,
        "canon_fact_ids_used": list(canon_ids or []),
        "world_entity_ids_used": [],
        "resolution_basis_summary": None,
        "missing_information": ["The requested fact is not established by the fixture."],
    }


def _approved_transition_runtime_setup(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    actor.current_state = {"location_id": "synthetic-old-location"}
    other.current_state = {"location_id": "synthetic-old-location"}
    proposal.proposal_type = ProposalType.TRANSITION
    proposal.expected_progress = {"transition": {
        "participant_ids": [actor.id, other.id],
        "destination_location_id": location.id,
    }}
    session.add_all([actor, other, proposal])
    session.commit()
    return project, location, actor, other, proposal, take, turn


def _approved_transition_response(location, actor, *, canon_ids=None):
    return {
        "outcome": "PARTIAL",
        "outcome_summary": "The scene begins at the approved location.",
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
        "canon_fact_ids_used": list(canon_ids or []),
        "world_entity_ids_used": [location.id],
        "resolution_basis_summary": "The approved proposal selects the destination.",
        "missing_information": ["A synthetic detail remains unknown."],
    }


def _fake_world_provider(monkeypatch, responses, *, reported_model=None):
    class Provider:
        name = "fake"

        def __init__(self):
            self.responses = list(responses)
            self.messages = []

        def generate(self, messages, model):
            self.messages.append(messages)
            return ModelResult(
                content=json.dumps(self.responses.pop(0)),
                latency_ms=1,
                request_id=f"transition-runtime-{len(self.messages)}",
                provider="fake",
                model=model,
                reported_model=reported_model,
                usage={"total_tokens": 3},
            )

    provider = Provider()
    monkeypatch.setattr(
        runtime_module.ModelRouter,
        "resolve",
        lambda *args, **kwargs: SimpleNamespace(provider="fake", base_url="", model="fake-world"),
    )
    monkeypatch.setattr(runtime_module, "_routed_provider", lambda *args, **kwargs: provider)
    return provider


def test_llm_world_resolver_repairs_initial_invalid_output_once():
    invalid = _world_response()
    invalid.pop("actor_observation")
    invalid["outcome_summary"] = "synthetic-private-canary"

    class Provider:
        name = "fake"

        def __init__(self):
            self.responses = [invalid, _world_response()]
            self.messages = []

        def generate(self, messages, model):
            self.messages.append(messages)
            return ModelResult(
                content=json.dumps(self.responses.pop(0)),
                latency_ms=1,
                request_id=f"initial-format-{len(self.messages)}",
                provider="fake",
                model=model,
                usage={"total_tokens": 3},
            )

    provider = Provider()
    resolver = LLMWorldResolver(provider, "fake-world")

    payload, result = resolver.resolve({})

    assert len(provider.messages) == 2
    assert payload["outcome"] == "UNRESOLVED"
    assert result.request_id == "initial-format-2"
    diagnostics = json.loads(provider.messages[1][-1]["content"])["validation_errors"]
    assert diagnostics == [{"path": "actor_observation", "type": "missing"}]
    assert "synthetic-private-canary" not in json.dumps(diagnostics)


def test_llm_world_resolver_contract_lists_exact_state_effect_enum_values():
    from app.models import StateDeltaDomain

    invalid = _world_response()
    invalid["state_effects"] = [{
        "effect_kind": "STATE_CHANGE",
        "target_type": "WORLD_ENTITY",
        "target_id": "synthetic-entity",
        "domain": "UNLISTED_DOMAIN",
        "operation": "SET",
        "path": "/profile/verified",
        "value": True,
        "reason": "synthetic schema fixture",
        "evidence": {"source": "synthetic"},
    }]
    corrected = json.loads(json.dumps(invalid))
    corrected["state_effects"][0]["domain"] = "WORLD_ENTITY_PROFILE"

    class Provider:
        name = "fake"

        def __init__(self):
            self.responses = [invalid, corrected]
            self.messages = []

        def generate(self, messages, model):
            self.messages.append(messages)
            return ModelResult(
                content=json.dumps(self.responses.pop(0)),
                latency_ms=1,
                request_id=f"domain-enum-{len(self.messages)}",
                provider="fake",
                model=model,
                usage={"total_tokens": 3},
            )

    provider = Provider()
    resolver = LLMWorldResolver(provider, "fake-world")
    payload, result = resolver.resolve({})

    assert result.request_id == "domain-enum-2"
    assert payload["state_effects"][0]["domain"] == "WORLD_ENTITY_PROFILE"
    repair = json.loads(provider.messages[1][-1]["content"])
    assert repair["validation_errors"] == [
        {"path": "state_effects.0.domain", "type": "enum"}
    ]
    assert repair["output_contract"]["StateEffect"]["domain"]["values"] == [
        item.value for item in StateDeltaDomain
    ]


def test_world_resolution_constraint_repair_gets_one_bounded_format_repair(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, _ = _pending_world_turn(session, project, actor, other, proposal, client)
    invalid_constraint_response = _world_response(canon_ids=["missing-canon-id"])
    invalid_format_response = _world_response()
    invalid_format_response.pop("public_observation")
    corrected_response = _world_response()

    class Provider:
        name = "fake"

        def __init__(self):
            self.responses = [invalid_constraint_response, invalid_format_response, corrected_response]
            self.messages = []

        def generate(self, messages, model):
            self.messages.append(messages)
            return ModelResult(
                content=json.dumps(self.responses.pop(0)),
                latency_ms=1,
                request_id=f"constraint-format-{len(self.messages)}",
                provider="fake",
                model=model,
                usage={"total_tokens": 3},
            )

    provider = Provider()
    usage_events = []
    monkeypatch.setattr(
        runtime_module.ModelRouter,
        "resolve",
        lambda *args, **kwargs: SimpleNamespace(provider="fake", base_url="", model="fake-world"),
    )
    monkeypatch.setattr(runtime_module, "_routed_provider", lambda *args, **kwargs: provider)

    result = WorldResolutionRuntimeService().resolve(
        session,
        project.id,
        take,
        proposal,
        ResolverMode.LLM,
        usage_collector=usage_events.append,
    )

    assert len(provider.messages) == 3
    assert result["resolution"].status == ResolutionStatus.UNRESOLVED
    assert [item["request_id"] for item in usage_events] == [
        "constraint-format-1",
        "constraint-format-2",
        "constraint-format-3",
    ]
    format_repair = json.loads(provider.messages[2][-1]["content"])
    assert format_repair["validation_errors"] == [
        {"path": "public_observation", "type": "missing"}
    ]


def test_terminal_world_resolution_output_error_is_redacted_and_usage_is_recorded(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, _ = _pending_world_turn(session, project, actor, other, proposal, client)
    invalid_constraint_response = _world_response(canon_ids=["missing-canon-id"])
    invalid_format_response = _world_response()
    invalid_format_response.pop("actor_observation")
    invalid_format_response["outcome_summary"] = "synthetic-private-canary"
    final_invalid_response = _world_response()
    final_invalid_response.pop("public_observation")
    final_invalid_response["outcome_summary"] = "another-private-canary"

    class Provider:
        name = "fake"

        def __init__(self):
            self.responses = [invalid_constraint_response, invalid_format_response, final_invalid_response]

        def generate(self, messages, model):
            index = 4 - len(self.responses)
            return ModelResult(
                content=json.dumps(self.responses.pop(0)),
                latency_ms=1,
                request_id=f"failed-format-{index}",
                provider="fake",
                model=model,
                usage={"total_tokens": 3},
            )

    provider = Provider()
    usage_events = []
    monkeypatch.setattr(
        runtime_module.ModelRouter,
        "resolve",
        lambda *args, **kwargs: SimpleNamespace(provider="fake", base_url="", model="fake-world"),
    )
    monkeypatch.setattr(runtime_module, "_routed_provider", lambda *args, **kwargs: provider)

    with pytest.raises(RuntimeFailure) as exc_info:
        WorldResolutionRuntimeService().resolve(
            session,
            project.id,
            take,
            proposal,
            ResolverMode.LLM,
            usage_collector=usage_events.append,
        )

    assert exc_info.value.code == "MODEL_OUTPUT_INVALID"
    session.flush()
    traces = session.scalars(select(ExecutionTrace)).all()
    assert len(traces) == 1
    trace = traces[0]
    assert trace.status == ExecutionStatus.BLOCKED
    assert trace.error_code == "MODEL_OUTPUT_INVALID"
    assert trace.request_id == "failed-format-3"
    assert trace.validation_report["output_error"] == {
        "phase": "constraint_repair_format_repair",
        "attempts": 2,
        "diagnostics": [{"path": "public_observation", "type": "missing"}],
    }
    trace_json = json.dumps(trace.validation_report)
    assert "synthetic-private-canary" not in trace_json
    assert "another-private-canary" not in trace_json
    assert [item["request_id"] for item in usage_events] == [
        "failed-format-1",
        "failed-format-2",
        "failed-format-3",
    ]


def test_world_resolver_credential_preflight_preserves_zero_accounted_calls(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, _ = _pending_world_turn(session, project, actor, other, proposal, client)
    usage_events = []

    monkeypatch.setattr(
        runtime_module.ModelRouter,
        "resolve",
        lambda *args, **kwargs: SimpleNamespace(provider="openai_compatible", base_url="", model="synthetic-model"),
    )

    def missing_vault(*_args, **_kwargs):
        raise ModelProviderError(MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED, accounted_calls=0)

    monkeypatch.setattr(runtime_module, "_routed_provider", missing_vault)

    with pytest.raises(RuntimeFailure) as exc_info:
        WorldResolutionRuntimeService().resolve(
            session,
            project.id,
            take,
            proposal,
            ResolverMode.LLM,
            usage_collector=usage_events.append,
        )

    assert exc_info.value.code == MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED
    assert exc_info.value.detail["accounted_calls"] == 0
    assert usage_events == [{
        "calls": 0,
        "provider": "openai_compatible",
        "model": "synthetic-model",
        "request_id": None,
        "usage_status": "NOT_SENT",
        "unknown_usage_calls": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "latency_ms": 0,
        "error_code": MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
        "retry_after": None,
    }]


def test_take_world_state_isolated_and_latest_fact_wins(session):
    from app.models import Project, ScenePerformance
    project = Project(name="p"); session.add(project); session.flush()
    first = ScenePerformance(project_id=project.id, scene_proposal_id="s1", take_number=1, proposal_context_fingerprint="x", mode=ResolverMode.HEURISTIC, participant_order=[], active_participant_ids=[])
    second = ScenePerformance(project_id=project.id, scene_proposal_id="s2", take_number=2, proposal_context_fingerprint="x", mode=ResolverMode.HEURISTIC, participant_order=[], active_participant_ids=[])
    session.add_all([first, second]); session.flush()
    for index, (performance, value) in enumerate(((first, False), (first, True), (second, False))):
        resolution = WorldResolution(project_id=project.id, performance_id=performance.id, performance_turn_id=f"turn-{performance.id}-{value}", resolver_mode=ResolverMode.HEURISTIC, world_context_fingerprint="w", status=ResolutionStatus.VALID, outcome="SUCCESS", outcome_summary="ok", objective_facts=[{"subject_type":"ENTITY","subject_id":"door","predicate":"open","value":value}], recipient_character_ids=[], canon_fact_ids_used=[], world_entity_ids_used=[], missing_information=[])
        resolution.created_at = datetime(2020, 1, 1) + timedelta(seconds=index)
        session.add(resolution)
    session.commit()
    assert PerformanceWorldStateBuilder().build(session, first.id)["facts"][0]["value"] is True
    assert PerformanceWorldStateBuilder().build(session, second.id)["facts"][0]["value"] is False


def test_world_context_excludes_unrelated_secret_canon(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    related = CanonFact(project_id=project.id, fact_type=CanonType.SECRET_CANON, proposition="related secret", data={"entity_id": location.id})
    unrelated = CanonFact(project_id=project.id, fact_type=CanonType.SECRET_CANON, proposition="unrelated secret", data={"entity_id": "other-entity"})
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    session.add_all([related, unrelated]); session.commit()
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    assert [item["id"] for item in context["canon"]] == [related.id]
    assert "director_reasoning_summary" not in json.dumps(context)


def test_world_resolution_rejects_unresolved_state_effect_path_before_persisting(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(
        session,
        take,
        turn,
        proposal,
        turn.world_resolution_request,
    )
    payload = WorldResolutionPayload.model_validate({
        "outcome": "SUCCESS",
        "outcome_summary": "合成状态路径回归",
        "objective_facts": [],
        "state_effects": [{
            "target_type": "CHARACTER",
            "target_id": actor.id,
            "domain": "CHARACTER_RELATIONSHIP",
            "operation": "SET",
            "path": "/relationships/unseen-person/trust",
            "value": 1,
            "reason": "synthetic regression fixture",
            "evidence": {"source": "synthetic"},
        }],
        "actor_observation": None,
        "public_observation": None,
        "canon_fact_ids_used": [],
        "world_entity_ids_used": [location.id],
        "resolution_basis_summary": None,
        "missing_information": [],
    })

    report = WorldResolutionConstraintChecker().validate(session, context, payload, project.id)

    assert not report["valid"]
    assert "STATE_DELTA_PATH_UNRESOLVED" in {item["code"] for item in report["issues"]}


def test_unresolved_world_result_cannot_include_state_effects(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    location.profile = {"opened": False}
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(
        session,
        project.id,
    )["fingerprint"]
    session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(
        session,
        take,
        turn,
        proposal,
        turn.world_resolution_request,
    )
    payload = WorldResolutionPayload.model_validate({
        **_world_response(),
        "world_entity_ids_used": [location.id],
        "state_effects": [{
            "target_type": "WORLD_ENTITY",
            "target_id": location.id,
            "domain": "WORLD_ENTITY_PROFILE",
            "operation": "SET",
            "path": "/profile/opened",
            "value": True,
            "reason": "synthetic unresolved-state regression",
            "evidence": {
                "request_kind": "INTERACT",
                "target_entity_id": location.id,
            },
        }],
    })

    report = WorldResolutionConstraintChecker().validate(
        session,
        context,
        payload,
        project.id,
    )

    assert not report["valid"]
    assert "INVALID_RESOLUTION_STATE" in {
        item["code"] for item in report["issues"]
    }

    class UnresolvedWithEffectResolver:
        def resolve(self, _context):
            return payload.model_dump(mode="json"), ModelResult(
                content="synthetic resolver output",
                latency_ms=1,
                request_id="synthetic-unresolved-effect",
                provider="heuristic",
                model="heuristic",
                usage={},
            )

    monkeypatch.setattr(
        runtime_module,
        "HeuristicWorldResolver",
        lambda: UnresolvedWithEffectResolver(),
    )
    runtime_result = WorldResolutionRuntimeService().resolve(
        session,
        project.id,
        take,
        proposal,
        ResolverMode.HEURISTIC,
    )

    from app.models import StateDeltaBatch
    assert runtime_result["resolution"].status == ResolutionStatus.REJECTED
    assert "INVALID_RESOLUTION_STATE" in {
        item["code"] for item in runtime_result["validation_report"]["issues"]
    }
    assert session.scalar(
        select(StateDeltaBatch.id).where(
            StateDeltaBatch.source_resolution_id == runtime_result["resolution"].id,
        )
    ) is None


def test_world_context_includes_public_facts_linked_to_the_active_location(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    fact = CanonFact(
        project_id=project.id,
        fact_type=CanonType.WORLD_FACT,
        proposition="The alarm panel records the model version and generation time.",
        data={"location_id": location.id, "alarm_id": "A-611"},
        locked=False,
    )
    session.add(fact)
    session.flush()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]
    session.add(proposal)
    session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)

    context = WorldResolutionContextBuilder().build(
        session,
        take,
        turn,
        proposal,
        turn.world_resolution_request,
    )

    assert fact.id in {item["id"] for item in context["canon"]}


def test_llm_resolution_repairs_invalid_canon_id_and_accepts_partial_evidence(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    fact = CanonFact(
        project_id=project.id,
        fact_type=CanonType.WORLD_FACT,
        proposition="Alarm A-611 has a verified model version.",
        data={"location_id": location.id, "alarm_id": "A-611"},
        locked=True,
    )
    session.add(fact)
    session.flush()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]
    session.add(proposal)
    session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)

    def resolution(canon_ids, *, wrapped_outcome=False, invalid_state_path=False):
        payload = {
            "outcome": "PARTIAL",
            "outcome_summary": "警报版本已核对，历史签名来源仍未知。",
            "objective_facts": [{
                "subject_type": "LOCATION",
                "subject_id": location.id,
                "predicate": "alarm_metadata_A-611",
                "value": {"model_version": "TIDE-11", "verified": True},
            }],
            "state_effects": ([{
                "target_type": "CHARACTER",
                "target_id": actor.id,
                "domain": "CHARACTER_RELATIONSHIP",
                "operation": "SET",
                "path": "/relationships/unseen-person/trust",
                "value": 1,
                "reason": "synthetic invalid-path fixture",
                "evidence": {"source": "synthetic"},
            }] if invalid_state_path else []),
            "actor_observation": "值班台显示 A-611 使用 TIDE-11，签名来源需要另行核对。",
            "public_observation": "A-611 的模型版本已核验，签名来源待查。",
            "canon_fact_ids_used": canon_ids,
            "world_entity_ids_used": [location.id],
            "resolution_basis_summary": "A-611 元数据与本地记录一致。",
            "missing_information": ["原始签名来源"],
        }
        if wrapped_outcome:
            payload["outcome"] = {"type": "PARTIAL"}
        return payload

    class RepairingProvider:
        name = "fake"

        def __init__(self):
            self.responses = [
                resolution(["incorrect-canon-id"], invalid_state_path=True),
                resolution([fact.id], invalid_state_path=True),
                resolution([fact.id], wrapped_outcome=True),
            ]
            self.calls = 0
            self.messages = []

        def generate(self, messages, model):
            self.calls += 1
            self.messages.append(messages)
            return ModelResult(
                content=json.dumps(self.responses.pop(0), ensure_ascii=False),
                latency_ms=1,
                request_id=f"fake-world-{self.calls}",
                provider="fake",
                model=model,
                usage={"total_tokens": 5},
            )

    provider = RepairingProvider()
    monkeypatch.setattr(
        runtime_module.ModelRouter,
        "resolve",
        lambda *args, **kwargs: SimpleNamespace(provider="fake", base_url="", model="fake-world"),
    )
    monkeypatch.setattr(runtime_module, "_routed_provider", lambda *args, **kwargs: provider)

    result = WorldResolutionRuntimeService().resolve(
        session,
        project.id,
        take,
        proposal,
        ResolverMode.LLM,
    )

    assert provider.calls == 3
    assert result["resolution"].status == ResolutionStatus.VALID
    assert getattr(result["resolution"].outcome, "value", result["resolution"].outcome) == "PARTIAL"
    assert result["resolution"].canon_fact_ids_used == [fact.id]
    assert result["resolution"].missing_information == ["原始签名来源"]
    assert result["resolution"].state_effects == []
    repair_payload = json.loads(provider.messages[1][-1]["content"])
    assert "STATE_DELTA_PATH_UNRESOLVED" in {
        item["code"] for item in repair_payload["validation_errors"]
    }
    assert "Remove each state_effect" in repair_payload["instruction"]
    second_repair_payload = json.loads(provider.messages[2][-1]["content"])
    assert "STATE_DELTA_PATH_UNRESOLVED" in {
        item["code"] for item in second_repair_payload["validation_errors"]
    }


def test_visible_world_observation_is_recalled_with_resolution_provenance(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    location.profile = {"initial_public_alarm_records": [{"alarm_id": "C-OLD"}]}
    session.add(location)
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]
    session.add(proposal)
    session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    observation = "C-OLD 显示签名缺失，生成时间字段为 2042-09-17 06:10。"
    resolution = WorldResolution(
        project_id=project.id,
        performance_id=take.id,
        performance_turn_id=turn.id,
        resolver_mode=ResolverMode.LLM,
        world_context_fingerprint="visible-observation-context",
        status=ResolutionStatus.VALID,
        outcome=ResolutionOutcome.PARTIAL,
        outcome_summary="确认可见的元数据，历史来源仍未知。",
        objective_facts=[],
        state_effects=[],
        actor_observation=observation,
        public_observation=None,
        recipient_character_ids=[actor.id],
        canon_fact_ids_used=[],
        world_entity_ids_used=[location.id],
        resolution_basis_summary="来自当前地点的结构化警报记录。",
        missing_information=["历史记录来源"],
    )
    session.add(resolution)
    session.commit()

    context = PerformanceCharacterContextBuilder().build(
        session,
        project.id,
        actor.id,
        proposal,
        take.id,
        [turn],
    )
    reference_id = f"world_observation:{resolution.id}:actor"
    reference = next(
        item for item in context["knowledge"]["KNOWN"]
        if item.get("knowledge_id") == reference_id
    )
    decision = CharacterDecision(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        character_id=actor.id,
        context_fingerprint=context["fingerprint"],
        decision_type=CharacterDecisionType.INVESTIGATE,
        intent="确认 C-OLD 元数据",
        chosen_action="继续查找来源记录",
        motivation="当前可见裁定显示签名缺失，时间戳异常",
        goal_refs=[],
        knowledge_used=[{
            "knowledge_id": reference_id,
            "proposition": observation,
            "accepted_statuses": ["KNOWN"],
        }],
        memory_refs=[],
        ability_refs=[],
        inventory_refs=[],
        relationship_factors={},
        perceived_risk=None,
        accepted_cost=None,
        expected_personal_result=None,
        uncertainties=[],
        refused_options=[],
        decision_summary="依据已显示的裁定继续核对。",
        status=CharacterDecisionStatus.DRAFT,
    )
    report = CharacterDecisionConstraintChecker().validate(session, context, decision)
    actor_view = ActorPerceptionSanitizer().sanitize(context)

    assert report.valid
    assert actor_view["scene"]["visible_entity_aliases"]["C-OLD"] == location.id
    assert any(item.get("knowledge_id") == reference_id for item in actor_view["knowledge"]["KNOWN"])


def test_heuristic_inspect_is_take_local_and_observation_routed(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    location.profile = {"inspectable": "a shallow scratch"}; session.add(location); session.commit()
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    raw, _ = HeuristicWorldResolver().resolve(context)
    assert raw["outcome"] == "SUCCESS" and raw["objective_facts"]
    resolution = WorldResolution(project_id=project.id, performance_id=take.id, performance_turn_id=turn.id, resolver_mode=ResolverMode.HEURISTIC, world_context_fingerprint=context["fingerprint"], status=ResolutionStatus.VALID, **raw)
    resolution.recipient_character_ids = WorldObservationRouter().recipients(take, turn, resolution)
    assert resolution.recipient_character_ids == sorted([actor.id, other.id])
    assert "objective_facts" not in json.dumps({"actor_observation": resolution.actor_observation})


def test_resolve_endpoint_valid_restores_running_without_turn_increment(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    location.profile = {"inspectable": "a shallow scratch"}; session.add(location); session.commit()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    response = client.post(f"/projects/{project.id}/performances/{take.id}/world/resolve", json={"mode": "HEURISTIC"})
    assert response.status_code == 201, response.json()
    body = response.json()
    assert body["resolution"]["status"] == "VALID"
    assert body["performance"]["status"] == "RUNNING"
    assert body["performance"]["turn_count"] == 1
    assert session.scalar(select(WorldResolution).where(WorldResolution.performance_turn_id == turn.id)) is not None


def test_unresolved_world_keeps_awaiting_world(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, _ = _pending_world_turn(session, project, actor, other, proposal, client)
    location.profile = {}; session.add(location); session.commit()
    response = client.post(f"/projects/{project.id}/performances/{take.id}/world/resolve", json={"mode": "HEURISTIC"})
    assert response.status_code == 201
    assert response.json()["resolution"]["status"] == "UNRESOLVED"
    assert response.json()["performance"]["status"] == "AWAITING_WORLD"


def test_target_character_context_is_objective_only(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    turn.world_resolution_request["target_character_id"] = other.id; session.add(turn); session.commit()
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    assert context["target_character"]["id"] == other.id
    rendered = json.dumps(context["target_character"])
    assert "knowledge" not in rendered and "memory" not in rendered and "goals" not in rendered


def test_fact_scope_requires_exact_subject_type(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    payload = {"outcome":"SUCCESS", "outcome_summary":"ok", "objective_facts":[{"subject_type":"SCENE", "subject_id":"wrong", "predicate":"x", "value":True}], "actor_observation":None, "public_observation":None, "canon_fact_ids_used":[], "world_entity_ids_used":[], "resolution_basis_summary":None, "missing_information":[]}
    report = WorldResolutionConstraintChecker().validate(session, context, __import__("app.world_resolution", fromlist=["WorldResolutionPayload"]).WorldResolutionPayload.model_validate(payload), project.id)
    assert any(issue["code"] == "INVALID_FACT_SUBJECT" for issue in report["issues"])


def test_resolution_retry_reuses_row_and_valid_cannot_retry(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    location.profile = {}; session.add(location); session.commit()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    first = client.post(f"/projects/{project.id}/performances/{take.id}/world/resolve", json={"mode":"HEURISTIC"})
    assert first.status_code == 201 and first.json()["resolution"]["status"] == "UNRESOLVED"
    resolution_id = first.json()["resolution"]["id"]
    location.profile = {"inspectable":"mark"}; session.add(location); session.commit()
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; take.proposal_context_fingerprint = proposal.context_fingerprint; session.add_all([proposal, take]); session.commit()
    second = client.post(f"/projects/{project.id}/performances/{take.id}/world/resolve", json={"mode":"HEURISTIC"})
    assert second.status_code == 201 and second.json()["resolution"]["id"] == resolution_id
    assert second.json()["resolution"]["status"] == "VALID"
    assert client.post(f"/projects/{project.id}/performances/{take.id}/world/resolve", json={"mode":"HEURISTIC"}).status_code == 409


def test_locked_structured_canon_contradiction_blocks(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    canon = CanonFact(project_id=project.id, fact_type=CanonType.CORE_CANON, proposition="door is locked", data={"subject_type":"ENTITY", "subject_id":location.id, "predicate":"locked", "value":True}, locked=True)
    session.add(canon); session.commit()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    payload = WorldResolutionPayload(outcome="FAILURE", outcome_summary="no", objective_facts=[{"subject_type":"ENTITY","subject_id":location.id,"predicate":"locked","value":False}], actor_observation=None, public_observation=None, canon_fact_ids_used=[], world_entity_ids_used=[location.id], resolution_basis_summary=None, missing_information=[])
    report = WorldResolutionConstraintChecker().validate(session, context, payload, project.id)
    assert any(item["code"] == "CANON_CONTRADICTION" for item in report["issues"])


def test_locked_secret_proposition_leak_is_blocked_but_basis_is_private(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    secret_text = "A corpse is behind the stone door."
    canon = CanonFact(project_id=project.id, fact_type=CanonType.SECRET_CANON, proposition=secret_text, data={"entity_id":location.id}, locked=True)
    session.add(canon); session.flush(); session.add(RevealConstraint(project_id=project.id, canon_fact_id=canon.id, status=RevealStatus.LOCKED, allowed_character_ids=[])); session.commit()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    payload = WorldResolutionPayload(outcome="FAILURE", outcome_summary="blocked", objective_facts=[], actor_observation=secret_text, public_observation=None, canon_fact_ids_used=[], world_entity_ids_used=[], resolution_basis_summary=secret_text, missing_information=[])
    report = WorldResolutionConstraintChecker().validate(session, context, payload, project.id)
    assert any(item["code"] == "OBSERVATION_LEAK" for item in report["issues"])
    safe = WorldResolutionPayload(**{**payload.model_dump(), "actor_observation":"The door is blocked.", "resolution_basis_summary":secret_text})
    assert not any(item["code"] == "OBSERVATION_LEAK" for item in WorldResolutionConstraintChecker().validate(session, context, safe, project.id)["issues"])


def test_world_context_sanitizer_recursively_removes_narrative_metadata():
    value = WorldContextSanitizer().sanitize({"actor":{"current_state":{"author_only":"x","ok":True}}, "location":{"profile":{"nested":{"director_only":"x","locked":True}}}, "canon":[{"data":{"narrative_only":"x","secret":"kept"}}], "scope":{}})
    rendered = json.dumps(value)
    assert "director_only" not in rendered and "author_only" not in rendered and "narrative_only" not in rendered and "locked" in rendered and "secret" in rendered


def test_research_settings_do_not_enter_world_context_or_fingerprint(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    first = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    project.research_settings = {"provider":"private","search_policy":"secret"}; session.add(project); session.commit()
    second = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    assert "provider" not in json.dumps(first) and "provider" not in json.dumps(second)
    assert first["fingerprint"] == second["fingerprint"]


def test_forbidden_reveal_id_is_normalized_to_proposition_without_lock(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    fact = CanonFact(project_id=project.id, fact_type=CanonType.SECRET_CANON, proposition="The king is already dead.", data={"entity_id":location.id}, locked=False)
    session.add(fact); session.commit(); proposal.forbidden_reveals = [fact.id]; session.add(proposal); session.commit()
    from app.director import DirectorContextBuilder
    proposal.context_fingerprint = DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    payload = WorldResolutionPayload(outcome="FAILURE", outcome_summary="x", objective_facts=[], actor_observation="The king is already dead.", public_observation=None, canon_fact_ids_used=[], world_entity_ids_used=[], resolution_basis_summary=None, missing_information=[])
    report = WorldResolutionConstraintChecker().validate(session, context, payload, project.id)
    assert any(item["code"] == "OBSERVATION_LEAK" for item in report["issues"])


def test_global_secret_world_rule_enters_context_but_narrative_metadata_does_not(session, monkeypatch):
    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    fact = CanonFact(project_id=project.id, fact_type=CanonType.SECRET_CANON, proposition="Dead people cannot naturally return.", data={"global_world_rule":True, "director_only":{"plot":"hidden"}}, locked=True)
    session.add(fact); session.commit(); proposal.context_fingerprint = __import__("app.director", fromlist=["DirectorContextBuilder"]).DirectorContextBuilder().build(session, project.id)["fingerprint"]; session.add(proposal); session.commit()
    take, turn = _pending_world_turn(session, project, actor, other, proposal, client)
    context = WorldResolutionContextBuilder().build(session, take, turn, proposal, turn.world_resolution_request)
    rendered = json.dumps(context)
    assert fact.id in rendered and "Dead people cannot naturally return." in rendered and "plot" not in json.dumps(WorldContextSanitizer().sanitize(context))


def test_approved_transition_updates_all_active_participant_locations_in_branch(session, monkeypatch):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.models import AutoDirectorRun, AutoDirectorRunStatus
    from app.state_delta import StateDeltaCandidateBuilder
    from app.state_delta_validation import StateDeltaValidator

    project, location, actor, other, proposal, client = approved_setup(session, monkeypatch)
    actor.current_state = {"location_id": "old-location"}
    other.current_state = {"location_id": "old-location"}
    proposal.proposal_type = ProposalType.TRANSITION
    proposal.participants = [actor.id, other.id]
    proposal.expected_progress = {"transition": {
        "participant_ids": [actor.id, other.id],
        "destination_location_id": location.id,
    }}
    proposal.context_fingerprint = "approved-archive-transition"
    session.add_all([actor, other, proposal])
    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key="approved-location-transition",
        status=AutoDirectorRunStatus.RUNNING,
    )
    session.add(run)
    session.flush()
    history_fingerprint = DirectorContextBuilder().build(
        session,
        project.id,
        planning_task={"location": location.name},
    )["current_history_fingerprint"]
    branch_service = ChapterWorldBranchService()
    branch = branch_service.get_or_create(
        session,
        project.id,
        run.id,
        1,
        history_fingerprint=history_fingerprint,
    )
    branch_service.activate(session, branch)
    performance = ScenePerformance(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        take_number=1,
        proposal_context_fingerprint=proposal.context_fingerprint,
        mode=ResolverMode.LLM,
        status=PerformanceStatus.AWAITING_WORLD,
        participant_order=[actor.id, other.id],
        active_participant_ids=[actor.id, other.id],
        max_turns=2,
        turn_count=1,
    )
    decision = CharacterDecision(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        character_id=actor.id,
        context_fingerprint="approved-archive-transition",
        decision_type=CharacterDecisionType.ACT,
        intent="inspect the archive catalogue",
        chosen_action="request supervised access",
        motivation="verify the signal record",
        decision_summary="Submit the archive request.",
        status=CharacterDecisionStatus.VALID,
    )
    session.add_all([performance, decision])
    session.flush()
    turn = ScenePerformanceTurn(
        project_id=project.id,
        performance_id=performance.id,
        sequence=1,
        actor_character_id=actor.id,
        actor_context_fingerprint="approved-archive-transition",
        character_decision_id=decision.id,
        action_visibility=ActionVisibility.PUBLIC,
        observable_action="submits an access request",
        spoken_content=None,
        recipient_character_ids=[other.id],
        requires_world_resolution=True,
        world_resolution_request={
            "kind": "INSPECT",
            "description": "request a supervised catalogue search",
            "target_entity_id": location.id,
            "target_character_id": None,
        },
        validation_result={},
    )
    session.add(turn)
    session.flush()

    context = WorldResolutionContextBuilder().build(
        session,
        performance,
        turn,
        proposal,
        turn.world_resolution_request,
    )
    assert context["approved_transition"]["destination_location_id"] == location.id
    assert set(context["scope"]["transition_character_ids"]) == {actor.id, other.id}

    payload = WorldResolutionPayload(
        outcome=ResolutionOutcome.PARTIAL,
        outcome_summary="The candidate scene places its participants at the approved location.",
        objective_facts=[WorldFactPayload(
            subject_type="CHARACTER",
            subject_id=actor.id,
            predicate="current_location_id",
            value="unapproved-location",
        )],
        state_effects=[StateEffectPayload(
            target_type="CHARACTER",
            target_id=actor.id,
            domain="CHARACTER_LOCATION",
            operation="SET",
            path="/current_state/location_id",
            value="unapproved-location",
            reason="synthetic conflicting resolver output",
            evidence={"source": "resolver"},
        )],
        actor_observation=None,
        public_observation=None,
        canon_fact_ids_used=[],
        world_entity_ids_used=[location.id],
        resolution_basis_summary="The approved chapter transition defines the scene destination.",
        missing_information=["The archive request still needs staff review."],
    )
    resolved = apply_approved_chapter_transition_effects(payload, context)

    assert {fact.subject_id for fact in resolved.objective_facts} == {actor.id, other.id}
    assert {effect.target_id for effect in resolved.state_effects} == {actor.id, other.id}
    assert all(effect.value == location.id for effect in resolved.state_effects)
    assert all(effect.operation.value == "UPSERT" for effect in resolved.state_effects)
    assert WorldResolutionConstraintChecker().validate(
        session,
        context,
        resolved,
        project.id,
    )["valid"]

    resolution = WorldResolution(
        project_id=project.id,
        performance_id=performance.id,
        performance_turn_id=turn.id,
        resolver_mode=ResolverMode.HEURISTIC,
        world_context_fingerprint=context["fingerprint"],
        status=ResolutionStatus.VALID,
        recipient_character_ids=[actor.id, other.id],
        **resolved.model_dump(mode="json"),
    )
    session.add(resolution)
    session.flush()
    batch, items, _ = StateDeltaCandidateBuilder().derive(session, project.id, resolution.id)
    validation = StateDeltaValidator().validate(session, project.id, batch.id)
    assert validation.report["valid"], validation.report["issues"]

    branch_service.apply_items(session, branch, items)
    assert branch_service.effective_object(session, actor).current_state["location_id"] == location.id
    assert branch_service.effective_object(session, other).current_state["location_id"] == location.id
    assert actor.current_state["location_id"] == "old-location"
    assert other.current_state["location_id"] == "old-location"

    later_decision = CharacterDecision(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        character_id=other.id,
        context_fingerprint="approved-archive-transition-later-turn",
        decision_type=CharacterDecisionType.ACT,
        intent="continue the supervised search",
        chosen_action="continue the search",
        motivation="follow the approved archive route",
        decision_summary="Continue the archive search.",
        status=CharacterDecisionStatus.VALID,
    )
    session.add(later_decision)
    session.flush()
    later_turn = ScenePerformanceTurn(
        project_id=project.id,
        performance_id=performance.id,
        sequence=2,
        actor_character_id=other.id,
        actor_context_fingerprint="approved-archive-transition-later-turn",
        character_decision_id=later_decision.id,
        action_visibility=ActionVisibility.PUBLIC,
        observable_action="continues the supervised search",
        spoken_content=None,
        recipient_character_ids=[actor.id],
        requires_world_resolution=True,
        world_resolution_request={"kind": "INSPECT", "description": "continue the supervised search", "target_entity_id": location.id, "target_character_id": None},
        validation_result={},
    )
    session.add(later_turn)
    session.flush()
    later_context = WorldResolutionContextBuilder().build(
        session,
        performance,
        later_turn,
        proposal,
        later_turn.world_resolution_request,
    )
    assert later_context["approved_transition"] is None
    assert later_context["scope"]["transition_character_ids"] == []


def test_runtime_normalizes_approved_transition_before_first_constraint_check(session, monkeypatch):
    project, location, actor, _, proposal, take, _ = _approved_transition_runtime_setup(session, monkeypatch)
    provider = _fake_world_provider(
        monkeypatch,
        [_approved_transition_response(location, actor)],
    )

    result = WorldResolutionRuntimeService().resolve(
        session,
        project.id,
        take,
        proposal,
        ResolverMode.LLM,
    )

    resolution = result["resolution"]
    assert len(provider.messages) == 1
    assert resolution.status == ResolutionStatus.VALID
    assert {fact["subject_id"] for fact in resolution.objective_facts} == set(proposal.participants)
    assert {effect["target_id"] for effect in resolution.state_effects} == set(proposal.participants)
    assert all(effect["value"] == location.id for effect in resolution.state_effects)
    assert all(effect["evidence"]["source"] == "APPROVED_CHAPTER_TRANSITION" for effect in resolution.state_effects)


def test_runtime_trace_persists_reported_model_separately_from_requested_model(session, monkeypatch):
    project, location, actor, _, proposal, take, _ = _approved_transition_runtime_setup(session, monkeypatch)
    _fake_world_provider(
        monkeypatch,
        [_approved_transition_response(location, actor)],
        reported_model="provider-world-v4",
    )

    result = WorldResolutionRuntimeService().resolve(
        session, project.id, take, proposal, ResolverMode.LLM,
    )
    trace = session.scalar(select(ExecutionTrace).where(
        ExecutionTrace.project_id == project.id,
        ExecutionTrace.stage == "WORLD_RESOLVER",
        ExecutionTrace.source_type == "SCENE_PERFORMANCE_TURN",
    ))

    assert result["resolution"].status == ResolutionStatus.VALID
    assert trace is not None and trace.status == ExecutionStatus.SUCCEEDED
    assert trace.model == "fake-world" and trace.reported_model == "provider-world-v4"
    assert trace.request_id == "transition-runtime-1"


def test_runtime_normalizes_again_after_world_constraint_repair(session, monkeypatch):
    project, location, actor, _, proposal, take, _ = _approved_transition_runtime_setup(session, monkeypatch)
    provider = _fake_world_provider(
        monkeypatch,
        [
            _approved_transition_response(location, actor, canon_ids=["synthetic-missing-canon"]),
            _approved_transition_response(location, actor),
        ],
    )

    result = WorldResolutionRuntimeService().resolve(
        session,
        project.id,
        take,
        proposal,
        ResolverMode.LLM,
    )

    resolution = result["resolution"]
    assert len(provider.messages) == 2
    assert resolution.status == ResolutionStatus.VALID
    assert {effect["target_id"] for effect in resolution.state_effects} == set(proposal.participants)
    assert all(effect["value"] == location.id for effect in resolution.state_effects)


def test_transition_normalizer_only_replaces_approved_location_changes(session, monkeypatch):
    project, location, actor, other, proposal, take, turn = _approved_transition_runtime_setup(session, monkeypatch)
    actor.current_state = {"location_id": location.id}
    proposal.expected_progress = {"transition": {
        "participant_ids": [actor.id],
        "destination_location_id": location.id,
    }}
    session.add_all([actor, proposal])
    session.commit()
    context = WorldResolutionContextBuilder().build(
        session,
        take,
        turn,
        proposal,
        turn.world_resolution_request,
    )
    raw = WorldResolutionPayload.model_validate(_approved_transition_response(location, actor))
    raw = raw.model_copy(update={
        "state_effects": [
            *raw.state_effects,
            StateEffectPayload(
                target_type="CHARACTER",
                target_id=other.id,
                domain="CHARACTER_LOCATION",
                operation="SET",
                path="/current_state/location_id",
                value="synthetic-unauthorized-location",
                reason="synthetic non-participant state claim",
                evidence={"source": "resolver"},
            ),
            StateEffectPayload(
                target_type="CHARACTER",
                target_id=actor.id,
                domain="CHARACTER_EMOTIONAL_STATE",
                operation="SET",
                path="/emotional_state/fear",
                value="synthetic fear",
                reason="synthetic participant emotion claim",
                evidence={"source": "resolver"},
            ),
            StateEffectPayload(
                target_type="CHARACTER",
                target_id=actor.id,
                domain="CHARACTER_CURRENT_STATE",
                operation="SET",
                path="/current_state/location_id",
                value="synthetic-wrong-domain-location",
                reason="synthetic wrong-domain location claim",
                evidence={"source": "resolver"},
            ),
        ],
    })

    normalized = apply_approved_chapter_transition_effects(raw, context)
    report = WorldResolutionConstraintChecker().validate(session, context, normalized, project.id)
    issue_codes = {item["code"] for item in report["issues"]}

    assert normalized is not raw
    assert normalized.objective_facts == []
    assert [effect.target_id for effect in normalized.state_effects] == [other.id, actor.id, actor.id]
    assert normalized.state_effects[-1].domain.value == "CHARACTER_CURRENT_STATE"
    assert normalized.state_effects[-1].path == "/current_state/location_id"
    assert "UNSUPPORTED_STATE_EFFECT" in issue_codes
    assert "UNSUPPORTED_TRANSITION_STATE_EFFECT" in issue_codes


def test_transition_normalizer_does_not_create_effects_without_authority_or_for_nonapplying_outcomes():
    transition_context = {"approved_transition": {
        "proposal_id": "synthetic-proposal",
        "destination_location_id": "synthetic-location",
        "participant_ids": ["synthetic-actor"],
        "participants": [{
            "character_id": "synthetic-actor",
            "current_location_id": "synthetic-old-location",
        }],
    }}
    success = WorldResolutionPayload.model_validate({
        **_world_response(),
        "outcome": "PARTIAL",
        "missing_information": ["synthetic unknown"],
    })
    no_authority = apply_approved_chapter_transition_effects(success, {"approved_transition": None})
    assert no_authority is success and no_authority.state_effects == []

    for outcome, missing in (("FAILURE", []), ("UNRESOLVED", ["synthetic unknown"])):
        payload = WorldResolutionPayload.model_validate({
            **_world_response(),
            "outcome": outcome,
            "missing_information": missing,
        })
        normalized = apply_approved_chapter_transition_effects(payload, transition_context)
        assert normalized is payload and normalized.state_effects == []
