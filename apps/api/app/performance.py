"""Sequential rehearsal artifacts; no canon or world-state execution authority."""
import json
from dataclasses import dataclass
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session
from .ai.errors import ModelProviderError, MODEL_OUTPUT_INVALID
from .ai.provider import ModelProvider, ModelResult
from .character_mind import ActorPerceptionSanitizer, CharacterContextBuilder, CharacterDecisionConstraintChecker, character_context_fingerprint, context_knowledge_id
from .llm_actor import CHARACTER_SYSTEM_PROMPT, CharacterDecisionPayload, DecisionPayloadParseError, build_character_decision_contract
from .models import ActionVisibility, CanonFact, Character, CharacterDecision, CharacterDecisionStatus, CharacterKnowledge, PerformanceStatus, RevealConstraint, RevealStatus, SceneProposal, ScenePerformance, WorldResolution, ResolutionStatus
from .planning import task_event_specs


class WorldResolutionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["INTERACT", "INSPECT", "MOVE", "USE_ABILITY", "USE_ITEM", "ENVIRONMENT", "OTHER"]
    description: str
    target_entity_id: str | None
    target_character_id: str | None


class PerformanceActionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    visibility: ActionVisibility
    observable_action: str | None
    spoken_content: str | None
    requires_world_resolution: bool
    world_resolution_request: WorldResolutionRequest | None
    disclosure_knowledge_ids: list[str]
    scene_beat_refs: list[str] = Field(default_factory=list)
    target_character_id: str | None = None


def visible_nested_entity_aliases(profile: dict[str, Any] | None, entity_id: str) -> dict[str, str]:
    """Map explicit child-record identifiers to their visible owning entity."""
    aliases: dict[str, str] = {}
    identifier_fields = {"alarm_id", "record_id", "document_id", "item_id", "entry_id"}

    def visit(value: Any) -> None:
        if isinstance(value, dict):
            for key, child in value.items():
                if key in identifier_fields and isinstance(child, str) and child.strip():
                    aliases[child.strip()] = entity_id
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(profile or {})
    return aliases


class CharacterPerformancePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: CharacterDecisionPayload
    action: PerformanceActionPayload


def performance_contract() -> dict[str, Any]:
    schema = CharacterPerformancePayload.model_json_schema()
    return {"required_fields": schema["required"], "decision": build_character_decision_contract(), "action": {"required_fields": ["visibility", "observable_action", "spoken_content", "requires_world_resolution", "world_resolution_request", "disclosure_knowledge_ids", "scene_beat_refs", "target_character_id"], "visibility_values": [item.value for item in ActionVisibility], "fields": {"visibility": "enum string", "observable_action": "string | null", "spoken_content": "string | null", "requires_world_resolution": "boolean", "world_resolution_request": {"kind": ["INTERACT", "INSPECT", "MOVE", "USE_ABILITY", "USE_ITEM", "ENVIRONMENT", "OTHER"], "description": "string", "target_entity_id": "string | null", "target_character_id": "string | null"}, "disclosure_knowledge_ids": "string[]", "scene_beat_refs": "string[] matching PLANNING_TASK.event_contracts.scene_beats event_ref, label, or alias", "target_character_id": "string | null"}, "rules": ["world_resolution_request must be null when requires_world_resolution is false", "world_resolution_request must be present when requires_world_resolution is true", "scene_beat_refs must cite a stable reference, label, or alias from the current chapter task"]}}


def _parse_performance(content: str) -> CharacterPerformancePayload:
    value = content.strip()
    if value.startswith("```"):
        lines = value.splitlines()
        if lines and lines[-1].strip().startswith("```"):
            value = "\n".join(lines[1:-1]).strip()
    from .llm_actor import _extract_single_json_object, _validation_diagnostics
    try:
        return CharacterPerformancePayload.model_validate(_extract_single_json_object(value))
    except DecisionPayloadParseError:
        raise
    except ValidationError as exc:
        error = ModelProviderError(MODEL_OUTPUT_INVALID)
        error.diagnostics = _validation_diagnostics(exc)
        raise error from exc


class HeuristicCharacterPerformer:
    def perform(self, context: dict[str, Any]) -> tuple[dict[str, Any], ModelResult | None]:
        from .character_mind import HeuristicCharacterActor
        decision = HeuristicCharacterActor().decide(context)
        decision.update({"target_character_id": None, "target_entity_id": None})
        affordance = next(iter(context.get("scene", {}).get("world_affordances", []) or []), None)
        if affordance:
            action = {"visibility": ActionVisibility.PUBLIC.value, "observable_action": affordance.get("description"), "spoken_content": None, "requires_world_resolution": True, "world_resolution_request": affordance, "disclosure_knowledge_ids": [], "scene_beat_refs": (context.get("planning_task") or {}).get("scene_beats", [])[:1], "target_character_id": None}
        else:
            action = {"visibility": ActionVisibility.PUBLIC.value, "observable_action": decision["chosen_action"], "spoken_content": None, "requires_world_resolution": False, "world_resolution_request": None, "disclosure_knowledge_ids": [], "scene_beat_refs": (context.get("planning_task") or {}).get("scene_beats", [])[:1], "target_character_id": None}
        return {"decision": decision, "action": action}, None


class LLMCharacterPerformer:
    def __init__(self, provider: ModelProvider, model: str): self.provider, self.model, self.results = provider, model, []
    def perform(self, actor_view: dict[str, Any]) -> tuple[dict[str, Any], ModelResult]:
        messages = [{"role": "system", "content": CHARACTER_SYSTEM_PROMPT + "\nYou control only yourself. Describe attempts, not world outcomes or another character's reaction. Separate private decision from observable action. If the environment, object, uncertain information, combat, travel, or ability resolution must answer, set requires_world_resolution=true and provide a request. Cite visible WORLD observations only with the exact world_observation knowledge_id supplied in the KNOWN view. For a nested record shown in scene.visible_entity_aliases, target its mapped owning entity ID and put the record ID in the request description."}, {"role": "user", "content": json.dumps({"actor_view": actor_view, "output_contract": performance_contract(), "instruction": "Return exactly one JSON object conforming to the contract. Do not add or omit fields."}, ensure_ascii=True, sort_keys=True)}]
        first = self.provider.generate(messages, self.model)
        self.results.append(first)
        response = first
        try: parsed = _parse_performance(first.content)
        except ModelProviderError as error:
            diagnostics = getattr(error, "diagnostics", [{"path": "$", "type": "invalid_output", "message": "Output does not match the contract."}])
            repair = messages + [{"role": "assistant", "content": first.content}, {"role": "user", "content": json.dumps({"validation_errors": diagnostics, "instruction": "Repair into exactly one valid performance JSON object. Preserve meaning and do not add facts."}, ensure_ascii=True)}]
            response = self.provider.generate(repair, self.model)
            self.results.append(response)
            parsed = _parse_performance(response.content)

        task = actor_view.get("planning_task") or {}
        beat_specs = task_event_specs(task, "scene_beats")
        allowed_refs = [str(spec["event_ref"]) for spec in beat_specs if spec.get("event_ref")]
        declared_refs = {str(value) for value in parsed.action.scene_beat_refs or []}
        invalid_refs = sorted(declared_refs - {
            str(reference)
            for spec in beat_specs
            for reference in (spec.get("event_ref"), spec.get("label"), *(spec.get("aliases") or []))
            if isinstance(reference, str) and reference
        })
        focus_is_explicit = "focus_scene_beat_refs" in task
        missing_refs = bool(allowed_refs) and not declared_refs and not focus_is_explicit
        required_refs = {str(value) for value in (task.get("focus_scene_beat_refs") or [])}
        missing_focus_refs = bool(required_refs) and not (declared_refs & required_refs)
        if invalid_refs or missing_refs or missing_focus_refs:
            correction = messages + [
                {"role": "assistant", "content": response.content},
                {
                    "role": "user",
                    "content": json.dumps({
                        "validation_error": "SCENE_BEAT_REFERENCE_INVALID" if invalid_refs else "SCENE_BEAT_REFERENCE_MISSING",
                        "invalid_scene_beat_refs": invalid_refs,
                        "allowed_scene_beat_refs": allowed_refs,
                        "required_focused_scene_beat_refs": sorted(required_refs),
                        "instruction": "Correct scene_beat_refs by copying exact event_ref, label, or alias strings from the allowed references. Include at least one reference from required_focused_scene_beat_refs when that list is non-empty. Choose only references that match this observable action. Do not invent or paraphrase references. Preserve the decision and action meaning and return one complete performance JSON object.",
                    }, ensure_ascii=True, sort_keys=True),
                },
            ]
            response = self.provider.generate(correction, self.model)
            self.results.append(response)
            parsed = _parse_performance(response.content)
        return parsed.model_dump(mode="json"), response


class PerformanceCharacterContextBuilder:
    def build(self, session: Session, project_id: str, character_id: str, proposal: SceneProposal, performance_id: str, turns: list[Any]) -> dict[str, Any]:
        context = CharacterContextBuilder().build(session, project_id, character_id, proposal)
        performance = session.get(__import__("app.models", fromlist=["ScenePerformance"]).ScenePerformance, performance_id)
        from .chapter_world_branch import ChapterWorldBranchService
        from .models import WorldEntity
        branch_view = ChapterWorldBranchService()
        location_id = (context.get("scene", {}).get("location") or {}).get("id")
        location = branch_view.effective_object(session, session.get(WorldEntity, location_id)) if location_id else None
        if location:
            context["scene"]["visible_entity_aliases"] = visible_nested_entity_aliases(location.profile, location.id)
        active_ids = set((performance.active_participant_ids if performance else proposal.participants) or [])
        context["scene"]["other_participants"] = [item for item in context["scene"]["other_participants"] if item["id"] in active_ids]
        context["scene"]["active_participant_ids"] = sorted(active_ids)
        visible, own = [], []
        for turn in turns:
            recipients = turn.recipient_character_ids or []
            if character_id in recipients:
                if turn.observable_action or turn.spoken_content:
                    visible.append({"turn": turn.sequence, "event_type": "CHARACTER_ACTION", "source_character_id": turn.actor_character_id, "observable_action": turn.observable_action, "spoken_content": turn.spoken_content})
            if turn.actor_character_id == character_id:
                decision = session.get(CharacterDecision, turn.character_decision_id)
                own.append({"turn": turn.sequence, "decision_type": getattr(decision.decision_type, "value", decision.decision_type) if decision else None, "chosen_action": decision.chosen_action if decision else None, "target_character_id": decision.target_character_id if decision else None, "observable_action": turn.observable_action, "spoken_content": turn.spoken_content})
        context["scene"]["performance_observations"] = visible[-12:]
        world_observations = []
        resolutions = session.execute(select(WorldResolution, __import__("app.models", fromlist=["ScenePerformanceTurn"]).ScenePerformanceTurn.sequence).join(__import__("app.models", fromlist=["ScenePerformanceTurn"]).ScenePerformanceTurn, WorldResolution.performance_turn_id == __import__("app.models", fromlist=["ScenePerformanceTurn"]).ScenePerformanceTurn.id).where(WorldResolution.performance_id == performance_id, WorldResolution.status == ResolutionStatus.VALID).order_by(__import__("app.models", fromlist=["ScenePerformanceTurn"]).ScenePerformanceTurn.sequence, WorldResolution.id)).all()
        for resolution, _ in resolutions:
            if character_id not in (resolution.recipient_character_ids or []):
                continue
            source_turn = session.get(__import__("app.models", fromlist=["ScenePerformanceTurn"]).ScenePerformanceTurn, resolution.performance_turn_id)
            if source_turn and source_turn.actor_character_id == character_id and resolution.actor_observation:
                observation = {"source": "WORLD", "resolution_id": resolution.id, "visibility": "ACTOR", "source_turn": source_turn.sequence, "observation": resolution.actor_observation}
                world_observations.append(observation)
                context["knowledge"].setdefault("KNOWN", []).append({
                    "id": f"world_observation:{resolution.id}:actor",
                    "knowledge_id": f"world_observation:{resolution.id}:actor",
                    "character_id": character_id,
                    "proposition": resolution.actor_observation,
                    "status": "KNOWN",
                    "confidence": 1.0,
                    "source": "WORLD_OBSERVATION",
                })
            if resolution.public_observation:
                observation = {"source": "WORLD", "resolution_id": resolution.id, "visibility": "PUBLIC", "source_turn": source_turn.sequence if source_turn else None, "observation": resolution.public_observation}
                world_observations.append(observation)
                context["knowledge"].setdefault("KNOWN", []).append({
                    "id": f"world_observation:{resolution.id}:public",
                    "knowledge_id": f"world_observation:{resolution.id}:public",
                    "character_id": character_id,
                    "proposition": resolution.public_observation,
                    "status": "KNOWN",
                    "confidence": 1.0,
                    "source": "WORLD_OBSERVATION",
                })
        context["scene"]["world_observations"] = world_observations[-12:]
        context["scene"]["self_turn_history"] = own[-12:]
        context["fingerprint"] = character_context_fingerprint({key: value for key, value in context.items() if key not in {"fingerprint", "version"}})
        context["version"] = context["fingerprint"]
        return context


class PerformanceObservationRouter:
    def recipients(self, visibility: ActionVisibility, participants: list[str], actor_id: str, target_id: str | None) -> list[str]:
        if visibility == ActionVisibility.PUBLIC: return [item for item in participants if item != actor_id]
        if visibility == ActionVisibility.TARGETED and target_id and target_id in participants and target_id != actor_id: return [target_id]
        return []


@dataclass
class PerformanceIssue:
    code: str; severity: str; message: str; related_entity_ids: list[str]; suggested_fix: str

@dataclass
class PerformanceActionReport:
    issues: list[PerformanceIssue]
    @property
    def valid(self): return not any(item.severity == "BLOCKING" for item in self.issues)
    def as_dict(self): return {"valid": self.valid, "issues": [item.__dict__ for item in self.issues]}


class PerformanceActionConstraintChecker:
    def validate(self, session: Session, context: dict[str, Any], proposal: SceneProposal, decision: CharacterDecision, action: PerformanceActionPayload, active_participant_ids: list[str] | None = None, world_view=None) -> PerformanceActionReport:
        issues: list[PerformanceIssue] = []
        def add(code, message, ids=None): issues.append(PerformanceIssue(code, "BLOCKING", message, ids or [], "Correct the performance action and try the turn again."))
        participants = set(active_participant_ids or ({item["id"] for item in context["scene"]["other_participants"]} | {context["character"]["id"]}))
        task = context.get("planning_task") or {}
        from .planning import task_event_specs
        planned_beats = {
            reference
            for spec in task_event_specs(task, "scene_beats")
            for reference in (spec.get("event_ref"), spec.get("label"), *(spec.get("aliases") or []))
            if isinstance(reference, str) and reference.strip()
        }
        beat_refs = {str(item) for item in (action.scene_beat_refs or [])}
        focus_is_explicit = "focus_scene_beat_refs" in task
        if planned_beats and not beat_refs and not focus_is_explicit:
            add("SCENE_BEAT_REFERENCE_MISSING", "Character action must declare which current planning scene beat it attempts.")
        invalid_beats = sorted(beat_refs - planned_beats)
        if invalid_beats:
            add("SCENE_BEAT_REFERENCE_INVALID", "Character action cites a scene beat outside the locked planning task.", invalid_beats)
        focused_beats = {str(item) for item in (task.get("focus_scene_beat_refs") or [])}
        if focused_beats and not (beat_refs & focused_beats):
            add("SCENE_BEAT_REFERENCE_MISSING", "Character action does not cite any scene beat currently in focus.", sorted(focused_beats))
        if action.target_character_id != decision.target_character_id: add("TARGET_MISMATCH", "Action and CharacterDecision target_character_id must match.", [item for item in (action.target_character_id, decision.target_character_id) if item])
        if action.visibility == ActionVisibility.TARGETED and (not action.target_character_id or action.target_character_id not in participants or action.target_character_id == decision.character_id): add("INVALID_TARGET", "TARGETED action must name another active Scene participant.")
        if action.visibility in {ActionVisibility.COVERT, ActionVisibility.PRIVATE} and action.target_character_id: add("INVALID_TARGET", "COVERT and PRIVATE actions cannot route to a recipient.", [action.target_character_id])
        own_knowledge = {context_knowledge_id(item) for status in context["knowledge"].values() for item in status if context_knowledge_id(item)}
        foreign = [item for item in action.disclosure_knowledge_ids if item not in own_knowledge]
        if foreign: add("KNOWLEDGE_LEAK", "Disclosure references knowledge unavailable to this character.", foreign)
        if action.requires_world_resolution and action.world_resolution_request is None: add("INVALID_WORLD_REQUEST", "World resolution requires a structured request.")
        if not action.requires_world_resolution and action.world_resolution_request is not None: add("INVALID_WORLD_REQUEST", "A non-resolving action cannot include a world request.")
        if action.world_resolution_request:
            request = action.world_resolution_request
            if request.target_character_id and (request.target_character_id not in participants or request.target_character_id == decision.character_id): add("INVALID_TARGET", "World request targets an unavailable active participant.", [request.target_character_id])
            if request.target_entity_id:
                target = world_view.entity(request.target_entity_id) if world_view else session.get(__import__("app.models", fromlist=["WorldEntity"]).WorldEntity, request.target_entity_id)
                visible_ids = set()
                visible_ids.add(context["scene"].get("location", {}).get("id") if context["scene"].get("location") else None)
                for item in context["inventory"]:
                    if isinstance(item, dict) and isinstance(item.get("id"), str): visible_ids.add(item["id"])
                def collect(value):
                    if isinstance(value, dict):
                        for key in ("entity_id", "location_id"):
                            if isinstance(value.get(key), str): visible_ids.add(value[key])
                        if isinstance(value.get("entity_ids"), list): visible_ids.update(item for item in value["entity_ids"] if isinstance(item, str))
                        for child in value.values(): collect(child)
                    elif isinstance(value, list):
                        for child in value: collect(child)
                collect(context["scene"].get("visible_context", {}))
                target_active = target.get("active", True) if isinstance(target, dict) else getattr(target, "active", True)
                if not target or (not world_view and target.project_id != decision.project_id) or target_active is False or request.target_entity_id not in visible_ids: add("INVALID_TARGET", "World request targets an unavailable or non-visible entity.", [request.target_entity_id])
        propositions = {item["proposition"] for status in context["knowledge"].values() for item in status if context_knowledge_id(item) in action.disclosure_knowledge_ids}
        forbidden = set(proposal.forbidden_reveals or [])
        canon = session.scalars(select(CanonFact).where(CanonFact.project_id == decision.project_id)).all()
        locked = session.scalars(select(RevealConstraint).where(RevealConstraint.project_id == decision.project_id, RevealConstraint.status == RevealStatus.LOCKED)).all()
        for fact in canon:
            if fact.proposition in propositions and (fact.id in forbidden or fact.proposition in forbidden): add("PREMATURE_REVEAL", "Action discloses a forbidden Canon fact.", [fact.id])
        if any(item.canon_fact_id in {fact.id for fact in canon if fact.proposition in propositions} for item in locked): add("PREMATURE_REVEAL", "Action discloses a locked Canon fact.")
        return PerformanceActionReport(issues)


class TurnScheduler:
    def next_actor(self, performance: Any, turns: list[Any], target_character_id: str | None = None) -> str | None:
        active = performance.active_participant_ids or []
        if not active: return None
        if target_character_id in active and target_character_id != (turns[-1].actor_character_id if turns else None): return target_character_id
        if not turns: return active[0]
        last = turns[-1].actor_character_id
        index = active.index(last) if last in active else -1
        return active[(index + 1) % len(active)]


def is_quiescent_cycle(performance: Any, turns: list[Any], session: Session) -> bool:
    active = list(performance.active_participant_ids or [])
    if not active or len(turns) < len(active): return False
    recent = turns[-len(active):]
    if {turn.actor_character_id for turn in recent} != set(active): return False
    for turn in recent:
        decision = session.get(CharacterDecision, turn.character_decision_id)
        if not decision or getattr(decision.decision_type, "value", decision.decision_type) not in {"WAIT", "OBSERVE", "REFUSE"}: return False
        if (turn.observable_action or "").strip() or (turn.spoken_content or "").strip() or turn.requires_world_resolution: return False
    return True


class PerformancePostTurnStateResolver:
    """Apply the shared post-turn state machine for normal and recovery turns."""
    def apply(self, performance: Any, turns: list[Any], turn: Any, decision: Any, action: Any, session: Session) -> None:
        performance.status = PerformanceStatus.RUNNING
        performance.stop_reason = None
        if action.requires_world_resolution:
            performance.status = PerformanceStatus.AWAITING_WORLD
            return
        if getattr(decision.decision_type, "value", decision.decision_type) == "WITHDRAW":
            performance.active_participant_ids = [item for item in (performance.active_participant_ids or []) if item != turn.actor_character_id]
            if len(performance.active_participant_ids) < 2:
                performance.status = PerformanceStatus.PAUSED
                performance.stop_reason = "INSUFFICIENT_ACTIVE_PARTICIPANTS"
                return
        if performance.status == PerformanceStatus.RUNNING and is_quiescent_cycle(performance, turns, session):
            performance.status = PerformanceStatus.PAUSED
            performance.stop_reason = "QUIESCENT"
            return
        if performance.status == PerformanceStatus.RUNNING and performance.turn_count >= performance.max_turns:
            performance.status = PerformanceStatus.PAUSED
            performance.stop_reason = "TURN_LIMIT"
