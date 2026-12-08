"""Take-local objective world resolution. Never mutates formal world state."""
import hashlib
import json
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session
from .ai.provider import ModelProvider, ModelResult
from .llm_actor import DecisionPayloadParseError, _extract_single_json_object, _validation_diagnostics
from .models import CanonFact, CanonType, Character, ProposalType, ResolutionOutcome, ResolutionStatus, RevealConstraint, RevealStatus, ScenePerformance, ScenePerformanceTurn, StateDeltaDomain, StateDeltaOperation, StateDeltaTargetType, WorldEntity, WorldResolution
from .state_effect_contract import StateEffectPayload


AUTHOR_ACCEPTED_UNRESOLVED_MARKER = "author_accepted_unresolved_world_resolution"
AUTHOR_ACCEPTED_UNRESOLVED_MODE = "NO_OP_WHEN_NO_FACTS_OR_EFFECTS"
AUTHOR_ACCEPTED_UNRESOLVED_REASON = "AUTHOR_CONFIRMED_PRESERVE_UNRESOLVED_FACTS"


def is_author_accepted_unresolved_noop(
    turn: ScenePerformanceTurn,
    resolution: WorldResolution | None,
    *,
    allow_legacy_missing_reason: bool = False,
) -> bool:
    validation = turn.validation_result if isinstance(turn.validation_result, dict) else {}
    marker = validation.get(AUTHOR_ACCEPTED_UNRESOLVED_MARKER)
    reason_matches = bool(
        marker
        and (
            marker.get("reason_code") == AUTHOR_ACCEPTED_UNRESOLVED_REASON
            or (allow_legacy_missing_reason and marker.get("reason_code") is None)
        )
    )
    return bool(
        isinstance(marker, dict)
        and marker.get("authorized") is True
        and bool(marker.get("auto_director_run_id"))
        and marker.get("mode") == AUTHOR_ACCEPTED_UNRESOLVED_MODE
        and reason_matches
        and marker.get("resolution_id") == getattr(resolution, "id", None)
        and marker.get("performance_turn_id") == turn.id
        and marker.get("chapter_number")
        and marker.get("plan_id")
        and marker.get("branch_id")
        and resolution is not None
        and getattr(resolution.status, "value", resolution.status) == ResolutionStatus.UNRESOLVED.value
        and getattr(resolution.outcome, "value", resolution.outcome) == ResolutionOutcome.UNRESOLVED.value
        and bool(resolution.missing_information or [])
        and not (resolution.objective_facts or [])
        and not (resolution.state_effects or [])
    )


class WorldFactPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    subject_type: Literal["ENTITY", "CHARACTER", "LOCATION", "SCENE"]
    subject_id: str
    predicate: str
    value: Any


class WorldResolutionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    outcome: ResolutionOutcome
    outcome_summary: str
    objective_facts: list[WorldFactPayload]
    state_effects: list[StateEffectPayload] = Field(default_factory=list)
    actor_observation: str | None
    public_observation: str | None
    canon_fact_ids_used: list[str]
    world_entity_ids_used: list[str]
    resolution_basis_summary: str | None
    missing_information: list[str]

    @field_validator("outcome", mode="before")
    @classmethod
    def normalize_wrapped_outcome(cls, value: Any) -> Any:
        if isinstance(value, dict) and set(value) == {"type"}:
            wrapped = value.get("type")
            if isinstance(wrapped, str) and wrapped in {item.value for item in ResolutionOutcome}:
                return wrapped
        return value


class WorldResolutionOutputError(Exception):
    """A received resolver response failed JSON or output-contract validation."""

    def __init__(self, phase: str, diagnostics: list[dict[str, str]], attempts: int, result: ModelResult):
        super().__init__("WORLD_RESOLVER_OUTPUT_INVALID")
        self.phase = phase
        self.diagnostics = diagnostics
        self.attempts = attempts
        self.result = result


def _safe_output_diagnostics(error: Exception) -> list[dict[str, str]]:
    if isinstance(error, DecisionPayloadParseError):
        values = error.diagnostics
    elif isinstance(error, ValidationError):
        values = _validation_diagnostics(error)
    else:
        return [{"path": "$", "type": type(error).__name__}]
    return [
        {"path": str(item.get("path") or "$"), "type": str(item.get("type") or "unknown")}
        for item in values
        if isinstance(item, dict)
    ]


def _parse_world_resolution_output(content: str) -> WorldResolutionPayload:
    raw = _extract_single_json_object(content)
    return WorldResolutionPayload.model_validate(raw)


def world_resolution_contract() -> dict[str, Any]:
    return {
        "fields": {
            "outcome": {"type": "enum", "values": [item.value for item in ResolutionOutcome]},
            "outcome_summary": "string",
            "objective_facts": "WorldFact[]",
            "state_effects": "StateEffect[]",
            "actor_observation": "string|null",
            "public_observation": "string|null",
            "canon_fact_ids_used": "string[]",
            "world_entity_ids_used": "string[]",
            "resolution_basis_summary": "string|null",
            "missing_information": "string[]",
        },
        "WorldFact": {
            "subject_type": ["ENTITY", "CHARACTER", "LOCATION", "SCENE"],
            "subject_id": "string",
            "predicate": "string",
            "value": "JSON value",
        },
        "StateEffect": {
            "effect_kind": {"type": "enum", "values": ["STATE_CHANGE"]},
            "target_type": {"type": "enum", "values": [item.value for item in StateDeltaTargetType]},
            "target_id": "string",
            "domain": {"type": "enum", "values": [item.value for item in StateDeltaDomain]},
            "operation": {"type": "enum", "values": [item.value for item in StateDeltaOperation]},
            "path": "RFC6901 JSON pointer",
            "value": "JSON value",
            "reason": "non-empty string, at most 1000 characters",
            "evidence": "non-empty object",
        },
        "rules": [
            "All fields are required except state_effects, which defaults to [].",
            "Every enum must use an exact value listed in its enum values.",
            "Observation-only resolutions use state_effects=[].",
            "Only effects directly caused by this resolution are allowed.",
            "State effects never modify Canon and must not be inferred from prose.",
            "Every effect requires explicit structured evidence.",
            "UNRESOLVED requires missing_information and no objective facts.",
            "PARTIAL may contain confirmed objective facts together with missing_information for unresolved details.",
            "Every canon_fact_ids_used value must exactly match an ID in world_context.canon.",
        ],
    }


def world_context_fingerprint(context: dict[str, Any]) -> str:
    payload = {key: value for key, value in context.items() if key != "fingerprint"}
    stable = json.dumps(payload, ensure_ascii=True, sort_keys=True, separators=(",", ":"), default=str)
    return f"world-context-v1:{hashlib.sha256(stable.encode()).hexdigest()}"


def _entity_view(entity: WorldEntity | None) -> dict[str, Any] | None:
    return {"id": entity.id, "name": entity.name, "profile": entity.profile} if entity else None


class PerformanceWorldStateBuilder:
    def build(self, session: Session, performance_id: str) -> dict[str, Any]:
        rows = session.execute(select(WorldResolution, ScenePerformanceTurn.sequence).outerjoin(ScenePerformanceTurn, WorldResolution.performance_turn_id == ScenePerformanceTurn.id).where(WorldResolution.performance_id == performance_id, WorldResolution.status == ResolutionStatus.VALID).order_by(ScenePerformanceTurn.sequence, WorldResolution.created_at, WorldResolution.id)).all()
        state: dict[str, dict[str, Any]] = {}
        for resolution, _ in rows:
            for fact in resolution.objective_facts:
                state[f"{fact['subject_type']}:{fact['subject_id']}:{fact['predicate']}"] = fact
        return {"facts": sorted(state.values(), key=lambda item: (item["subject_type"], item["subject_id"], item["predicate"]))}


class WorldResolutionContextBuilder:
    def build(self, session: Session, performance: ScenePerformance, turn: ScenePerformanceTurn, proposal: Any, request: dict[str, Any]) -> dict[str, Any]:
        from .chapter_world_branch import ChapterWorldBranchService
        branch_view = ChapterWorldBranchService()
        actor = branch_view.effective_object(session, session.get(Character, turn.actor_character_id))
        location = branch_view.effective_object(session, session.get(WorldEntity, proposal.location_id)) if proposal.location_id else None
        target_entity = branch_view.effective_object(session, session.get(WorldEntity, request.get("target_entity_id"))) if request.get("target_entity_id") else None
        target_character = branch_view.effective_object(session, session.get(Character, request.get("target_character_id"))) if request.get("target_character_id") else None
        active = set(performance.active_participant_ids or [])
        if not target_character or target_character.project_id != performance.project_id or target_character.id not in active:
            target_character = None
        approved_transition = None
        transition = (proposal.expected_progress or {}).get("transition") or {}
        if (
            getattr(proposal.proposal_type, "value", proposal.proposal_type) == ProposalType.TRANSITION.value
            and proposal.location_id
            and transition.get("destination_location_id") == proposal.location_id
        ):
            transition_participants = {
                item for item in (transition.get("participant_ids") or [])
                if item in active and item in set(proposal.participants or [])
            }
            if transition_participants:
                participant_rows = [
                    branch_view.effective_object(session, session.get(Character, character_id))
                    for character_id in sorted(transition_participants)
                ]
                approved_transition = {
                    "proposal_id": proposal.id,
                    "destination_location_id": proposal.location_id,
                    "participants": [
                        {
                            "character_id": item.id,
                            "current_location_id": (item.current_state or {}).get("location_id"),
                        }
                        for item in participant_rows
                        if item and item.project_id == performance.project_id
                    ],
                }
                approved_transition["participant_ids"] = [
                    item["character_id"]
                    for item in approved_transition["participants"]
                ]
                prior_resolutions = session.scalars(select(WorldResolution).where(
                    WorldResolution.performance_id == performance.id,
                    WorldResolution.status == ResolutionStatus.VALID,
                    WorldResolution.performance_turn_id != turn.id,
                )).all()
                transition_already_applied = any(
                    isinstance(effect, dict)
                    and isinstance(effect.get("evidence"), dict)
                    and effect["evidence"].get("source") == "APPROVED_CHAPTER_TRANSITION"
                    and effect["evidence"].get("proposal_id") == proposal.id
                    for prior in prior_resolutions
                    for effect in (prior.state_effects or [])
                )
                if transition_already_applied:
                    approved_transition = None
        project = branch_view.effective_object(session, session.get(__import__("app.models", fromlist=["Project"]).Project, performance.project_id))
        scope = {"project_id": performance.project_id, "performance_id": performance.id, "performance_turn_id": turn.id, "actor_character_id": turn.actor_character_id, "target_character_id": target_character.id if target_character else None, "location_id": location.id if location else None, "transition_character_ids": [item["character_id"] for item in (approved_transition or {}).get("participants", [])]}
        allowed_entities = {item.id for item in (location, target_entity) if item and item.project_id == performance.project_id}
        scope_ids = allowed_entities | {turn.actor_character_id} | ({target_character.id} if target_character else set())
        canon = session.scalars(select(CanonFact).where(CanonFact.project_id == performance.project_id).order_by(CanonFact.id)).all()
        def relevant(fact: CanonFact) -> bool:
            data = fact.data or {}
            refs = {data.get("entity_id"), data.get("location_id"), data.get("character_id"), data.get("subject_id")} | set(data.get("entity_ids", [])) | set(data.get("character_ids", []))
            refs.discard(None)
            if fact.fact_type == CanonType.SECRET_CANON:
                return bool(refs & scope_ids) or bool(data.get("global_world_rule"))
            return bool(refs & scope_ids) or bool(data.get("global_world_rule"))
        current_world_time = project.current_world_time if project else None
        if hasattr(current_world_time, "isoformat"):
            current_world_time = current_world_time.isoformat()
        context = {"scope": scope, "project": {"current_world_time": current_world_time}, "request": request, "attempt": {"actor_character_id": turn.actor_character_id, "observable_action": turn.observable_action, "target_entity_id": request.get("target_entity_id"), "target_character_id": request.get("target_character_id")}, "location": _entity_view(location), "target_entity": _entity_view(target_entity), "target_character": {"id": target_character.id, "current_state": target_character.current_state, "physical_state": target_character.physical_state, "abilities": target_character.abilities, "inventory": target_character.inventory} if target_character else None, "actor": {"id": actor.id, "current_state": actor.current_state, "physical_state": actor.physical_state, "abilities": actor.abilities, "inventory": actor.inventory} if actor else None, "approved_transition": approved_transition, "allowed_world_entity_ids": sorted(allowed_entities), "canon": [{"id": item.id, "proposition": item.proposition, "fact_type": item.fact_type.value, "locked": item.locked, "data": item.data} for item in canon if relevant(item)], "take_state": PerformanceWorldStateBuilder().build(session, performance.id)}
        canon_by_id = {item.id: item for item in canon}
        forbidden_ids, forbidden_propositions = set(), set()
        for value in proposal.forbidden_reveals or []:
            fact = canon_by_id.get(value)
            if fact:
                forbidden_ids.add(fact.id); forbidden_propositions.add(fact.proposition)
            else:
                forbidden_propositions.add(value)
        context["forbidden_canon_ids"] = sorted(forbidden_ids)
        context["forbidden_propositions"] = sorted(forbidden_propositions)
        resolver_view = WorldContextSanitizer().sanitize(context)
        context["fingerprint"] = world_context_fingerprint({"resolver_view": resolver_view, "constraints": {"forbidden_canon_ids": context["forbidden_canon_ids"], "forbidden_propositions": context["forbidden_propositions"], "locked_structured_canon": sorted([{"id": item["id"], "data": WorldContextSanitizer()._clean(item["data"])} for item in context["canon"] if item["locked"] and isinstance(item["data"], dict) and {"subject_id", "predicate", "value"}.issubset(item["data"])], key=lambda item: item["id"])}})
        return context


class WorldContextSanitizer:
    def sanitize(self, context: dict[str, Any]) -> dict[str, Any]:
        allowed = ("scope", "project", "request", "attempt", "location", "target_entity", "target_character", "actor", "approved_transition", "allowed_world_entity_ids", "canon", "take_state")
        return {key: self._clean(context[key]) for key in allowed if key in context}

    def _clean(self, value: Any) -> Any:
        blocked = {"director_only", "writer_only", "author_only", "narrative_only", "director_reasoning_summary", "scene_goal", "planned_pressure", "expected_progress", "possible_outcomes", "story_goal", "chapter_goal"}
        if isinstance(value, dict):
            return {key: self._clean(item) for key, item in value.items() if key not in blocked}
        if isinstance(value, list):
            return [self._clean(item) for item in value]
        return value


def apply_approved_chapter_transition_effects(
    payload: WorldResolutionPayload,
    context: dict[str, Any],
) -> WorldResolutionPayload:
    transition = context.get("approved_transition")
    if not transition or payload.outcome not in {ResolutionOutcome.SUCCESS, ResolutionOutcome.PARTIAL}:
        return payload

    destination_id = transition["destination_location_id"]
    objective_facts = list(payload.objective_facts)
    state_effects = list(payload.state_effects)
    for participant in transition.get("participants", []):
        character_id = participant.get("character_id")
        if not character_id:
            continue
        # The proposal owns this location change. Remove resolver-authored
        # location claims for every approved participant, then add only the
        # exact authorized move when the participant is not already there.
        # Other effects remain untouched and are still subject to validation.
        state_effects = [
            item for item in state_effects
            if not (
                item.target_type.value == "CHARACTER"
                and item.target_id == character_id
                and item.domain.value == "CHARACTER_LOCATION"
                and item.path == "/current_state/location_id"
            )
        ]
        objective_facts = [
            fact for fact in objective_facts
            if not (
                fact.subject_type == "CHARACTER"
                and fact.subject_id == character_id
                and fact.predicate == "current_location_id"
            )
        ]
        if participant.get("current_location_id") == destination_id:
            continue
        objective_facts.append(WorldFactPayload(
            subject_type="CHARACTER",
            subject_id=character_id,
            predicate="current_location_id",
            value=destination_id,
        ))
        state_effects.append(StateEffectPayload(
            target_type="CHARACTER",
            target_id=character_id,
            domain="CHARACTER_LOCATION",
            operation="UPSERT",
            path="/current_state/location_id",
            value=destination_id,
            reason="The approved chapter transition places its participants at the selected scene location.",
            evidence={
                "source": "APPROVED_CHAPTER_TRANSITION",
                "proposal_id": transition["proposal_id"],
                "destination_location_id": destination_id,
                "participant_id": character_id,
            },
        ))
    return payload.model_copy(update={"objective_facts": objective_facts, "state_effects": state_effects})


class HeuristicWorldResolver:
    def resolve(self, context: dict[str, Any]) -> tuple[dict[str, Any], ModelResult | None]:
        request, entity = context["request"], context.get("target_entity") or context.get("location")
        if not entity: return _unresolved("No resolvable entity is present.", "target entity"), None
        profile = entity.get("profile") or {}
        if request.get("kind") == "INSPECT" and profile.get("inspectable") is not None:
            value = profile["inspectable"]
            return {"outcome":"SUCCESS", "outcome_summary":"The inspection attempt completed.", "objective_facts":[{"subject_type":"ENTITY", "subject_id":entity["id"], "predicate":"inspection.result", "value":value}], "state_effects":[], "actor_observation":str(value), "public_observation":"The character examines the entity.", "canon_fact_ids_used":[], "world_entity_ids_used":[entity["id"]], "resolution_basis_summary":"The entity exposes an explicitly structured inspectable profile.", "missing_information":[]}, None
        if request.get("kind") == "INTERACT" and profile.get("openable") is True and profile.get("opened") is False and profile.get("locked") is False:
            return {"outcome":"SUCCESS", "outcome_summary":"The entity opens.", "objective_facts":[{"subject_type":"ENTITY", "subject_id":entity["id"], "predicate":"opened", "value":True}], "state_effects":[{"target_type":"WORLD_ENTITY", "target_id":entity["id"], "domain":"WORLD_ENTITY_PROFILE", "operation":"SET", "path":"/profile/opened", "value":True, "reason":"The structured interaction opens an explicitly openable entity.", "evidence":{"request_kind":"INTERACT", "target_entity_id":entity["id"]}}], "actor_observation":"The entity opens.", "public_observation":"The entity opens.", "canon_fact_ids_used":[], "world_entity_ids_used":[entity["id"]], "resolution_basis_summary":"The entity is explicitly openable, unlocked, and closed.", "missing_information":[]}, None
        if request.get("kind") == "INTERACT" and profile.get("locked") is True:
            return {"outcome":"FAILURE", "outcome_summary":"The interaction did not change the entity.", "objective_facts":[{"subject_type":"ENTITY", "subject_id":entity["id"], "predicate":"locked", "value":True}], "state_effects":[], "actor_observation":"The mechanism resists the attempt.", "public_observation":"The attempted interaction produces no visible change.", "canon_fact_ids_used":[], "world_entity_ids_used":[entity["id"]], "resolution_basis_summary":"The entity profile explicitly marks it locked.", "missing_information":[]}, None
        if request.get("kind") == "MOVE":
            return {"outcome":"SUCCESS", "outcome_summary":"The character moves within the established location.", "objective_facts":[{"subject_type":"LOCATION", "subject_id":entity["id"], "predicate":"movement.observed", "value":True}], "state_effects":[], "actor_observation":"The character follows an available path through the location.", "public_observation":"Movement within the established location is observed.", "canon_fact_ids_used":[], "world_entity_ids_used":[entity["id"]], "resolution_basis_summary":"The location is an established world entity; this records movement only.", "missing_information":[]}, None
        return _unresolved("The supplied world state cannot determine this result.", "structured resolution rule", [entity["id"]]), None


def _unresolved(summary: str, missing: str, entities: list[str] | None = None) -> dict[str, Any]:
    return {"outcome":"UNRESOLVED", "outcome_summary":summary, "objective_facts":[], "state_effects":[], "actor_observation":None, "public_observation":None, "canon_fact_ids_used":[], "world_entity_ids_used":entities or [], "resolution_basis_summary":None, "missing_information":[missing]}


class LLMWorldResolver:
    system_prompt = "You are the objective world resolution engine. Do not invent facts or choose dramatic outcomes. Use exact canon and entity IDs from world_context. Return UNRESOLVED when no requested fact can be established. Return PARTIAL when some facts are confirmed and other requested details remain unknown, listing both confirmed facts and missing information. Return only required JSON."
    def __init__(self, provider: ModelProvider, model: str):
        self.provider, self.model, self.results = provider, model, []
        self.messages: list[dict[str, str]] = []
        self.last_raw_content = ""

    @classmethod
    def messages_for_context(cls, context: dict[str, Any]) -> list[dict[str, str]]:
        return [
            {"role": "system", "content": cls.system_prompt},
            {"role": "user", "content": json.dumps({
                "world_context": WorldContextSanitizer().sanitize(context),
                "output_contract": world_resolution_contract(),
                "instruction": "Return exactly one JSON object.",
            }, ensure_ascii=True, sort_keys=True)},
        ]

    def resolve(self, context: dict[str, Any]) -> tuple[dict[str, Any], ModelResult]:
        messages = self.messages_for_context(context)
        self.messages = messages
        first = self.provider.generate(messages, self.model)
        self.results.append(first)
        self.last_raw_content = first.content
        try:
            payload = _parse_world_resolution_output(first.content)
            return payload.model_dump(mode="json"), first
        except (DecisionPayloadParseError, ValidationError, TypeError) as error:
            diagnostics = _safe_output_diagnostics(error)
        repair_messages = messages + [
            {"role": "assistant", "content": first.content},
            {
                "role": "user",
                "content": json.dumps(
                    {
                        "validation_errors": diagnostics,
                        "output_contract": world_resolution_contract(),
                        "instruction": (
                            "Repair the JSON and every output-contract validation error, including enum values and "
                            "required fields. Use only exact enum values listed in output_contract. Preserve the "
                            "supported meaning and do not invent facts. Return exactly one valid JSON object."
                        ),
                    },
                    ensure_ascii=True,
                    sort_keys=True,
                ),
            },
        ]
        second = self.provider.generate(repair_messages, self.model)
        self.results.append(second)
        self.last_raw_content = second.content
        try:
            payload = _parse_world_resolution_output(second.content)
        except (DecisionPayloadParseError, ValidationError, TypeError) as error:
            raise WorldResolutionOutputError(
                "initial_format_repair",
                _safe_output_diagnostics(error),
                attempts=2,
                result=second,
            ) from error
        return payload.model_dump(mode="json"), second

    def repair(
        self,
        candidate: WorldResolutionPayload,
        validation_report: dict[str, Any],
        context: dict[str, Any],
    ) -> tuple[WorldResolutionPayload, ModelResult]:
        allowed_canon_ids = [item["id"] for item in context.get("canon", [])]
        allowed_entity_ids = list(context.get("allowed_world_entity_ids", []))
        issue_codes = {
            str(item.get("code"))
            for item in validation_report.get("issues", [])
            if isinstance(item, dict) and item.get("code")
        }
        state_effect_repair = (
            " STATE_DELTA_PATH_UNRESOLVED was reported. Remove each state_effect whose exact JSON pointer does not resolve in the supplied world_context. Do not invent property names or change an operation to force a path to fit. Keep only independently supported facts and observations, and return an empty state_effects array when no valid state change remains."
            if "STATE_DELTA_PATH_UNRESOLVED" in issue_codes
            else ""
        )
        repair_prompt = {
            "validation_errors": validation_report.get("issues", []),
            "output_contract": world_resolution_contract(),
            "allowed_canon_fact_ids": allowed_canon_ids,
            "allowed_world_entity_ids": allowed_entity_ids,
            "instruction": (
                "Repair the rejected world resolution. Use only the listed exact Canon and entity IDs. "
                "Keep every confirmed fact supported by world_context. Use PARTIAL for confirmed facts "
                "with unresolved details and retain those details in missing_information. Do not invent facts. "
                "Return exactly one JSON object matching the original contract."
                + state_effect_repair
            ),
        }
        messages = [
            *self.messages,
            {"role": "assistant", "content": self.last_raw_content or json.dumps(candidate.model_dump(mode="json"), ensure_ascii=True, sort_keys=True)},
            {"role": "user", "content": json.dumps(repair_prompt, ensure_ascii=True, sort_keys=True)},
        ]
        result = self.provider.generate(messages, self.model)
        self.results.append(result)
        self.last_raw_content = result.content
        try:
            payload = _parse_world_resolution_output(result.content)
        except (DecisionPayloadParseError, ValidationError, TypeError) as error:
            diagnostics = _safe_output_diagnostics(error)
            format_repair_messages = messages + [
                {"role": "assistant", "content": result.content},
                {
                    "role": "user",
                    "content": json.dumps(
                        {
                            "validation_errors": diagnostics,
                            "instruction": (
                                "Repair the JSON encoding and every output-contract validation error in the "
                                "preceding response, including exact enum values and required fields. Use only "
                                "values listed in output_contract. Preserve supported claims and do not invent facts. "
                                "Return exactly one JSON object matching the original contract."
                            ),
                        },
                        ensure_ascii=True,
                        sort_keys=True,
                    ),
                },
            ]
            format_repair = self.provider.generate(format_repair_messages, self.model)
            self.results.append(format_repair)
            self.last_raw_content = format_repair.content
            try:
                payload = _parse_world_resolution_output(format_repair.content)
            except (DecisionPayloadParseError, ValidationError, TypeError) as format_error:
                raise WorldResolutionOutputError(
                    "constraint_repair_format_repair",
                    _safe_output_diagnostics(format_error),
                    attempts=2,
                    result=format_repair,
                ) from format_error
            return payload, format_repair
        return payload, result


class WorldObservationRouter:
    def recipients(self, performance: ScenePerformance, turn: ScenePerformanceTurn, resolution: Any) -> list[str]:
        active = set(performance.active_participant_ids or []); recipients = {turn.actor_character_id} if resolution.actor_observation else set()
        if resolution.public_observation: recipients.update(active)
        return sorted(recipients & active)


class WorldResolutionConstraintChecker:
    def validate(
        self,
        session: Session,
        context: dict[str, Any],
        payload: WorldResolutionPayload,
        project_id: str,
        world_view=None,
    ) -> dict[str, Any]:
        issues = []
        def add(code, message, ids=None): issues.append({"code":code, "severity":"BLOCKING", "message":message, "related_entity_ids":ids or []})
        allowed_entities = set(context.get("allowed_world_entity_ids", [])); scope = context["scope"]
        for entity_id in payload.world_entity_ids_used:
            entity = world_view.entity(entity_id) if world_view else session.get(WorldEntity, entity_id)
            if entity and not world_view and entity.project_id != project_id: add("CROSS_PROJECT_REFERENCE", "World entity belongs to another project.", [entity_id])
            else:
                entity_active = entity.get("active", True) if isinstance(entity, dict) else getattr(entity, "active", True)
                if not entity or entity_id not in allowed_entities or entity_active is False: add("INVALID_ENTITY_REFERENCE", "World entity is unavailable to this resolver.", [entity_id])
        allowed_canon = {item["id"] for item in context.get("canon", [])}
        for canon_id in payload.canon_fact_ids_used:
            fact = session.get(CanonFact, canon_id)
            if fact and fact.project_id != project_id: add("CROSS_PROJECT_REFERENCE", "Canon belongs to another project.", [canon_id])
            elif not fact or canon_id not in allowed_canon: add("INVALID_CANON_REFERENCE", "Canon is unavailable to this resolver.", [canon_id])
        for fact in payload.objective_facts:
            expected = {
                "ENTITY": allowed_entities,
                "LOCATION": {scope["location_id"]} - {None},
                "CHARACTER": {
                    scope["actor_character_id"],
                    scope["target_character_id"],
                    *scope.get("transition_character_ids", []),
                } - {None},
                "SCENE": {scope["performance_id"]},
            }[fact.subject_type]
            if fact.subject_id not in expected: add("INVALID_FACT_SUBJECT", "Objective fact subject is outside the explicit resolution scope.", [fact.subject_id])
            if fact.predicate.startswith(("project.", "story_thread.", "chapter.", "canon.")): add("UNSUPPORTED_FACT_SCOPE", "Resolver cannot mutate formal project/story/canon scope.", [fact.predicate])
        fact_subject_ids = {fact.subject_id for fact in payload.objective_facts}
        transition = context.get("approved_transition") or {}
        transition_participants = set(transition.get("participant_ids") or [])
        from .state_delta import StateDeltaCandidateBuilder

        state_delta_reader = StateDeltaCandidateBuilder()
        for effect in payload.state_effects:
            if effect.target_type.value == "WORLD_ENTITY" and effect.target_id not in set(payload.world_entity_ids_used) | fact_subject_ids:
                add("UNSUPPORTED_STATE_EFFECT", "Entity StateEffect is outside the resolution scope.", [effect.target_id])
            if effect.target_type.value == "CHARACTER" and effect.target_id not in {scope["actor_character_id"], scope["target_character_id"]}:
                if effect.target_id not in transition_participants:
                    add("UNSUPPORTED_STATE_EFFECT", "Character StateEffect is outside the resolution scope.", [effect.target_id])
            if effect.target_type.value == "CHARACTER" and effect.target_id in transition_participants:
                if (
                    effect.domain.value != "CHARACTER_LOCATION"
                    or effect.operation.value not in {"SET", "UPSERT"}
                    or effect.path != "/current_state/location_id"
                    or effect.value != transition.get("destination_location_id")
                    or (effect.evidence or {}).get("source") != "APPROVED_CHAPTER_TRANSITION"
                    or (effect.evidence or {}).get("proposal_id") != transition.get("proposal_id")
                ):
                    add("UNSUPPORTED_TRANSITION_STATE_EFFECT", "Transition state effects must match the approved destination.", [effect.target_id])
            try:
                state_delta_reader._validate_effect(effect)
                _, path_exists = state_delta_reader.reader.before_value(session, project_id, effect)
                if not path_exists and effect.operation.value != "UPSERT":
                    add("STATE_DELTA_PATH_UNRESOLVED", "State effect path does not exist in the current world state.", [effect.target_id])
            except ValueError as exc:
                add(str(exc), "State effect path is invalid for the current world state.", [effect.target_id])
        for canon in context.get("canon", []):
            data = canon.get("data") or {}
            if not canon.get("locked") or not {"subject_id", "predicate", "value"}.issubset(data):
                continue
            for fact in payload.objective_facts:
                if fact.subject_id == data["subject_id"] and fact.predicate == data["predicate"] and (not data.get("subject_type") or fact.subject_type == data["subject_type"]) and fact.value != data["value"]:
                    add("CANON_CONTRADICTION", "Objective fact conflicts with locked structured Canon.", [canon["id"]])
        locked = session.scalars(select(CanonFact).join(RevealConstraint, RevealConstraint.canon_fact_id == CanonFact.id).where(RevealConstraint.project_id == project_id, RevealConstraint.status == RevealStatus.LOCKED)).all()
        forbidden_ids = set(context.get("forbidden_canon_ids", []))
        forbidden = set(context.get("forbidden_propositions", []))
        for secret in locked:
            if any(secret.proposition and secret.proposition in (text or "") for text in (payload.actor_observation, payload.public_observation)):
                add("OBSERVATION_LEAK", "Observation exposes a locked secret proposition.", [secret.id])
        for text in (payload.actor_observation, payload.public_observation):
            if any(item and item in (text or "") for item in forbidden):
                add("OBSERVATION_LEAK", "Observation exposes a forbidden reveal.")
        if payload.outcome == ResolutionOutcome.UNRESOLVED and (
            not payload.missing_information
            or payload.objective_facts
            or payload.state_effects
        ):
            add(
                "INVALID_RESOLUTION_STATE",
                "UNRESOLVED requires missing information and no objective facts or state effects.",
            )
        if payload.outcome not in {ResolutionOutcome.UNRESOLVED, ResolutionOutcome.PARTIAL} and payload.missing_information: add("INVALID_RESOLUTION_STATE", "SUCCESS and FAILURE outcomes cannot retain missing information; use PARTIAL or UNRESOLVED.")
        return {"valid":not issues, "issues":issues}
