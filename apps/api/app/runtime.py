"""Shared persisted Performance and WorldResolution runtime operations.

The HTTP API and the autonomous orchestrator intentionally use these operations
instead of maintaining independent turn or resolver semantics.  They do not
commit: their caller owns the transaction boundary.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .ai.errors import MODEL_OUTPUT_INVALID, ModelProviderError
from .ai.factory import get_model_provider
from .ai.provider import classify_usage
from .character_mind import ActorPerceptionSanitizer, CharacterDecisionConstraintChecker
from .director import DirectorContextBuilder
from .execution_trace import ExecutionTraceRecorder, stable_fingerprint
from .model_router import ModelRouter, ProviderCredentialResolver
from .models import (
    Character, CharacterDecision, CharacterDecisionStatus, ExecutionStage,
    PerformanceMode, PerformanceStatus, ResolverMode, ResolutionOutcome,
    ResolutionStatus, ScenePerformance, ScenePerformanceTurn, SceneProposal, ProjectModelConfig,
    WorldEntity, WorldResolution,
)
from .performance import (
    HeuristicCharacterPerformer, LLMCharacterPerformer, PerformanceActionConstraintChecker,
    PerformanceActionPayload, PerformanceCharacterContextBuilder,
    PerformanceObservationRouter, PerformancePostTurnStateResolver, TurnScheduler,
)
from .recovery import RecoveryCandidateService
from .settings import get_settings
from .world_resolution import (
    HeuristicWorldResolver, LLMWorldResolver, WorldObservationRouter,
    WorldResolutionConstraintChecker, WorldResolutionContextBuilder,
    WorldResolutionOutputError, WorldResolutionPayload,
    apply_approved_chapter_transition_effects,
    is_author_accepted_unresolved_noop,
)


def _guarded_provider(db: Session, provider):
    guard = db.info.get("author_model_call_guard")
    if not guard:
        return provider

    class GuardedProvider:
        name = getattr(provider, "name", None)

        def generate(self, messages, model):
            try:
                guard(messages, model)
            except ModelProviderError as exc:
                exc.accounted_calls = 0
                raise
            return provider.generate(messages, model)

        def generate_stream(self, messages, model, on_delta):
            try:
                guard(messages, model)
            except ModelProviderError as exc:
                exc.accounted_calls = 0
                raise
            return provider.generate_stream(messages, model, on_delta)

    return GuardedProvider()


def _routed_provider(db: Session, settings, project_id: str, route):
    key = ProviderCredentialResolver().generation_key(db, project_id, settings)
    config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == project_id))
    return get_model_provider(
        settings, route.provider, route.base_url, key,
        timeout_seconds=config.request_timeout_seconds if config else None,
        max_retries=config.max_retries if config else 0,
        rate_limit_per_minute=config.rate_limit_per_minute if config else 0,
    )


def _emit_usage(
    collector: Callable[[dict[str, Any]], None] | None,
    result: Any = None,
    error: Exception | None = None,
    *,
    fallback_provider: str | None = None,
    fallback_model: str | None = None,
) -> None:
    if not collector:
        return
    source = result if result is not None else error
    calls = int(getattr(result, "attempts", 1) if result is not None else getattr(error, "accounted_calls", 1))
    usage = classify_usage(getattr(source, "usage", None), calls)
    collector({
        "calls": calls,
        "provider": getattr(result, "provider", None) or getattr(error, "provider", None) or fallback_provider,
        "model": getattr(result, "model", None) or getattr(error, "model", None) or fallback_model,
        "request_id": getattr(source, "request_id", None),
        **usage,
        "latency_ms": int(getattr(result, "latency_ms", 0) or 0),
        "error_code": getattr(error, "code", None),
        "retry_after": getattr(error, "retry_after", None),
    })


@dataclass
class RuntimeFailure(Exception):
    code: str
    detail: dict[str, Any] | None = None

    def __str__(self) -> str:
        return self.code


def _primary_issue(report: dict[str, Any]) -> str:
    codes = sorted(str(item.get("code")) for item in report.get("issues", []) if item.get("code"))
    return codes[0] if codes else "VALIDATION_BLOCKED"


def _last_model_result(component):
    results = getattr(component, "results", None)
    return results[-1] if results else None


def _block_world_output_error(trace, error: WorldResolutionOutputError) -> None:
    ExecutionTraceRecorder().block(
        trace,
        MODEL_OUTPUT_INVALID,
        validation_report={
            "output_error": {
                "phase": error.phase,
                "attempts": error.attempts,
                "diagnostics": error.diagnostics,
            }
        },
        latency_ms=getattr(error.result, "latency_ms", None),
        request_id=getattr(error.result, "request_id", None),
        reported_model=getattr(error.result, "reported_model", None),
    )


def persisted_turns(db: Session, performance_id: str) -> list[ScenePerformanceTurn]:
    return db.scalars(
        select(ScenePerformanceTurn)
        .where(ScenePerformanceTurn.performance_id == performance_id)
        .order_by(ScenePerformanceTurn.sequence, ScenePerformanceTurn.id)
    ).all()


def normalize_visible_nested_entity_targets(
    raw: dict[str, Any],
    context: dict[str, Any],
) -> list[dict[str, str]]:
    """Resolve a visible nested record ID to its owning world entity ID."""
    aliases = (context.get("scene") or {}).get("visible_entity_aliases") or {}
    if not isinstance(aliases, dict):
        return []

    normalized = []
    seen: set[tuple[str, str]] = set()
    decision = raw.get("decision") if isinstance(raw.get("decision"), dict) else {}
    action = raw.get("action") if isinstance(raw.get("action"), dict) else {}
    request = action.get("world_resolution_request") if isinstance(action.get("world_resolution_request"), dict) else {}
    for value in (
        decision.get("target_entity_id"),
        request.get("target_entity_id"),
    ):
        if not isinstance(value, str) or value not in aliases:
            continue
        entity_id = aliases[value]
        if not isinstance(entity_id, str) or not entity_id:
            continue
        if decision.get("target_entity_id") == value:
            decision["target_entity_id"] = entity_id
        if request.get("target_entity_id") == value:
            request["target_entity_id"] = entity_id
        item = (value, entity_id)
        if item not in seen:
            seen.add(item)
            normalized.append({"nested_record_id": value, "owning_entity_id": entity_id})
    return normalized


def visible_world_observation_references(
    raw: dict[str, Any],
    context: dict[str, Any],
) -> list[dict[str, str]]:
    decision = raw.get("decision") if isinstance(raw.get("decision"), dict) else {}
    valid_ids = {
        f"world_observation:{item.get('resolution_id')}:{item.get('visibility', '').lower()}"
        for item in ((context.get("scene") or {}).get("world_observations") or [])
        if item.get("resolution_id") and item.get("visibility") in {"ACTOR", "PUBLIC"}
    }
    references = []
    for reference in decision.get("knowledge_used") or []:
        if not isinstance(reference, dict):
            continue
        knowledge_id = reference.get("knowledge_id")
        if isinstance(knowledge_id, str) and knowledge_id in valid_ids:
            references.append({"knowledge_id": knowledge_id})
    return references


class PerformanceRuntimeService:
    """One persisted turn, with the same scheduler, context, routing and checks."""

    def step(self, db: Session, project_id: str, performance: ScenePerformance, proposal: SceneProposal, *, heuristic_performer=None, model_provider_factory=None, usage_collector: Callable[[dict[str, Any]], None] | None = None) -> dict[str, Any]:
        initial_status, initial_stop_reason = performance.status, performance.stop_reason
        if getattr(performance.status, "value", performance.status) == "READY":
            performance.status = PerformanceStatus.RUNNING
        if performance.status != PerformanceStatus.RUNNING:
            raise RuntimeFailure("PERFORMANCE_NOT_RUNNABLE", {"status": getattr(performance.status, "value", performance.status), "stop_reason": performance.stop_reason})
        current = DirectorContextBuilder().build(
            db,
            project_id,
            planning_task=(proposal.entry_state or {}).get("planning_task"),
        )
        context_changed = proposal.context_fingerprint != current["fingerprint"] or performance.proposal_context_fingerprint != current["fingerprint"]
        auto_director_context = bool((proposal.entry_state or {}).get("auto_director_run_id"))
        if context_changed and auto_director_context and performance.turn_count == 0:
            # The auto-director creates the proposal and performance in one
            # local transaction. Rebase the untouched checkpoint if the
            # derived history projection changed while that transaction was
            # flushed; after the first turn, the normal stale guard remains
            # strict.
            proposal.context_fingerprint = current["fingerprint"]
            performance.proposal_context_fingerprint = current["fingerprint"]
        elif context_changed:
            performance.status = PerformanceStatus.INVALIDATED
            performance.stop_reason = "STALE_PERFORMANCE"
            raise RuntimeFailure("STALE_PERFORMANCE", {"proposal": proposal.context_fingerprint, "performance": performance.proposal_context_fingerprint, "current": current["fingerprint"]})
        turns = persisted_turns(db, performance.id)
        sequences = [turn.sequence for turn in turns]
        if sequences != list(range(1, len(sequences) + 1)):
            raise RuntimeFailure("PERFORMANCE_TURN_SEQUENCE_INVALID")
        if performance.turn_count != len(turns):
            # The persisted ledger is authoritative; repair only the derived counter.
            performance.turn_count = len(turns)
        if performance.turn_count >= performance.max_turns:
            performance.status = PerformanceStatus.PAUSED
            performance.stop_reason = "TURN_LIMIT"
            return {"performance": performance, "turn": None, "decision": None, "paused": True}
        previous = db.get(CharacterDecision, turns[-1].character_decision_id) if turns else None
        resume_actor = None
        if turns and turns[-1].requires_world_resolution:
            resolution = db.scalar(select(WorldResolution).where(WorldResolution.performance_turn_id == turns[-1].id, WorldResolution.status == ResolutionStatus.VALID))
            if resolution:
                resume_actor = turns[-1].actor_character_id
        actor_id = resume_actor or TurnScheduler().next_actor(performance, turns, previous.target_character_id if previous else None)
        if not actor_id:
            performance.status = PerformanceStatus.PAUSED
            performance.stop_reason = "INSUFFICIENT_ACTIVE_PARTICIPANTS"
            return {"performance": performance, "turn": None, "decision": None, "paused": True}
        actor = db.get(Character, actor_id)
        if not actor or not actor.agent_enabled:
            performance.status = PerformanceStatus.PAUSED
            performance.stop_reason = "CHARACTER_AGENT_DISABLED"
            raise RuntimeFailure("CHARACTER_AGENT_DISABLED", {"character_id": actor_id})
        context = PerformanceCharacterContextBuilder().build(db, project_id, actor_id, proposal, performance.id, turns)
        trace = ExecutionTraceRecorder().start(
            db, project_id=project_id, stage=ExecutionStage.CHARACTER_ACTOR,
            source_type="SCENE_PERFORMANCE", source_id=performance.id,
            provider="HEURISTIC" if performance.mode == PerformanceMode.HEURISTIC else None,
            input_fingerprint=context["fingerprint"],
        )
        route_provider = None
        route_model = None
        resolver = None
        performer = None
        model_result = None
        try:
            if performance.mode == PerformanceMode.HEURISTIC:
                raw, model_result = (heuristic_performer or HeuristicCharacterPerformer)().perform(context)
            else:
                settings = get_settings()
                route = ModelRouter().resolve(db, project_id, settings, "CHARACTER")
                route_provider, route_model = route.provider, route.model
                trace.provider, trace.model = route.provider, route.model
                provider = model_provider_factory(settings, route.provider, route.base_url) if model_provider_factory else _routed_provider(db, settings, project_id, route)
                provider = _guarded_provider(db, provider)
                performer = LLMCharacterPerformer(provider, route.model)
                try:
                    raw, model_result = performer.perform(ActorPerceptionSanitizer().sanitize(context))
                finally:
                    for result in performer.results:
                        _emit_usage(usage_collector, result, fallback_provider=route_provider, fallback_model=route_model)
        except ModelProviderError as exc:
            _emit_usage(usage_collector, error=exc, fallback_provider=route_provider, fallback_model=route_model)
            prior_result = _last_model_result(performer)
            ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, reported_model=getattr(prior_result, "reported_model", None))
            performance.status, performance.stop_reason = initial_status, initial_stop_reason
            raise RuntimeFailure(exc.code, {
                "upstream_status": exc.upstream_status,
                "retry_after": exc.retry_after,
                "accounted_calls": exc.accounted_calls,
            }) from exc
        nested_entity_target_refs = normalize_visible_nested_entity_targets(raw, context)
        world_observation_refs = visible_world_observation_references(raw, context)
        try:
            action = PerformanceActionPayload.model_validate(raw["action"])
        except Exception as exc:
            ExecutionTraceRecorder().block(trace, MODEL_OUTPUT_INVALID, reported_model=getattr(model_result, "reported_model", None))
            raise RuntimeFailure(MODEL_OUTPUT_INVALID) from exc
        decision = CharacterDecision(project_id=project_id, scene_proposal_id=proposal.id, character_id=actor_id, context_fingerprint=context["fingerprint"], **raw["decision"])
        decision_report = CharacterDecisionConstraintChecker().validate(db, context, decision)
        action_report = PerformanceActionConstraintChecker().validate(db, context, proposal, decision, action, performance.active_participant_ids)
        valid = decision_report.valid and action_report.valid
        report = {"decision": decision_report.as_dict(), "action": action_report.as_dict()}
        if nested_entity_target_refs:
            report["nested_entity_target_refs"] = nested_entity_target_refs
        if world_observation_refs:
            report["world_observation_refs"] = world_observation_refs
        decision.status = CharacterDecisionStatus.VALID if valid else CharacterDecisionStatus.REJECTED
        db.add(decision)
        db.flush()
        recipients = PerformanceObservationRouter().recipients(
            action.visibility,
            [item for item in performance.participant_order if item in performance.active_participant_ids],
            actor_id,
            action.target_character_id,
        )
        turn = ScenePerformanceTurn(
            project_id=project_id, performance_id=performance.id, sequence=len(turns) + 1,
            actor_character_id=actor_id, actor_context_fingerprint=context["fingerprint"],
            character_decision_id=decision.id, action_visibility=action.visibility,
            observable_action=action.observable_action if valid else None,
            spoken_content=action.spoken_content if valid else None,
            recipient_character_ids=recipients if valid else [],
            requires_world_resolution=action.requires_world_resolution if valid else False,
            world_resolution_request=action.world_resolution_request.model_dump(mode="json") if valid and action.world_resolution_request else None,
            scene_beat_refs=action.scene_beat_refs if valid else [],
            validation_result=report,
        )
        db.add(turn)
        db.flush()
        performance.turn_count = len(turns) + 1
        if not valid:
            code = _primary_issue({"issues": report["decision"]["issues"] + report["action"]["issues"]})
            ExecutionTraceRecorder().block(trace, code, validation_report=report, reported_model=getattr(model_result, "reported_model", None))
            candidate = RecoveryCandidateService().create(
                db, project_id=project_id, trace=trace, candidate_type="CHARACTER_PERFORMANCE", payload=raw,
                context_fingerprint=context["fingerprint"],
                locator={"project_id": project_id, "proposal_id": proposal.id, "performance_id": performance.id, "actor_character_id": actor_id, "source_turn_id": turn.id, "source_decision_id": decision.id},
                error_code=code, validation_report=report, stage=ExecutionStage.CHARACTER_ACTOR.value,
                source_type="SCENE_PERFORMANCE", source_id=performance.id,
            )
            performance.status, performance.stop_reason = PerformanceStatus.PAUSED, "CHARACTER_DECISION_REJECTED"
            return {"performance": performance, "turn": turn, "decision": decision, "validation_report": report, "recovery_candidate_id": candidate.id}
        ExecutionTraceRecorder().succeed(trace, latency_ms=getattr(model_result, "latency_ms", None), request_id=getattr(model_result, "request_id", None), output_fingerprint=stable_fingerprint(raw), reported_model=getattr(model_result, "reported_model", None))
        PerformancePostTurnStateResolver().apply(performance, turns + [turn], turn, decision, action, db)
        return {"performance": performance, "turn": turn, "decision": decision, "validation_report": report}


class WorldResolutionRuntimeService:
    """One pending world request. Non-valid outcomes are durable audit rows."""

    def resolve(self, db: Session, project_id: str, performance: ScenePerformance, proposal: SceneProposal, mode: ResolverMode | str | None = None, *, heuristic_resolver=None, model_provider_factory=None, usage_collector: Callable[[dict[str, Any]], None] | None = None) -> dict[str, Any]:
        if performance.status != PerformanceStatus.AWAITING_WORLD:
            raise RuntimeFailure("PERFORMANCE_NOT_AWAITING_WORLD")
        turns = list(reversed(persisted_turns(db, performance.id)))
        turn = next((item for item in turns if item.requires_world_resolution and (not (row := db.scalar(select(WorldResolution).where(WorldResolution.performance_turn_id == item.id))) or (row.status in {ResolutionStatus.UNRESOLVED, ResolutionStatus.REJECTED} and not is_author_accepted_unresolved_noop(item, row)))), None)
        if not turn or not turn.world_resolution_request:
            raise RuntimeFailure("NO_PENDING_WORLD_REQUEST")
        request = turn.world_resolution_request
        if request.get("target_character_id"):
            target = db.get(Character, request["target_character_id"])
            if not target or target.project_id != project_id:
                raise RuntimeFailure("CROSS_PROJECT_REFERENCE")
            if target.id not in (performance.active_participant_ids or []):
                raise RuntimeFailure("INVALID_TARGET")
        if request.get("target_entity_id"):
            target = db.get(WorldEntity, request["target_entity_id"])
            if not target or target.project_id != project_id:
                raise RuntimeFailure("CROSS_PROJECT_REFERENCE" if target else "INVALID_ENTITY_REFERENCE")
        context = WorldResolutionContextBuilder().build(db, performance, turn, proposal, request)
        context_fingerprint = context["fingerprint"]
        try:
            mode = ResolverMode(mode or performance.mode.value)
        except ValueError as exc:
            raise RuntimeFailure("INVALID_RESOLVER_MODE") from exc
        trace = ExecutionTraceRecorder().start(
            db, project_id=project_id, stage=ExecutionStage.WORLD_RESOLVER,
            source_type="SCENE_PERFORMANCE_TURN", source_id=turn.id,
            provider="HEURISTIC" if mode == ResolverMode.HEURISTIC else None,
            input_fingerprint=context_fingerprint,
        )
        route_provider = None
        route_model = None
        resolver = None
        model_result = None
        try:
            if mode == ResolverMode.HEURISTIC:
                raw, model_result = (heuristic_resolver or HeuristicWorldResolver)().resolve(context)
            else:
                settings = get_settings()
                route = ModelRouter().resolve(db, project_id, settings, "WORLD")
                route_provider, route_model = route.provider, route.model
                trace.provider, trace.model = route.provider, route.model
                provider = model_provider_factory(settings, route.provider, route.base_url) if model_provider_factory else _routed_provider(db, settings, project_id, route)
                provider = _guarded_provider(db, provider)
                resolver = LLMWorldResolver(provider, route.model)
                try:
                    raw, model_result = resolver.resolve(context)
                finally:
                    for result in resolver.results:
                        _emit_usage(usage_collector, result, fallback_provider=route_provider, fallback_model=route_model)
            payload = WorldResolutionPayload.model_validate(raw)
        except ModelProviderError as exc:
            _emit_usage(usage_collector, error=exc, fallback_provider=route_provider, fallback_model=route_model)
            prior_result = _last_model_result(resolver)
            ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, reported_model=getattr(prior_result, "reported_model", None))
            raise RuntimeFailure(exc.code, {
                "upstream_status": exc.upstream_status,
                "retry_after": exc.retry_after,
                "accounted_calls": exc.accounted_calls,
            }) from exc
        except WorldResolutionOutputError as exc:
            _block_world_output_error(trace, exc)
            raise RuntimeFailure(MODEL_OUTPUT_INVALID, {"phase": exc.phase, "attempts": exc.attempts}) from exc
        except Exception as exc:
            prior_result = _last_model_result(resolver)
            ExecutionTraceRecorder().block(trace, MODEL_OUTPUT_INVALID, reported_model=getattr(prior_result, "reported_model", None))
            raise RuntimeFailure(MODEL_OUTPUT_INVALID) from exc
        fresh = WorldResolutionContextBuilder().build(db, performance, turn, proposal, request)
        if fresh["fingerprint"] != context_fingerprint:
            ExecutionTraceRecorder().block(trace, "WORLD_CONTEXT_STALE", reported_model=getattr(model_result, "reported_model", None))
            raise RuntimeFailure("WORLD_CONTEXT_STALE")
        # Approved chapter movement is engine-owned, including during a
        # recovered resolver attempt. Validate the exact payload we persist.
        payload = apply_approved_chapter_transition_effects(payload, fresh)
        report = WorldResolutionConstraintChecker().validate(db, fresh, payload, project_id)
        if not report["valid"] and mode == ResolverMode.LLM and resolver is not None:
            def repair_with_usage():
                first_repair_result = len(resolver.results)
                try:
                    return resolver.repair(payload, report, fresh)
                finally:
                    for result in resolver.results[first_repair_result:]:
                        _emit_usage(usage_collector, result, fallback_provider=route_provider, fallback_model=route_model)

            try:
                payload, repair_result = repair_with_usage()
            except ModelProviderError as exc:
                _emit_usage(usage_collector, error=exc, fallback_provider=route_provider, fallback_model=route_model)
                prior_result = _last_model_result(resolver)
                ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, reported_model=getattr(prior_result, "reported_model", None))
                raise RuntimeFailure(exc.code, {
                    "upstream_status": exc.upstream_status,
                    "retry_after": exc.retry_after,
                    "accounted_calls": exc.accounted_calls,
                }) from exc
            except WorldResolutionOutputError as exc:
                _block_world_output_error(trace, exc)
                raise RuntimeFailure(MODEL_OUTPUT_INVALID, {"phase": exc.phase, "attempts": exc.attempts}) from exc
            except Exception as exc:
                prior_result = _last_model_result(resolver)
                ExecutionTraceRecorder().block(trace, MODEL_OUTPUT_INVALID, reported_model=getattr(prior_result, "reported_model", None))
                raise RuntimeFailure(MODEL_OUTPUT_INVALID) from exc
            model_result = repair_result
            fresh = WorldResolutionContextBuilder().build(db, performance, turn, proposal, request)
            if fresh["fingerprint"] != context_fingerprint:
                ExecutionTraceRecorder().block(trace, "WORLD_CONTEXT_STALE", reported_model=getattr(model_result, "reported_model", None))
                raise RuntimeFailure("WORLD_CONTEXT_STALE")
            payload = apply_approved_chapter_transition_effects(payload, fresh)
            report = WorldResolutionConstraintChecker().validate(db, fresh, payload, project_id)
            issue_codes = {
                str(item.get("code"))
                for item in report.get("issues", [])
                if isinstance(item, dict) and item.get("code")
            }
            if not report["valid"] and "STATE_DELTA_PATH_UNRESOLVED" in issue_codes:
                try:
                    payload, repair_result = repair_with_usage()
                except ModelProviderError as exc:
                    _emit_usage(usage_collector, error=exc, fallback_provider=route_provider, fallback_model=route_model)
                    prior_result = _last_model_result(resolver)
                    ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, reported_model=getattr(prior_result, "reported_model", None))
                    raise RuntimeFailure(exc.code, {
                        "upstream_status": exc.upstream_status,
                        "retry_after": exc.retry_after,
                        "accounted_calls": exc.accounted_calls,
                    }) from exc
                except WorldResolutionOutputError as exc:
                    _block_world_output_error(trace, exc)
                    raise RuntimeFailure(MODEL_OUTPUT_INVALID, {"phase": exc.phase, "attempts": exc.attempts}) from exc
                except Exception as exc:
                    prior_result = _last_model_result(resolver)
                    ExecutionTraceRecorder().block(trace, MODEL_OUTPUT_INVALID, reported_model=getattr(prior_result, "reported_model", None))
                    raise RuntimeFailure(MODEL_OUTPUT_INVALID) from exc
                model_result = repair_result
                fresh = WorldResolutionContextBuilder().build(db, performance, turn, proposal, request)
                if fresh["fingerprint"] != context_fingerprint:
                    ExecutionTraceRecorder().block(trace, "WORLD_CONTEXT_STALE", reported_model=getattr(model_result, "reported_model", None))
                    raise RuntimeFailure("WORLD_CONTEXT_STALE")
                payload = apply_approved_chapter_transition_effects(payload, fresh)
                report = WorldResolutionConstraintChecker().validate(db, fresh, payload, project_id)
        status = ResolutionStatus.VALID if report["valid"] and payload.outcome != ResolutionOutcome.UNRESOLVED else (ResolutionStatus.UNRESOLVED if report["valid"] else ResolutionStatus.REJECTED)
        resolution = db.scalar(select(WorldResolution).where(WorldResolution.performance_turn_id == turn.id))
        if resolution and resolution.status == ResolutionStatus.VALID:
            raise RuntimeFailure("WORLD_ALREADY_RESOLVED")
        values = dict(project_id=project_id, performance_id=performance.id, performance_turn_id=turn.id, resolver_mode=mode, world_context_fingerprint=context_fingerprint, status=status, **payload.model_dump(mode="json"))
        if resolution:
            for key, value in values.items():
                if key not in {"project_id", "performance_id", "performance_turn_id"}:
                    setattr(resolution, key, value)
        else:
            resolution = WorldResolution(**values)
        resolution.recipient_character_ids = WorldObservationRouter().recipients(performance, turn, resolution)
        db.add(resolution)
        db.flush()
        if status == ResolutionStatus.VALID:
            ExecutionTraceRecorder().succeed(trace, latency_ms=getattr(model_result, "latency_ms", None), request_id=getattr(model_result, "request_id", None), output_fingerprint=stable_fingerprint(payload.model_dump(mode="json")), reported_model=getattr(model_result, "reported_model", None))
            performance.status, performance.stop_reason = PerformanceStatus.RUNNING, None
            candidate = None
        else:
            code = "WORLD_INFORMATION_MISSING" if status == ResolutionStatus.UNRESOLVED else _primary_issue(report)
            ExecutionTraceRecorder().block(trace, code, validation_report=report, reported_model=getattr(model_result, "reported_model", None))
            candidate = RecoveryCandidateService().create(
                db, project_id=project_id, trace=trace, candidate_type="WORLD_RESOLUTION", payload=payload.model_dump(mode="json"),
                context_fingerprint=context_fingerprint,
                locator={"project_id": project_id, "proposal_id": proposal.id, "performance_id": performance.id, "performance_turn_id": turn.id, "world_resolution_id": resolution.id},
                error_code=code, validation_report=report, stage=ExecutionStage.WORLD_RESOLVER.value,
                source_type="SCENE_PERFORMANCE_TURN", source_id=turn.id,
            )
            performance.status = PerformanceStatus.AWAITING_WORLD
            performance.stop_reason = "WORLD_INFORMATION_MISSING" if status == ResolutionStatus.UNRESOLVED else "WORLD_RESOLUTION_REJECTED"
        return {"performance": performance, "resolution": resolution, "validation_report": report, "recovery_candidate_id": candidate.id if candidate else None}
