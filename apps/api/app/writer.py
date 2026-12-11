"""Deterministic, history-grounded Writer projection.

The writer is deliberately a projection layer: it can propose and validate prose,
but only the explicit adopt operation changes Chapter.content.
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .ai.errors import ModelProviderError, MODEL_OUTPUT_INVALID
from .ai.factory import get_model_provider
from .execution_trace import ExecutionTraceRecorder, TraceSanitizer, stable_fingerprint
from .model_router import ModelRouter, ProviderCredentialResolver
from .models import (
    CanonFact, CanonType, Chapter, ChapterSceneBinding, ChapterStructureStatus, ChapterWorldBranch, Character,
    CharacterDecision, CharacterKnowledge, CharacterMemory, Scene,
    SceneExecutionBinding, ScenePerformance, ScenePerformanceTurn,
    SceneStateCheckpoint, StateDeltaBatch, StateDeltaBatchStatus, StateDeltaItem,
    TimelineEvent, TimelineEventType, WorldResolution, ResolutionStatus,
    WritingBible, WriterDraftStatus, WriterPOVMode, ChapterWriterDraft,
    WriterDraftOrigin, ChapterQualityAssessment, QualityAssessmentStatus,
    RevealConstraint, RevealStatus, WorldEntity,
    ProjectModelConfig,
)
from .narrative_structure import NarrativeStructureAudit
from .retcon_apply import has_pending_replay
from .planning import chapter_task_context


VOICE_PROFILE_FIELDS = (
    "register", "diction", "sentence_length", "rhythm", "directness",
    "metaphor_style", "dialogue_habits", "verbal_tics", "avoid",
)


def _safe_character_voice_profile(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    safe: dict[str, Any] = {}
    for key in VOICE_PROFILE_FIELDS:
        item = value.get(key)
        if isinstance(item, str) and item.strip():
            safe[key] = item.strip()[:400]
        elif isinstance(item, list):
            entries = [str(entry).strip()[:300] for entry in item if isinstance(entry, str) and entry.strip()]
            if entries:
                safe[key] = entries[:8]
    return safe


class WriterDomainError(ValueError):
    def __init__(self, code: str, detail: Any | None = None):
        super().__init__(code)
        self.code = code
        self.detail = detail if detail is not None else {}


class WriterSourceRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_type: str
    source_id: str


class WriterCharacterMemoryUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    character_id: str = Field(min_length=1, max_length=36)
    memory: str = Field(min_length=1, max_length=2600)


class WriterOutputPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chapter_title: str | None
    prose: str = Field(min_length=1)
    scene_coverage: list[str]
    source_refs: list[WriterSourceRef]
    pov_character_id: str | None
    task_coverage: list[str] = []
    task_forbidden_hits: list[str] = []
    literary_summary: str | None = Field(default=None, max_length=1800)
    character_memory_updates: list[WriterCharacterMemoryUpdate] = Field(default_factory=list, max_length=12)


def _value(value: Any) -> Any:
    return getattr(value, "value", value)


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), default=str)


def _fp(value: Any, prefix: str) -> str:
    return f"{prefix}:" + hashlib.sha256(_canonical(value).encode()).hexdigest()


def _ids(values: Any) -> list[str]:
    return sorted({str(item) for item in (values or []) if item is not None})


class WriterWordCounter:
    """Count CJK characters and contiguous alphanumeric runs deterministically."""

    _cjk = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002A6DF]")
    _latin = re.compile(r"[A-Za-z0-9]+")

    def count(self, content: str | None) -> int:
        text = content or ""
        return len(self._cjk.findall(text)) + len(self._latin.findall(text))


class WriterRenderConfigResolver:
    """Resolve and validate the effective render configuration once."""

    fields = ("target_words", "min_words", "max_words")
    project_fields = {"target_words": "target_chapter_words", "min_words": "min_chapter_words", "max_words": "max_chapter_words"}

    def resolve(self, project, request: dict[str, Any] | None = None) -> dict[str, Any]:
        request = request or {}
        values = {}
        explicit = {}
        for field in self.fields:
            raw = request[field] if field in request else getattr(project, self.project_fields[field])
            if raw is not None and (isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0):
                raise WriterDomainError("INVALID_WRITER_CONFIG", {"field": field})
            values[field] = raw
            explicit[field] = field in request
        if values["min_words"] is not None and values["max_words"] is not None and values["min_words"] > values["max_words"]:
            raise WriterDomainError("INVALID_WRITER_CONFIG", {"field": "min_words"})
        return {**values, "explicit": explicit, "visibility_protocol": "writer-visibility-v2", "secret_policy": "formal-visible-history-v1"}


class WriterVisibilityProjector:
    """Project full formal history into conservative writer-visible history."""

    protocol = "writer-visibility-v2"

    def project(self, scenes: list[dict[str, Any]], mode: WriterPOVMode, pov_character_id: str | None) -> list[dict[str, Any]]:
        rows = json.loads(_canonical(scenes))
        omniscient = mode == WriterPOVMode.THIRD_PERSON_OMNISCIENT
        for scene in rows:
            roster = set(scene.get("participants") or [])
            observer = omniscient or mode == WriterPOVMode.OBJECTIVE or pov_character_id in roster
            visible_turns = []
            visible_ids: set[str] = set()
            visible_visibility: dict[str, str | None] = {}
            safe_participants: set[str] = {pov_character_id} if pov_character_id in roster else set()
            for turn in scene.get("turns", []):
                visibility = turn.get("visibility")
                actor = turn.get("actor_character_id")
                recipients = set(turn.get("recipient_character_ids") or [])
                if omniscient:
                    allowed = True
                elif mode == WriterPOVMode.OBJECTIVE:
                    allowed = visibility == "PUBLIC"
                elif visibility == "PUBLIC":
                    allowed = True
                elif visibility == "TARGETED":
                    allowed = pov_character_id == actor or pov_character_id in recipients
                elif visibility in {"PRIVATE", "COVERT"}:
                    allowed = pov_character_id == actor
                else:
                    allowed = False
                if allowed:
                    visible_turns.append(turn)
                    visible_ids.add(turn["id"])
                    visible_visibility[turn["id"]] = visibility
                    if actor:
                        safe_participants.add(actor)
                    if visibility in {"PUBLIC", "TARGETED"}:
                        safe_participants.update(recipients)
            scene["turns"] = visible_turns
            resolutions = []
            for resolution in scene.get("resolutions", []):
                source_visibility = visible_visibility.get(resolution.get("turn_id"))
                public_observation = resolution.get("public_observation")
                actor_observation = resolution.get("actor_observation") if resolution.get("actor_character_id") == pov_character_id else None
                if not observer:
                    continue
                if resolution.get("turn_id") in visible_ids:
                    safe_resolution = {
                        "id": resolution["id"],
                        "turn_id": resolution.get("turn_id"),
                        "actor_character_id": resolution.get("actor_character_id"),
                        "recipient_character_ids": sorted(resolution.get("recipient_character_ids") or []),
                        "public_observation": public_observation,
                        "actor_observation": None if mode == WriterPOVMode.OBJECTIVE else actor_observation,
                        "objective_facts": [],
                        "renderable": bool(public_observation or actor_observation),
                    }
                    if safe_resolution["renderable"] and source_visibility == "PUBLIC":
                        safe_participants.add(resolution.get("actor_character_id"))
                        safe_participants.update(resolution.get("recipient_character_ids") or [])
                elif public_observation:
                    # A public consequence from hidden work carries no hidden causal provenance.
                    safe_resolution = {"id": resolution["id"], "public_observation": public_observation, "renderable": True}
                else:
                    safe_resolution = {"id": resolution["id"], "renderable": False}
                resolutions.append(safe_resolution)
            scene["resolutions"] = resolutions
            # Full source retains raw world state for freshness; no POV receives it as prose authority.
            scene["state_delta_items"] = []
            scene["state_changes"] = []
            scene.pop("legacy_facts", None)
            scene.pop("legacy_result", None)
            scene["participants"] = sorted(item for item in safe_participants if item)
        return rows


class WriterContextFingerprintBuilder:
    """Hash the exact safe semantic context sent to the Writer prompt."""

    protocol = "writer-context-fingerprint-v2"
    component_protocol = "writer-context-component-v1"
    component_metadata_key = "_writer_context_component_fingerprints"
    component_names = (
        "writing_rules", "author_guidance", "chapter", "formal_history",
        "pov_subjective_context", "entity_labels", "rendering_contract",
        "source_manifest", "renderable_source_refs", "planning_task",
        "fingerprints", "character_voice_profiles", "literary_experiment",
    )

    def semantic_components(self, context: dict[str, Any]) -> dict[str, Any]:
        source_manifest = context.get("source_manifest")
        if isinstance(source_manifest, dict) and self.component_metadata_key in source_manifest:
            source_manifest = {
                key: value for key, value in source_manifest.items()
                if key != self.component_metadata_key
            }
        semantic = {
            "writing_rules": context.get("writing_rules"),
            "author_guidance": context.get("author_guidance"),
            "chapter": context.get("chapter"),
            "formal_history": context.get("formal_history"),
            "pov_subjective_context": context.get("pov_subjective_context"),
            "entity_labels": context.get("entity_labels"),
            "rendering_contract": context.get("rendering_contract"),
            "source_manifest": source_manifest,
            "renderable_source_refs": context.get("renderable_source_refs"),
            "planning_task": context.get("planning_task"),
            "fingerprints": context.get("fingerprints"),
        }
        if context.get("character_voice_profiles"):
            semantic["character_voice_profiles"] = context["character_voice_profiles"]
        if context.get("literary_experiment"):
            semantic["literary_experiment"] = context["literary_experiment"]
        return semantic

    def build(self, context: dict[str, Any]) -> str:
        return _fp(self.semantic_components(context), self.protocol)

    def component_fingerprints(self, context: dict[str, Any]) -> dict[str, str]:
        semantic = self.semantic_components(context)
        return {
            name: f"{self.component_protocol}:{name}:" + hashlib.sha256(_canonical(value).encode()).hexdigest()
            for name, value in semantic.items()
        }

    def source_manifest_with_component_fingerprints(
        self,
        source_manifest: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        return {
            **source_manifest,
            self.component_metadata_key: self.component_fingerprints(context),
        }

    def mismatched_components(
        self,
        source_manifest: dict[str, Any] | None,
        current_context: dict[str, Any],
    ) -> list[str]:
        if not isinstance(source_manifest, dict):
            return []
        stored = (source_manifest or {}).get(self.component_metadata_key)
        if not isinstance(stored, dict):
            return []
        current = self.component_fingerprints(current_context)
        known_names = set(self.component_names)
        names = (set(stored) | set(current)) & known_names
        return sorted(name for name in names if stored.get(name) != current.get(name))


class WriterPOVResolver:
    def resolve(self, db: Session, chapter: Chapter, request: dict[str, Any] | None = None, bible: WritingBible | None = None, planning_task: dict[str, Any] | None = None) -> tuple[WriterPOVMode, str | None]:
        request = request or {}
        planning_task = planning_task or {}
        rules = (bible.rules or {}) if bible else {}
        raw_mode = request.get("pov_mode") or planning_task.get("pov_mode") or rules.get("pov_mode")
        try:
            mode = WriterPOVMode(raw_mode) if raw_mode else WriterPOVMode.THIRD_PERSON_LIMITED
        except ValueError as exc:
            raise WriterDomainError("WRITER_POV_MODE_INVALID", {"pov_mode": raw_mode}) from exc
        # Keep the author-selected character aligned with the author-selected
        # POV mode. A planning reference is the fallback, not an override.
        character_id = request.get("pov_character_id") or planning_task.get("pov_character_ref") or rules.get("pov_character_id")
        planning_ref = planning_task.get("pov_character_ref")
        if planning_ref and not request.get("pov_character_id"):
            character = db.get(Character, str(planning_ref))
            if not character:
                matches = db.scalars(select(Character).where(
                    Character.project_id == chapter.project_id,
                    Character.name == str(planning_ref),
                    Character.active.is_(True),
                ).order_by(Character.id)).all()
                if len(matches) == 1:
                    character = matches[0]
            if not character or character.project_id != chapter.project_id:
                raise WriterDomainError("WRITER_POV_REQUIRED", {"pov_character_ref": planning_ref})
            character_id = character.id
        if mode in {WriterPOVMode.FIRST_PERSON, WriterPOVMode.THIRD_PERSON_LIMITED}:
            if not character_id or not any(str(character_id) in _ids(scene.participants) for scene in self._chapter_scenes(db, chapter)):
                raise WriterDomainError("WRITER_POV_REQUIRED")
        if character_id:
            character = db.get(Character, character_id)
            if not character or character.project_id != chapter.project_id:
                raise WriterDomainError("WRITER_POV_REQUIRED")
        return mode, str(character_id) if character_id else None

    @staticmethod
    def _chapter_scenes(db: Session, chapter: Chapter) -> list[Scene]:
        from .chapter_world_branch import ChapterWorldBranchService
        branch_service = ChapterWorldBranchService()
        branch = branch_service.for_chapter(db, chapter)
        if branch and branch.status.value in {"OPEN", "READY"}:
            bound_ids = [item.scene_id for item in db.scalars(select(ChapterSceneBinding).where(ChapterSceneBinding.chapter_id == chapter.id).order_by(ChapterSceneBinding.ordinal)).all()]
            branch_rows = branch_service.branch_scene_rows(db, branch)
            by_id = {row.id: row for row in [*(db.scalars(select(Scene).where(Scene.id.in_(bound_ids), Scene.project_id == chapter.project_id)).all() if bound_ids else []), *branch_rows]}
            return [by_id[scene_id] for scene_id in [*bound_ids, *(row.id for row in branch_rows)] if scene_id in by_id]
        ids = [item.scene_id for item in db.scalars(select(ChapterSceneBinding).where(ChapterSceneBinding.chapter_id == chapter.id).order_by(ChapterSceneBinding.ordinal)).all()]
        return db.scalars(select(Scene).where(Scene.id.in_(ids), Scene.project_id == chapter.project_id, Scene.status == "OCCURRED", Scene.history_status == "ACTIVE").order_by(Scene.sequence, Scene.id)).all() if ids else []


class WriterChapterSourceBuilder:
    protocol = "writer-chapter-source-v1"

    def build(self, db: Session, chapter_id: str | Chapter, *, run_audit: bool = True) -> dict[str, Any]:
        chapter = chapter_id if isinstance(chapter_id, Chapter) else db.get(Chapter, chapter_id)
        if not chapter:
            raise WriterDomainError("CHAPTER_NOT_FOUND")
        from .chapter_world_branch import ChapterWorldBranchService
        branch_service = ChapterWorldBranchService()
        branch = branch_service.for_chapter(db, chapter)
        branch_chapter = bool(branch and branch.chapter_id == chapter.id and branch.status.value in {"OPEN", "READY"})
        if branch_chapter and not branch_service.active(db):
            branch_service.activate(db, branch)
        if (not chapter.active and not branch_chapter) or _value(chapter.structure_status) not in {ChapterStructureStatus.SEALED.value, ChapterStructureStatus.PROVISIONAL.value}:
            raise WriterDomainError("NARRATIVE_STRUCTURE_REQUIRED")
        if branch and branch.writer_source_manifest:
            manifest = dict(branch.writer_source_manifest)
            saved_branch_fingerprint = manifest.get("world_branch_fingerprint")
            if saved_branch_fingerprint != branch.current_fingerprint:
                if branch_chapter:
                    branch_service.invalidate_writer_source(branch)
                else:
                    raise WriterDomainError("WRITER_SOURCE_CHANGED")
            else:
                frozen_ids = [item.get("scene_id") for item in manifest.get("scenes", [])]
                if chapter.source_world_branch_id == branch.id:
                    current_bindings = [item.scene_id for item in db.scalars(select(ChapterSceneBinding).where(ChapterSceneBinding.chapter_id == chapter.id).order_by(ChapterSceneBinding.ordinal)).all()]
                    if current_bindings != frozen_ids:
                        raise WriterDomainError("WRITER_SOURCE_CHANGED")
                revision = db.scalar(select(__import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision).where(
                    __import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision.project_id == chapter.project_id,
                    __import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision.active.is_(True)))
                source_fp = str(manifest.get("source_fingerprint") or branch.source_fingerprint or "")
                if not source_fp:
                    raise WriterDomainError("WRITER_SOURCE_CHANGED")
                scenes = list(manifest.get("scenes") or [])
                return {"chapter": chapter, "revision": revision, "source_scene_ids": frozen_ids, "scenes": scenes, "manifest": manifest, "source_fingerprint": source_fp, "structure_fingerprint": manifest.get("chapter_structure_fingerprint")}
        revision = db.scalar(select(__import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision).where(
            __import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision.project_id == chapter.project_id,
            __import__("app.models", fromlist=["NarrativeStructureRevision"]).NarrativeStructureRevision.active.is_(True)))
        if not revision and not branch_chapter:
            raise WriterDomainError("NARRATIVE_STRUCTURE_REQUIRED")
        if has_pending_replay(db, chapter.project_id):
            raise WriterDomainError("RETCON_REPLAY_REQUIRED")
        if run_audit and not branch_chapter:
            try:
                NarrativeStructureAudit().audit(db, chapter.project_id)
            except ValueError as exc:
                raise WriterDomainError(str(exc)) from exc
        bindings = db.scalars(select(ChapterSceneBinding).where(ChapterSceneBinding.chapter_id == chapter.id).order_by(ChapterSceneBinding.ordinal)).all()
        staged_scenes = branch_service.branch_scene_rows(db, branch) if branch_chapter else []
        if not bindings and not staged_scenes:
            raise WriterDomainError("WRITER_SOURCE_EMPTY")
        scenes: list[dict[str, Any]] = []
        for ordinal, binding in enumerate(bindings, 1):
            scene = db.get(Scene, binding.scene_id)
            if not scene or scene.project_id != chapter.project_id or _value(scene.status) != "OCCURRED" or scene.history_status != "ACTIVE":
                raise WriterDomainError("WRITER_SOURCE_SCENE_INVALID")
            checkpoint_rows = db.scalars(select(SceneStateCheckpoint).where(SceneStateCheckpoint.project_id == scene.project_id, SceneStateCheckpoint.scene_id == scene.id, SceneStateCheckpoint.active.is_(True), SceneStateCheckpoint.capture_protocol_version >= 3).order_by(SceneStateCheckpoint.version.desc(), SceneStateCheckpoint.id)).all()
            if db.scalar(select(SceneExecutionBinding.id).where(SceneExecutionBinding.project_id == scene.project_id, SceneExecutionBinding.scene_id == scene.id, SceneExecutionBinding.active.is_(True))) and len(checkpoint_rows) != 1:
                raise WriterDomainError("WRITER_SCENE_CHECKPOINT_REQUIRED")
            scenes.append(self._scene(db, scene, binding.ordinal))
        next_ordinal = len(scenes) + 1
        for scene in staged_scenes:
            if scene.project_id != chapter.project_id or _value(scene.status) != "OCCURRED" or scene.id not in (branch.scene_ids or []) or scene.world_branch_id not in {None, branch.id} or scene.history_status not in {"STAGED", "ACTIVE"}:
                raise WriterDomainError("WRITER_SOURCE_SCENE_INVALID")
            scenes.append(self._scene(db, scene, next_ordinal, branch_id=branch.id))
            next_ordinal += 1
        manifest = {
            "protocol": self.protocol,
            "chapter_id": chapter.id,
            "chapter_structure_fingerprint": branch.chapter_structure_fingerprint if branch_chapter and branch.chapter_structure_fingerprint else chapter.structure_fingerprint,
            "structure_status": _value(chapter.structure_status),
            "world_branch_id": branch.id if branch_chapter else None,
            "world_branch_fingerprint": branch.current_fingerprint if branch_chapter else None,
            "scenes": scenes,
        }
        source_fp = _fp(manifest, self.protocol)
        if branch_chapter:
            manifest["source_fingerprint"] = source_fp
            branch.writer_source_manifest = manifest
            branch.source_fingerprint = source_fp
        return {"chapter": chapter, "revision": revision, "source_scene_ids": [row["scene_id"] for row in scenes], "scenes": scenes, "manifest": manifest, "source_fingerprint": source_fp, "structure_fingerprint": manifest["chapter_structure_fingerprint"]}

    def _scene(self, db: Session, scene: Scene, ordinal: int, *, branch_id: str | None = None) -> dict[str, Any]:
        checkpoint = db.scalar(select(SceneStateCheckpoint).where(SceneStateCheckpoint.project_id == scene.project_id, SceneStateCheckpoint.scene_id == scene.id, SceneStateCheckpoint.active.is_(True), SceneStateCheckpoint.capture_protocol_version >= 3).order_by(SceneStateCheckpoint.version.desc(), SceneStateCheckpoint.id))
        binding = db.scalar(select(SceneExecutionBinding).where(SceneExecutionBinding.project_id == scene.project_id, SceneExecutionBinding.scene_id == scene.id, SceneExecutionBinding.active.is_(True)))
        if not binding and branch_id:
            binding = db.scalar(select(SceneExecutionBinding).where(SceneExecutionBinding.project_id == scene.project_id, SceneExecutionBinding.scene_id == scene.id, SceneExecutionBinding.active.is_(False)))
        performance = db.get(ScenePerformance, binding.performance_id) if binding else None
        turns: list[dict[str, Any]] = []
        resolutions: list[dict[str, Any]] = []
        state_changes: list[dict[str, Any]] = []
        events = db.scalars(select(TimelineEvent).where(TimelineEvent.project_id == scene.project_id, TimelineEvent.scene_id == scene.id, TimelineEvent.active.is_(True)).order_by(TimelineEvent.sequence, TimelineEvent.ordinal, TimelineEvent.id)).all()
        for event in events:
            if _value(event.event_type) == TimelineEventType.STATE_CHANGE.value:
                state_changes.append({"id": event.id, "target_type": event.target_type, "target_id": event.target_id, "path": event.path, "before_value": event.before_value, "after_value": event.after_value, "event_fingerprint": event.event_fingerprint})
        if performance:
            turn_rows = db.scalars(select(ScenePerformanceTurn).where(ScenePerformanceTurn.performance_id == performance.id).order_by(ScenePerformanceTurn.sequence, ScenePerformanceTurn.id)).all()
            for turn in turn_rows:
                decision = db.get(CharacterDecision, turn.character_decision_id)
                resolution = db.scalar(select(WorldResolution).where(WorldResolution.performance_turn_id == turn.id, WorldResolution.status == ResolutionStatus.VALID))
                turn_row = {"id": turn.id, "sequence": turn.sequence, "actor_character_id": turn.actor_character_id, "visibility": _value(turn.action_visibility), "observable_action": turn.observable_action, "spoken_content": turn.spoken_content, "recipient_character_ids": _ids(turn.recipient_character_ids), "scene_beat_refs": list(turn.scene_beat_refs or []), "requires_world_resolution": turn.requires_world_resolution, "resolution_id": resolution.id if resolution else None, "decision": self._decision(decision) if decision else None}
                turns.append(turn_row)
                if resolution:
                    resolutions.append({"id": resolution.id, "turn_id": turn.id, "actor_character_id": turn.actor_character_id, "recipient_character_ids": _ids(resolution.recipient_character_ids), "objective_facts": resolution.objective_facts or [], "actor_observation": resolution.actor_observation, "public_observation": resolution.public_observation})
        staged_batch_ids = ((scene.result or {}).get("state_delta_batch_ids") or []) if branch_id else []
        batches_query = select(StateDeltaBatch).where(StateDeltaBatch.project_id == scene.project_id, StateDeltaBatch.applied_scene_id == scene.id, StateDeltaBatch.status == StateDeltaBatchStatus.APPLIED)
        if staged_batch_ids:
            batches_query = select(StateDeltaBatch).where(StateDeltaBatch.project_id == scene.project_id, StateDeltaBatch.id.in_(staged_batch_ids), StateDeltaBatch.status == StateDeltaBatchStatus.VALIDATED)
        batches = db.scalars(batches_query.order_by(StateDeltaBatch.id)).all()
        delta_items = []
        for batch in batches:
            for item in db.scalars(select(StateDeltaItem).where(StateDeltaItem.batch_id == batch.id).order_by(StateDeltaItem.ordinal, StateDeltaItem.id)).all():
                delta_items.append({"id": item.id, "batch_id": batch.id, "ordinal": item.ordinal, "target_type": _value(item.target_type), "target_id": item.target_id, "domain": _value(item.domain), "operation": _value(item.operation), "path": item.path, "before_value": item.before_value, "after_value": item.after_value, "semantic_fingerprint": item.semantic_fingerprint})
        if branch_id:
            from .chapter_world_branch import ChapterWorldBranchService
            from .models import ChapterWorldBranch
            branch = db.get(ChapterWorldBranch, branch_id)
            state_changes = [item for item in ((branch.state_changes if branch else []) or []) if item.get("scene_id") == scene.id]
        row = {"ordinal": ordinal, "scene_id": scene.id, "sequence": scene.sequence, "world_time": scene.world_time.isoformat() if scene.world_time else None, "location": scene.location, "participants": _ids(scene.participants), "story_threads": _ids(scene.story_threads), "checkpoint_id": checkpoint.id if checkpoint else None, "checkpoint_fingerprint": checkpoint.checkpoint_fingerprint if checkpoint else None, "binding_id": binding.id if binding else None, "performance_id": performance.id if performance else None, "legacy_source": binding is None, "turns": turns, "resolutions": resolutions, "state_delta_items": delta_items, "state_changes": sorted(state_changes, key=lambda item: (item["target_type"] or "", item["target_id"] or "", item["path"] or "", item["id"]))}
        if binding is None:
            row["legacy_facts"] = scene.facts or []
            row["legacy_result"] = scene.result or {}
        return row

    @staticmethod
    def _decision(decision: CharacterDecision) -> dict[str, Any]:
        knowledge_used = [{
            **({"proposition": item.get("proposition")} if str(item.get("knowledge_id") or "").startswith("world_observation:") else {}),
            "knowledge_id": item.get("knowledge_id"),
            "accepted_statuses": sorted(item.get("accepted_statuses") or []),
        } for item in (decision.knowledge_used or []) if isinstance(item, dict) and item.get("knowledge_id")]
        memory_refs = [{"memory_id": item.get("memory_id")} if isinstance(item, dict) else {"memory_id": item} for item in (decision.memory_refs or []) if (item.get("memory_id") if isinstance(item, dict) else item)]
        return {"id": decision.id, "character_id": decision.character_id, "decision_type": _value(decision.decision_type), "chosen_action": decision.chosen_action, "knowledge_used": knowledge_used, "memory_refs": memory_refs}


class WriterContextBuilder:
    protocol = "writer-context-v1"

    def build(self, db: Session, source: dict[str, Any], request: dict[str, Any] | None = None) -> dict[str, Any]:
        request = request or {}
        chapter: Chapter = source["chapter"]
        bibles = db.scalars(select(WritingBible).where(WritingBible.project_id == chapter.project_id, WritingBible.active.is_(True)).order_by(WritingBible.version, WritingBible.id)).all()
        if len(bibles) > 1:
            raise WriterDomainError("WRITING_BIBLE_AMBIGUOUS")
        bible = bibles[0] if bibles else None
        try:
            planning_task = chapter_task_context(db, chapter.project_id, chapter.number, required=True)
        except ValueError as exc:
            raise WriterDomainError(str(exc)) from exc
        mode, pov_character_id = WriterPOVResolver().resolve(db, chapter, request, bible, planning_task)
        project = db.get(__import__("app.models", fromlist=["Project"]).Project, chapter.project_id)
        rules = bible.rules if bible else {"protocol": "writer-default-v1"}
        bible_fp = _fp({"version": bible.version, "rules": rules}, "writing-bible-v2") if bible else "writer-default-v1"
        config = WriterRenderConfigResolver().resolve(project, request)
        allowed_reveals: list[str] = []
        safe_scenes = WriterVisibilityProjector().project(source["scenes"], mode, pov_character_id)
        if planning_task:
            from .models import StoryPlan
            plan = db.get(StoryPlan, planning_task["plan_id"])
            guide = plan.style_guide if plan and isinstance(plan.style_guide, dict) else {}
            safe_style = {key: guide[key] for key in ("tone", "pov", "audience", "genre", "style_samples", "forbidden_content") if key in guide}
            if safe_style:
                bible_rules = dict(rules)
                rules = {**safe_style, **bible_rules}
                for key in ("style_samples", "forbidden_content"):
                    values = [*(safe_style.get(key) or []), *(bible_rules.get(key) or [])]
                    if values:
                        rules[key] = list(dict.fromkeys(str(item) for item in values if str(item).strip()))
        manifest = dict(source["manifest"])
        manifest["scenes"] = safe_scenes
        manifest["rendering_config"] = {**config, "pov_mode": mode.value, "pov_character_id": pov_character_id}
        author_guidance = request.get("author_guidance")
        if author_guidance is not None:
            if not isinstance(author_guidance, str) or len(author_guidance) > 4000:
                raise WriterDomainError("AUTHOR_GUIDANCE_INVALID")
            author_guidance = author_guidance.strip()
            if author_guidance:
                manifest["author_guidance"] = author_guidance
        if manifest.get("world_branch_id"):
            manifest["source_fingerprint"] = source["source_fingerprint"]
        branch_id = manifest.get("world_branch_id")
        branch = db.get(ChapterWorldBranch, branch_id) if branch_id else None
        context = {
            "writing_rules": rules,
            "author_guidance": author_guidance or None,
            "chapter": {"id": chapter.id, "number": chapter.number, "title": chapter.title, "structure_status": source["manifest"].get("structure_status", _value(chapter.structure_status))},
            "formal_history": {"scenes": safe_scenes},
            "pov_subjective_context": self._subjective(
                db, safe_scenes, pov_character_id, mode, chapter.project_id,
                set(allowed_reveals), branch=branch,
            ),
            "planning_task": planning_task,
            "entity_labels": self._labels(db, safe_scenes),
            "rendering_contract": {"pov_mode": mode.value, "pov_character_id": pov_character_id, "grounding": "structured references only", "allowed_reveal_ids": [], "no_formal_mutation": True, "visibility_protocol": config["visibility_protocol"], "secret_policy": config["secret_policy"]},
            "source_manifest": manifest,
            "fingerprints": {"chapter_structure": source["structure_fingerprint"], "chapter_source": source["source_fingerprint"], "writing_bible": bible_fp},
        }
        experiment_request = request.get("literary_experiment")
        if experiment_request is not None:
            from .literary_experiment_runner import normalize_writer_experiment
            context["literary_experiment"] = normalize_writer_experiment(experiment_request)
        participant_ids = sorted({
            str(character_id)
            for scene in safe_scenes
            for character_id in scene.get("participants", [])
            if character_id
        })
        if participant_ids:
            characters = db.scalars(select(Character).where(
                Character.project_id == chapter.project_id,
                Character.id.in_(participant_ids),
                Character.active.is_(True),
            ).order_by(Character.id)).all()
            voice_profiles = {
                character.id: {"name": character.name, "voice": profile}
                for character in characters
                if (profile := _safe_character_voice_profile(character.voice_profile))
            }
            if voice_profiles:
                context["character_voice_profiles"] = voice_profiles
        context["writing_bible"] = bible
        context["pov_mode"] = mode
        context["pov_character_id"] = pov_character_id
        context["renderable_source_refs"] = sorted(self._source_refs(safe_scenes, context["pov_subjective_context"]), key=lambda item: (item["source_type"], item["source_id"]))
        context["writer_context_fingerprint"] = WriterContextFingerprintBuilder().build(context)
        return context

    @staticmethod
    def _source_refs(scenes: list[dict[str, Any]], subjective: list[dict[str, Any]]) -> list[dict[str, str]]:
        refs: set[tuple[str, str]] = set()
        for scene in scenes:
            refs.add(("SCENE", scene["scene_id"]))
            refs.update(("TURN", item["id"]) for item in scene.get("turns", []))
            refs.update(("CHARACTER_DECISION", item["decision"]["id"]) for item in scene.get("turns", []) if item.get("decision"))
            refs.update(("WORLD_RESOLUTION", item["id"]) for item in scene.get("resolutions", []) if item.get("renderable", True))
            refs.update(("STATE_DELTA_ITEM", item["id"]) for item in scene.get("state_delta_items", []))
            refs.update(("TIMELINE_EVENT", item["id"]) for item in scene.get("state_changes", []))
        for row in subjective:
            refs.update(("CHARACTER_KNOWLEDGE", item["id"]) for item in row.get("knowledge", []))
            refs.update(("CHARACTER_MEMORY", item["id"]) for item in row.get("memories", []) if item.get("renderable", True))
        return [{"source_type": kind, "source_id": item_id} for kind, item_id in sorted(refs)]

    @staticmethod
    def _allowed_reveals(db: Session, project_id: str, request: dict[str, Any], pov_character_id: str | None) -> list[str]:
        # Canon status never authorizes raw proposition injection; only formal visible history does.
        return []

    def _labels(self, db: Session, scenes: list[dict[str, Any]]) -> dict[str, str]:
        ids = sorted({item for scene in scenes for item in scene["participants"]})
        labels = {item: db.get(Character, item).name for item in ids if db.get(Character, item)}
        entity_ids = sorted({item.get("target_id") for scene in scenes for item in scene.get("state_changes", []) if item.get("target_type") == "WORLD_ENTITY" and item.get("target_id")})
        labels.update({item: db.get(WorldEntity, item).name for item in entity_ids if db.get(WorldEntity, item)})
        return labels

    def _subjective(
        self,
        db: Session,
        scenes: list[dict[str, Any]],
        pov_character_id: str | None,
        mode: WriterPOVMode,
        project_id: str,
        allowed_reveals: set[str],
        *,
        branch: ChapterWorldBranch | None = None,
    ) -> list[dict[str, Any]]:
        if mode == WriterPOVMode.OBJECTIVE or not pov_character_id:
            return []
        branch_service = None
        if branch:
            from .chapter_world_branch import ChapterWorldBranchService
            branch_service = ChapterWorldBranchService()
        rows = []
        for scene in scenes:
            scene_id = scene["scene_id"]
            staged_knowledge = {
                item.id: item
                for item in branch_service.cognition_rows(
                    db, pov_character_id, "KNOWLEDGE",
                    branch=branch, before_scene_id=scene_id,
                )
            } if branch_service else {}
            staged_memories = {
                item.id: item
                for item in branch_service.cognition_rows(
                    db, pov_character_id, "MEMORY",
                    branch=branch, before_scene_id=scene_id,
                )
            } if branch_service else {}
            for turn in scene["turns"]:
                decision = turn.get("decision")
                if decision and decision.get("character_id") == pov_character_id:
                    formal = db.get(CharacterDecision, decision["id"])
                    knowledge_ids = [item.get("knowledge_id") for item in (decision.get("knowledge_used") or []) if isinstance(item, dict) and item.get("knowledge_id")]
                    memory_ids = [item.get("memory_id") if isinstance(item, dict) else item for item in (decision.get("memory_refs") or [])]
                    knowledge_by_id = {
                        item.id: item
                        for item in db.scalars(select(CharacterKnowledge).where(
                            CharacterKnowledge.id.in_(knowledge_ids),
                            CharacterKnowledge.character_id == pov_character_id,
                        )).all()
                    } if knowledge_ids else {}
                    knowledge_by_id.update(staged_knowledge)
                    blocked_secret_propositions = set(db.scalars(select(CanonFact.proposition).where(CanonFact.project_id == project_id, CanonFact.fact_type == CanonType.SECRET_CANON, CanonFact.id.not_in(allowed_reveals))).all())
                    knowledge = [
                        knowledge_by_id[item_id]
                        for item_id in knowledge_ids
                        if item_id in knowledge_by_id
                        and knowledge_by_id[item_id].proposition not in blocked_secret_propositions
                    ]
                    memory_by_id = {
                        item.id: item
                        for item in db.scalars(select(CharacterMemory).where(
                            CharacterMemory.id.in_(memory_ids),
                            CharacterMemory.character_id == pov_character_id,
                        )).all()
                    } if memory_ids else {}
                    memory_by_id.update(staged_memories)
                    memories = [memory_by_id[item_id] for item_id in memory_ids if item_id in memory_by_id]
                    has_unresolved_secret = bool(db.scalar(select(CanonFact.id).where(CanonFact.project_id == project_id, CanonFact.fact_type == CanonType.SECRET_CANON).limit(1)))
                    visible_memories = []
                    for memory in memories:
                        # Without a structured proof, any secret canon makes raw memory unsafe.
                        blocked = has_unresolved_secret
                        visible_memories.append({"id": memory.id, "content": None if blocked else memory.content, "confidence": memory.confidence, "content_redacted": blocked, "renderable": not blocked})
                    rows.append({"scene_id": scene_id, "character_id": pov_character_id, "chosen_action": decision.get("chosen_action"), "motivation": formal.motivation if formal else None, "knowledge": [{"id": item.id, "proposition": item.proposition, "status": _value(item.status), "confidence": item.confidence} for item in knowledge], "memories": visible_memories})
        return rows


class WriterGroundingValidator:
    """Validate only structured references; prose itself is never treated as fact."""

    def validate(self, output: dict[str, Any], context: dict[str, Any]) -> dict[str, Any]:
        source = context.get("source_manifest", {})
        scenes = {item["scene_id"]: item for item in source.get("scenes", [])}
        issues: list[dict[str, Any]] = []
        expected_coverage = [item["scene_id"] for item in source.get("scenes", [])]
        if output.get("scene_coverage") != expected_coverage:
            issues.append({"code": "WRITER_SCENE_COVERAGE_INVALID", "blocking": True})
        allowed_refs = {(item["source_type"], item["source_id"]) for item in context.get("renderable_source_refs", [])}
        allowed_types = {"SCENE", "TURN", "CHARACTER_DECISION", "WORLD_RESOLUTION", "STATE_DELTA_ITEM", "TIMELINE_EVENT", "CHARACTER_KNOWLEDGE", "CHARACTER_MEMORY", "CANON_FACT"}
        for ref in output.get("source_refs", []) or []:
            key = (ref.get("source_type"), ref.get("source_id")) if isinstance(ref, dict) else (None, None)
            if key[0] not in allowed_types or key not in allowed_refs:
                issues.append({"code": "WRITER_SOURCE_REF_INVALID", "blocking": True, "source_type": key[0], "source_id": key[1]})
        experiment = context.get("literary_experiment") or {}
        if experiment.get("condition") == "B_MEMORY" and not (output.get("literary_summary") or "").strip():
            issues.append({"code": "LITERARY_EXPERIMENT_SUMMARY_REQUIRED", "blocking": True})
        if experiment.get("condition") == "B_MEMORY" and not output.get("character_memory_updates"):
            issues.append({"code": "LITERARY_EXPERIMENT_MEMORY_REQUIRED", "blocking": True})
        if experiment.get("condition") != "B_MEMORY" and (
            output.get("literary_summary") or output.get("character_memory_updates")
        ):
            issues.append({"code": "LITERARY_EXPERIMENT_AUXILIARY_OUTPUT_NOT_ALLOWED", "blocking": True})
        if not experiment and (output.get("literary_summary") or output.get("character_memory_updates")):
            issues.append({"code": "LITERARY_EXPERIMENT_AUXILIARY_OUTPUT_OUTSIDE_EXPERIMENT", "blocking": True})
        participant_ids = {
            character_id
            for scene in source.get("scenes", [])
            for character_id in scene.get("participants", [])
            if isinstance(character_id, str)
        }
        for memory in output.get("character_memory_updates", []) or []:
            character_id = memory.get("character_id") if isinstance(memory, dict) else None
            if character_id not in participant_ids:
                issues.append({"code": "LITERARY_EXPERIMENT_MEMORY_CHARACTER_INVALID", "blocking": True})
        expected_pov = context.get("pov_character_id")
        if expected_pov is None:
            expected_pov = (context.get("rendering_contract") or {}).get("pov_character_id")
        if output.get("pov_character_id") != expected_pov:
            issues.append({"code": "WRITER_POV_MISMATCH", "blocking": True})
        return {"valid": not any(item.get("blocking", True) for item in issues), "issues": issues}


class WriterProjectionAudit:
    def audit(self, db: Session, chapter_id: str) -> dict[str, Any]:
        chapter = db.get(Chapter, chapter_id)
        if not chapter:
            raise WriterDomainError("CHAPTER_NOT_FOUND")
        if not chapter.current_writer_draft_id:
            return {"valid": True, "tracked": False}
        draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
        valid = bool(draft and draft.project_id == chapter.project_id and draft.chapter_id == chapter.id and _value(draft.status) == WriterDraftStatus.ADOPTED.value and chapter.writer_content_fingerprint == draft.content_fingerprint and chapter.writer_context_fingerprint == draft.writer_context_fingerprint and chapter.word_count == draft.word_count and chapter.content == draft.content)
        if not valid:
            raise WriterDomainError("WRITER_PROJECTION_INVALID")
        return {"valid": True, "tracked": True, "draft_id": draft.id}


class WriterProjectionService:
    def __init__(self, provider_factory=None, failure_injector=None):
        self.provider_factory = provider_factory
        self.failure_injector = failure_injector

    def preview(self, db: Session, chapter_id: str, request: dict[str, Any] | None = None) -> dict[str, Any]:
        source = WriterChapterSourceBuilder().build(db, chapter_id)
        context = WriterContextBuilder().build(db, source, request or {})
        project = db.get(__import__("app.models", fromlist=["Project"]).Project, source["chapter"].project_id)
        config = context["source_manifest"]["rendering_config"]
        prompt_fingerprint = self.prompt_fingerprint(context)
        return {"chapter_id": chapter_id, "chapter_number": source["chapter"].number, "structure_status": _value(source["chapter"].structure_status), "source_scene_ids": source["source_scene_ids"], "chapter_source_fingerprint": source["source_fingerprint"], "writer_context_fingerprint": context["writer_context_fingerprint"], "planning_task": context.get("planning_task"), "writing_bible": {"id": context["writing_bible"].id, "version": context["writing_bible"].version, "fingerprint": context["fingerprints"]["writing_bible"]} if context.get("writing_bible") else {"id": None, "version": None, "fingerprint": "writer-default-v1"}, "pov_mode": context["pov_mode"].value, "pov_character_id": context["pov_character_id"], "target_words": config["target_words"], "min_words": config["min_words"], "max_words": config["max_words"], "rendering_config": config, "source_counts": {"scenes": len(source["scenes"]), "refs": len(context["renderable_source_refs"])}, "visibility": {"renderable_ref_count": len(context["renderable_source_refs"])}, "prompt_fingerprint": prompt_fingerprint, "request_fingerprint": self.request_fingerprint(request or {}, context)}

    @staticmethod
    def request_fingerprint(request: dict[str, Any], context: dict[str, Any] | None = None) -> str:
        semantic = {key: request.get(key) for key in sorted(request) if key not in {"client_request_id", "force_replace_untracked"}}
        if context:
            semantic["writer_context_fingerprint"] = context.get("writer_context_fingerprint")
        return _fp(semantic, "writer-request-v1")

    @staticmethod
    def prompt_fingerprint(context: dict[str, Any]) -> str:
        return _fp(WriterPromptBuilder().build(context), "writer-prompt-v3")

    def render(self, db: Session, chapter_id: str, request: dict[str, Any] | None = None, *, provider=None, model: str | None = None, settings=None) -> ChapterWriterDraft:
        request = dict(request or {})
        if request.get("idempotency_key") and not request.get("client_request_id"):
            request["client_request_id"] = request["idempotency_key"]
        locked_chapter = db.scalar(select(Chapter).where(Chapter.id == chapter_id).with_for_update())
        if not locked_chapter:
            raise WriterDomainError("CHAPTER_NOT_FOUND")
        from .authoring import ensure_chapter_unsealed
        ensure_chapter_unsealed(db, locked_chapter)
        source = WriterChapterSourceBuilder().build(db, chapter_id)
        context = WriterContextBuilder().build(db, source, request)
        request_fp = self.request_fingerprint(request, context)
        client_request_id = request.get("client_request_id")
        chapter = source["chapter"]
        if client_request_id:
            existing = db.scalar(select(ChapterWriterDraft).where(ChapterWriterDraft.chapter_id == chapter.id, ChapterWriterDraft.client_request_id == client_request_id))
            if existing:
                if existing.request_fingerprint != request_fp:
                    raise WriterDomainError("WRITER_REQUEST_MISMATCH")
                if _value(existing.status) == WriterDraftStatus.STALE.value:
                    raise WriterDomainError("WRITER_DRAFT_STALE")
                return existing
        prior = db.scalar(select(ChapterWriterDraft).where(ChapterWriterDraft.chapter_id == chapter.id, ChapterWriterDraft.status.in_([WriterDraftStatus.VALIDATED, WriterDraftStatus.ADOPTED])).order_by(ChapterWriterDraft.version.desc(), ChapterWriterDraft.id.desc()))
        if prior and prior.chapter_source_fingerprint != source["source_fingerprint"] and _value(prior.status) not in {WriterDraftStatus.SUPERSEDED.value, WriterDraftStatus.STALE.value}:
            prior.status = WriterDraftStatus.STALE; prior.stale_at = datetime.utcnow()
        version = (db.scalar(select(func.max(ChapterWriterDraft.version)).where(ChapterWriterDraft.chapter_id == chapter.id)) or 0) + 1
        source_manifest = WriterContextFingerprintBuilder().source_manifest_with_component_fingerprints(
            context["source_manifest"], context,
        )
        draft = ChapterWriterDraft(project_id=chapter.project_id, chapter_id=chapter.id, version=version, status=WriterDraftStatus.GENERATING, origin=WriterDraftOrigin.WRITER, client_request_id=client_request_id, request_fingerprint=request_fp, chapter_structure_fingerprint=source["structure_fingerprint"], chapter_source_fingerprint=source["source_fingerprint"], writer_context_fingerprint=context["writer_context_fingerprint"], source_structure_status=_value(chapter.structure_status), source_scene_ids=source["source_scene_ids"], source_manifest=source_manifest, writing_bible_id=context["writing_bible"].id if context.get("writing_bible") else None, writing_bible_version=context["writing_bible"].version if context.get("writing_bible") else None, writing_bible_fingerprint=context["fingerprints"]["writing_bible"], pov_mode=context["pov_mode"], pov_character_id=context["pov_character_id"], parent_draft_id=prior.id if prior else None)
        db.add(draft); db.flush()
        try:
            route_provider, route_model = self._provider(db, chapter.project_id, provider, model, settings)
        except ModelProviderError as exc:
            trace = ExecutionTraceRecorder().start(db, project_id=chapter.project_id, stage="WRITER", source_type="CHAPTER_WRITER_DRAFT", source_id=draft.id, model=model, input_fingerprint=context["writer_context_fingerprint"])
            draft.status = WriterDraftStatus.FAILED; draft.validation_report = {"valid": False, "issues": [{"code": exc.code, "blocking": True}]}; draft.completed_at = datetime.utcnow(); ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, validation_report=draft.validation_report); db.flush(); return draft
        trace = ExecutionTraceRecorder().start(db, project_id=chapter.project_id, stage="WRITER", source_type="CHAPTER_WRITER_DRAFT", source_id=draft.id, provider=getattr(route_provider, "name", None), model=route_model, input_fingerprint=context["writer_context_fingerprint"])
        length_repair: dict[str, Any] | None = None
        result = None
        try:
            writer_messages = WriterPromptBuilder().build(context)
            result = route_provider.generate(writer_messages, route_model)
            try:
                parsed = self._parse(result.content)
            except (ValueError, TypeError, json.JSONDecodeError) as first_error:
                # A formatting miss should get one model-side repair attempt
                # before another strict schema repair is attempted.
                repair_messages = writer_messages + [
                    {"role": "assistant", "content": result.content},
                    {"role": "user", "content": json.dumps({
                        "instruction": "Repair the response into exactly one valid JSON object. Match the original Writer output contract, include every required field with the exact field names and types, and do not add Markdown or commentary.",
                        "validation_error": str(first_error) or MODEL_OUTPUT_INVALID,
                        "required_fields": {
                            "chapter_title": "string or null",
                            "prose": "non-empty string",
                            "scene_coverage": "array of ordered visible scene IDs",
                            "source_refs": "array of objects with source_type and source_id",
                            "pov_character_id": "string or null",
                            "task_coverage": "array of strings",
                            "task_forbidden_hits": "array of strings",
                        },
                    }, ensure_ascii=False)},
                ]
                result = route_provider.generate(repair_messages, route_model)
                try:
                    parsed = self._parse(result.content)
                except (ValueError, TypeError, json.JSONDecodeError) as second_error:
                    strict_repair_messages = repair_messages + [
                        {"role": "assistant", "content": result.content},
                        {"role": "user", "content": json.dumps({
                            "instruction": "The previous correction still failed validation. Return exactly one complete valid JSON object using all original Writer contract fields and types. Do not add Markdown, explanations, or extra fields.",
                            "validation_error": str(second_error) or MODEL_OUTPUT_INVALID,
                            "required_fields": {
                                "chapter_title": "string or null",
                                "prose": "non-empty string within the requested length range",
                                "scene_coverage": "array of strings containing visible scene IDs",
                                "source_refs": "array of objects, each with string source_type and source_id",
                                "pov_character_id": "string or null",
                                "task_coverage": "array of strings, [] when unknown",
                                "task_forbidden_hits": "array of strings, [] when unknown",
                            },
                        }, ensure_ascii=False)},
                    ]
                    result = route_provider.generate(strict_repair_messages, route_model)
                    parsed = self._parse(result.content)
            render_config = context["source_manifest"]["rendering_config"]
            minimum_length = render_config.get("min_words")
            maximum_length = render_config.get("max_words")
            if minimum_length is not None or maximum_length is not None:
                initial_length = WriterWordCounter().count(parsed["prose"])
                final_length = initial_length
                repair_attempts = 0
                target_length = render_config.get("target_words") or minimum_length or maximum_length
                while repair_attempts < 5 and (
                    (minimum_length is not None and final_length < minimum_length)
                    or (maximum_length is not None and final_length > maximum_length)
                ):
                    over_maximum = maximum_length is not None and final_length > maximum_length
                    if over_maximum:
                        direction_instruction = (
                            "The JSON was valid, but its prose exceeds the maximum length. Edit the same complete chapter shorter. "
                            "Remove repetition, redundant explanation, and excess phrasing while preserving every scene's causal role. "
                            "Do not remove required events, character choices, supported facts, POV, or scene coverage. "
                            "Aim near the target and remain between the minimum and maximum. Do not summarize the chapter."
                        )
                        required_adjustment = final_length - maximum_length
                        adjustment_field = "minimum_characters_to_remove"
                    else:
                        direction_instruction = (
                            "The JSON was valid, but its prose is below the required minimum length. "
                            "Expand the same complete chapter, adding substantial development rather than returning a summary. "
                            "Add enough material to exceed the minimum by a small margin, aiming at the target; never exceed the maximum. "
                            "Expand only by deepening recorded scene beats, supported sensory details, in-POV attention and natural dialogue. "
                            "Do not add events, actions, decisions, knowledge, people, outcomes, locations, or causal facts absent from the supplied context."
                        )
                        required_adjustment = minimum_length - final_length
                        adjustment_field = "minimum_additional_characters_needed"
                    repair_messages = writer_messages + [
                        {"role": "assistant", "content": result.content},
                        {"role": "user", "content": json.dumps({
                            "instruction": direction_instruction + " Preserve the same scene coverage, source references, POV character, title, and exact JSON field types. Return only the complete JSON object, without Markdown or explanation.",
                            "length_requirement": {
                                "minimum_chinese_characters": minimum_length,
                                "target_chinese_characters": target_length,
                                "maximum_chinese_characters": maximum_length,
                                "current_prose_character_count": final_length,
                                adjustment_field: required_adjustment,
                                "length_repair_attempt": repair_attempts + 1,
                            },
                        }, ensure_ascii=False)},
                    ]
                    result = route_provider.generate(repair_messages, route_model)
                    try:
                        parsed = self._parse(result.content)
                    except (ValueError, TypeError, json.JSONDecodeError) as length_repair_error:
                        format_repair_messages = repair_messages + [
                            {"role": "assistant", "content": result.content},
                            {
                                "role": "user",
                                "content": json.dumps({
                                    "instruction": (
                                        "The length correction did not match the Writer JSON schema. Return exactly one complete JSON object "
                                        "with the original Writer contract fields and valid JSON types. Keep the corrected prose within the supplied "
                                        "minimum and maximum character limits. Include no Markdown, commentary, or additional fields."
                                    ),
                                    "validation_error": str(length_repair_error) or MODEL_OUTPUT_INVALID,
                                    "required_fields": {
                                        "chapter_title": "string or null",
                                        "prose": "non-empty string",
                                        "scene_coverage": "array of visible scene IDs",
                                        "source_refs": "array of visible source reference objects",
                                        "pov_character_id": "string or null",
                                        "task_coverage": "optional array of strings",
                                        "task_forbidden_hits": "optional array of strings",
                                    },
                                }, ensure_ascii=False),
                            },
                        ]
                        result = route_provider.generate(format_repair_messages, route_model)
                        parsed = self._parse(result.content)
                    repair_attempts += 1
                    final_length = WriterWordCounter().count(parsed["prose"])
                if repair_attempts:
                    length_repair = {
                        "attempts": repair_attempts,
                        "initial_length": initial_length,
                        "final_length": final_length,
                        "minimum_length_met": minimum_length is None or final_length >= minimum_length,
                        "maximum_length_met": maximum_length is None or final_length <= maximum_length,
                    }
            report = WriterGroundingValidator().validate(parsed, context)
            if length_repair:
                report["length_repair"] = length_repair
            report["task_coverage"] = parsed.get("task_coverage", [])
            report["task_forbidden_hits"] = parsed.get("task_forbidden_hits", [])
            if context.get("literary_experiment"):
                report["literary_experiment"] = {
                    "condition": context["literary_experiment"]["condition"],
                    "literary_summary": parsed.get("literary_summary"),
                    "character_memory_updates": parsed.get("character_memory_updates", []),
                }
            draft.provider = result.provider; draft.model = result.model; draft.model_request_id = result.request_id; draft.prompt_fingerprint = self.prompt_fingerprint(context); draft.title_candidate = parsed.get("chapter_title"); draft.content = parsed.get("prose", "")
            draft.content_fingerprint = _fp(draft.content, "writer-content-v1"); draft.word_count = WriterWordCounter().count(draft.content); draft.scene_coverage = parsed.get("scene_coverage", []); draft.source_refs = parsed.get("source_refs", [])
            draft.validation_report = report; draft.completed_at = datetime.utcnow()
            draft.source_manifest = {
                **(draft.source_manifest or {}),
                "planning_task": context.get("planning_task"),
                "literary_experiment": context.get("literary_experiment"),
            }
            if not report["valid"]:
                draft.status = WriterDraftStatus.REJECTED
                ExecutionTraceRecorder().block(trace, report["issues"][0]["code"], validation_report=report, request_id=result.request_id, reported_model=result.reported_model)
            else:
                project = db.get(__import__("app.models", fromlist=["Project"]).Project, chapter.project_id)
                config = context["source_manifest"]["rendering_config"]
                min_words = config["min_words"]
                max_words = config["max_words"]
                if min_words is not None and draft.word_count < min_words or max_words is not None and draft.word_count > max_words:
                    report["valid"] = False
                    report.setdefault("issues", []).append({
                        "code": "WRITER_WORD_COUNT_OUT_OF_RANGE",
                        "blocking": True,
                        "word_count": draft.word_count,
                        "minimum_words": min_words,
                        "maximum_words": max_words,
                    })
                    draft.validation_report = report; draft.status = WriterDraftStatus.REJECTED
                    ExecutionTraceRecorder().block(trace, "WRITER_WORD_COUNT_OUT_OF_RANGE", validation_report=draft.validation_report, request_id=result.request_id, reported_model=result.reported_model)
                else:
                    draft.status = WriterDraftStatus.VALIDATED
                    ExecutionTraceRecorder().succeed(trace, latency_ms=result.latency_ms, request_id=result.request_id, output_fingerprint=draft.content_fingerprint, reported_model=result.reported_model)
        except ModelProviderError as exc:
            draft.status = WriterDraftStatus.FAILED; draft.validation_report = {"valid": False, "issues": [{"code": exc.code, "blocking": True}]}; draft.completed_at = datetime.utcnow(); ExecutionTraceRecorder().fail(trace, exc.code, upstream_status=exc.upstream_status, validation_report=draft.validation_report, reported_model=getattr(result, "reported_model", None)); db.flush()
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            code = str(exc) if str(exc) in {MODEL_OUTPUT_INVALID, "WRITER_OUTPUT_INVALID"} else MODEL_OUTPUT_INVALID
            draft.status = WriterDraftStatus.FAILED; draft.validation_report = {"valid": False, "issues": [{"code": code, "blocking": True}]}; draft.completed_at = datetime.utcnow(); ExecutionTraceRecorder().fail(trace, code, validation_report=draft.validation_report, reported_model=getattr(result, "reported_model", None))
        db.flush()
        return draft

    def adopt(self, db: Session, draft_id: str, *, force_replace_untracked: bool = False, replace_title: bool = False) -> Chapter:
        draft = db.get(ChapterWriterDraft, draft_id)
        if not draft:
            raise WriterDomainError("WRITER_DRAFT_NOT_FOUND")
        if _value(draft.status) == WriterDraftStatus.ADOPTED.value:
            chapter = db.get(Chapter, draft.chapter_id)
            if chapter and chapter.current_writer_draft_id == draft.id:
                return chapter
        if _value(draft.status) != WriterDraftStatus.VALIDATED.value:
            raise WriterDomainError("WRITER_DRAFT_STALE" if _value(draft.status) == WriterDraftStatus.STALE.value else "WRITER_DRAFT_NOT_VALIDATED")
        locked_chapter = db.scalar(select(Chapter).where(Chapter.id == draft.chapter_id).with_for_update())
        if not locked_chapter:
            raise WriterDomainError("CHAPTER_NOT_FOUND")
        if locked_chapter.pending_world_branch_id:
            raise WriterDomainError("CHAPTER_WORLD_BRANCH_REQUIRES_REVIEW_ADOPTION")
        from .authoring import ensure_chapter_unsealed
        ensure_chapter_unsealed(db, locked_chapter)
        try:
            current = WriterChapterSourceBuilder().build(db, draft.chapter_id)
        except WriterDomainError as exc:
            draft.status = WriterDraftStatus.STALE; draft.stale_at = datetime.utcnow(); db.flush(); raise WriterDomainError("WRITER_SOURCE_CHANGED") from exc
        if current["source_fingerprint"] != draft.chapter_source_fingerprint:
            draft.status = WriterDraftStatus.STALE; draft.stale_at = datetime.utcnow(); db.flush(); raise WriterDomainError("WRITER_DRAFT_STALE")
        chapter = current["chapter"]
        try:
            config = dict((draft.source_manifest or {}).get("rendering_config") or {})
            adopt_request = {
                "pov_mode": config.get("pov_mode", _value(draft.pov_mode)),
                "pov_character_id": config.get("pov_character_id", draft.pov_character_id),
                "literary_experiment": (draft.source_manifest or {}).get("literary_experiment"),
            }
            for field in WriterRenderConfigResolver.fields:
                if config.get("explicit", {}).get(field):
                    adopt_request[field] = config.get(field)
            current_context = WriterContextBuilder().build(db, current, adopt_request)
        except WriterDomainError as exc:
            draft.status = WriterDraftStatus.STALE; draft.stale_at = datetime.utcnow(); db.flush(); raise WriterDomainError("WRITER_STYLE_SOURCE_CHANGED") from exc
        if current_context["writer_context_fingerprint"] != draft.writer_context_fingerprint:
            mismatches = WriterContextFingerprintBuilder().mismatched_components(
                draft.source_manifest, current_context,
            )
            draft.status = WriterDraftStatus.STALE
            draft.stale_at = datetime.utcnow()
            db.flush()
            detail = {"mismatched_writer_context_components": mismatches} if mismatches else None
            raise WriterDomainError("WRITER_STYLE_SOURCE_CHANGED", detail)
        if chapter.content is not None and chapter.current_writer_draft_id is None and not force_replace_untracked:
            raise WriterDomainError("CHAPTER_CONTENT_UNTRACKED")
        prior = db.get(ChapterWriterDraft, chapter.current_writer_draft_id) if chapter.current_writer_draft_id else None
        if prior and prior.id != draft.id and _value(prior.status) == WriterDraftStatus.ADOPTED.value:
            prior.status = WriterDraftStatus.SUPERSEDED
        if chapter.current_quality_assessment_id:
            quality = db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id)
            if quality:
                quality.status = QualityAssessmentStatus.STALE
                quality.active = False
                quality.stale_at = datetime.utcnow()
            chapter.current_quality_assessment_id = None
            chapter.quality_status = "STALE"
            chapter.quality_content_fingerprint = None
            chapter.quality_approved_at = None
            chapter.quality_report = {}
        chapter.status = "DRAFT"
        chapter.content = draft.content
        if replace_title or chapter.title is None:
            chapter.title = draft.title_candidate or chapter.title
        chapter.word_count = draft.word_count; chapter.writer_content_fingerprint = draft.content_fingerprint; chapter.writer_context_fingerprint = draft.writer_context_fingerprint; chapter.current_writer_draft_id = draft.id; chapter.written_at = datetime.utcnow()
        self._inject("AFTER_CHAPTER_CONTENT_BEFORE_DRAFT_FINALIZATION")
        draft.status = WriterDraftStatus.ADOPTED; draft.adopted_at = datetime.utcnow(); db.flush(); WriterProjectionAudit().audit(db, chapter.id)
        return chapter

    def _inject(self, stage: str) -> None:
        if self.failure_injector:
            self.failure_injector(stage)

    def _provider(self, db: Session, project_id: str, provider, model, settings):
        if provider is not None:
            return provider, model or "writer-test-model"
        settings = settings or __import__("app.settings", fromlist=["get_settings"]).get_settings()
        route = ModelRouter().resolve(db, project_id, settings, "WRITER")
        key = ProviderCredentialResolver().generation_key(db, project_id, settings)
        config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == project_id))
        provider = get_model_provider(
            settings, route.provider, route.base_url, key,
            timeout_seconds=config.request_timeout_seconds if config else None,
            max_retries=config.max_retries if config else 0,
            rate_limit_per_minute=config.rate_limit_per_minute if config else 0,
        )
        return provider, model or route.model

    @staticmethod
    def _parse(content: str) -> dict[str, Any]:
        raw = content.strip()
        # OpenAI-compatible providers, including DeepSeek, occasionally wrap
        # an otherwise valid structured response in one Markdown JSON fence.
        # Treat that transport decoration as equivalent JSON, while retaining
        # Pydantic's strict schema validation below.
        if raw.startswith("```"):
            lines = raw.splitlines()
            if len(lines) < 3 or not lines[-1].strip().startswith("```"):
                raise ValueError("MODEL_OUTPUT_INVALID")
            raw = "\n".join(lines[1:-1]).strip()
        try:
            # Some compatible providers add a short preamble or trailing note
            # around the object. Accept exactly one decodable object and keep
            # the strict output contract as the authority on its fields.
            def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
                value: dict[str, Any] = {}
                for key, item in pairs:
                    if key in value:
                        raise ValueError("MODEL_OUTPUT_INVALID")
                    value[key] = item
                return value

            decoder = json.JSONDecoder(object_pairs_hook=reject_duplicate_keys)
            objects: list[dict[str, Any]] = []
            skip_until = 0
            # An explicit JSON envelope must not be rescued by decoding its children.
            if raw.startswith(("{", "[")):
                try:
                    candidate, skip_until = decoder.raw_decode(raw)
                except json.JSONDecodeError as exc:
                    raise ValueError("MODEL_OUTPUT_INVALID") from exc
                if not isinstance(candidate, dict):
                    raise ValueError("MODEL_OUTPUT_INVALID")
                objects.append(candidate)
            for index, character in enumerate(raw):
                if index < skip_until or character != "{":
                    continue
                try:
                    candidate, end = decoder.raw_decode(raw, index)
                except json.JSONDecodeError:
                    continue
                if isinstance(candidate, dict):
                    objects.append(candidate)
                    skip_until = end
            if len(objects) != 1:
                raise ValueError("MODEL_OUTPUT_INVALID")
            value = WriterOutputPayload.model_validate(objects[0])
        except ValidationError as exc:
            if any(tuple(item.get("loc") or ()) == ("prose",) and item.get("type") == "string_too_short" for item in exc.errors()):
                raise ValueError("WRITER_OUTPUT_INVALID") from exc
            raise ValueError("MODEL_OUTPUT_INVALID") from exc
        if not any(
            not character.isspace()
            and unicodedata.category(character) not in {"Cc", "Cf"}
            and not unicodedata.category(character).startswith("M")
            for character in value.prose
        ):
            raise ValueError("WRITER_OUTPUT_INVALID")
        return value.model_dump(mode="json")


def prompt_source_manifest_projection(source_manifest: dict[str, Any]) -> dict[str, Any]:
    scenes = source_manifest.get("scenes")
    metadata_key = WriterContextFingerprintBuilder.component_metadata_key
    if not isinstance(scenes, list):
        return {key: value for key, value in source_manifest.items() if key != metadata_key}
    projected = {
        key: value for key, value in source_manifest.items()
        if key not in {"scenes", metadata_key}
    }
    projected["scenes"] = [
        {
            key: scene.get(key)
            for key in ("ordinal", "scene_id", "location", "participants")
        }
        for scene in scenes
        if isinstance(scene, dict)
    ]
    return projected


class WriterPromptBuilder:
    ENGINE_SYSTEM = "You are a prose renderer, not a plot planner. FORMAL_HISTORY is factual authority. SUBJECTIVE_POV may be mistaken. PLANNING_TASK is a binding chapter contract: fulfill its objective, start/end state, scene beats, mandatory events, reveal limits, and consequences without inventing facts. Each prose scene must be grounded in the recorded character actions that cite the corresponding scene beat; do not invent a beat completion that is absent from formal turns. Where the task and recorded actions provide a want or resistance, make it concrete, let supported choices change what characters can do next, and show the consequences those actions actually produce. Use supplied character voice profiles only as dialogue style guidance. Distinguish speakers through their stated diction, rhythm, and directness when those profiles exist, without turning profile notes into story facts or catchphrases. When a profile is absent, use the character's recorded action and context without inventing a fixed verbal tic. Let emotion emerge through action, attention, silence, and dialogue as the scene warrants. Vary sentence and paragraph rhythm with the moment instead of applying a repeated pattern. Do not reuse the same short speech attribution or paragraph-opening structure across nearby exchanges. In Chinese dialogue, do not attach a repeated standalone '他说。' or '她说。' to every line; when a speaker is clear, let the dialogue stand, and use a recorded action only when one actually occurred. Vary paragraph openings without changing facts or inventing gestures. WRITING_RULES are style only. RENDERING_FREEDOM applies only to prose expression. Do not invent events, outcomes, decisions, knowledge, secrets, items, injuries, locations, relationships, or causal facts. Do not reveal information outside the POV visibility contract. Avoid formulaic AI phrasing, generic summary, symmetrical slogans, and empty transitions. The prose must be a complete, developed novel scene, not a summary or synopsis, and must meet the explicit minimum and target Chinese-character counts in OUTPUT_CONTRACT. Count only the prose field; do not use JSON metadata toward the target. Return exactly one JSON object using exactly the field names and value types in OUTPUT_CONTRACT. Do not rename fields, replace arrays with strings, replace structured objects with labels, omit required keys, or add keys. In particular source_refs is an array of objects each containing source_type and source_id; scene_coverage, task_coverage and task_forbidden_hits are arrays of strings."
    BASELINE_SYSTEM = "You are the same baseline chapter Writer used by both simple-writing conditions. PLANNING_TASK is the binding outline contract for objective, conflict, must-events and forbidden reveals. PRIOR_CHAPTER_TEXTS provide the previously written story and are not a checklist. PRIOR_CHAPTER_SUMMARIES, when supplied, provide a compact continuity aid and are not a checklist. CHARACTER_MEMORY, when supplied, is limited to the named character's remembered perspective and can be incomplete. Write an engaging Chinese novel chapter with plausible character motives, consequential choices, causal action, natural dialogue and varied prose. Vary paragraph openings and dialogue attribution across nearby exchanges. In Chinese dialogue, do not repeat a standalone '他说。' or '她说。' after each line. When a speaker is clear, let the dialogue stand. Use gestures only when supported by the scene, not as filler to vary attribution. You may invent scene details that fit the task, but do not contradict its premise or disclose forbidden information. Keep the selected point of view. For the B_MEMORY condition, return a short factual literary_summary and only character_memory_updates grounded in this chapter prose. The prose must be a complete, developed novel scene, not a summary or synopsis, and must meet the explicit minimum and target Chinese-character counts in OUTPUT_CONTRACT. Count only the prose field; do not use JSON metadata toward the target. Return exactly one JSON object using exactly the field names and value types in OUTPUT_CONTRACT. Do not rename fields, replace arrays with strings, replace structured objects with labels, omit required keys, or add keys. In particular source_refs is an array of objects each containing source_type and source_id; scene_coverage, task_coverage and task_forbidden_hits are arrays of strings."
    BASE_OUTPUT_CONTRACT = {
        "chapter_title": "string|null",
        "prose": "non-empty string, Chinese chapter prose within the requested target length",
        "scene_coverage": "array<string> of ordered scene IDs; use [] if none",
        "source_refs": "array<{source_type: string, source_id: string}> using visible source IDs; use [] if none",
        "pov_character_id": "string|null, exactly the selected point-of-view character id when applicable",
        "task_coverage": "array<string> optional diagnostic only; use [] if none and never treat as event evidence",
        "task_forbidden_hits": "array<string> optional diagnostic only; use [] if none; Critic independently reviews forbidden events",
    }

    @classmethod
    def condition_template(cls, condition: str) -> tuple[str, dict[str, str]]:
        output_contract = dict(cls.BASE_OUTPUT_CONTRACT)
        if condition in {"A_BASELINE", "B_MEMORY"}:
            if condition == "B_MEMORY":
                output_contract["literary_summary"] = "short factual string summary of this chapter for the next chapter window"
                output_contract["character_memory_updates"] = "array<{character_id: string, memory: string}> grounded in this chapter prose; use [] if none"
            return cls.BASELINE_SYSTEM, output_contract
        if condition == "C_ENGINE":
            return cls.ENGINE_SYSTEM, output_contract
        raise ValueError("LITERARY_EXPERIMENT_CONDITION_INVALID")

    @classmethod
    def condition_prompt_fingerprint(cls, condition: str) -> str:
        system, output_contract = cls.condition_template(condition)
        return _fp({"system": system, "output_contract": output_contract}, "literary-writer-prompt-template-v1")

    def build(self, context: dict[str, Any]) -> list[dict[str, str]]:
        safe = {key: value for key, value in context.items() if key not in {"writing_bible", "pov_mode", "pov_character_id"}}
        experiment = safe.get("literary_experiment")
        condition = experiment.get("condition") if experiment else "C_ENGINE"
        system, output_contract = self.condition_template(condition)
        if safe.get("author_guidance"):
            system += (
                " AUTHOR_GUIDANCE is an additional chapter-specific author constraint. "
                "Follow it together with PLANNING_TASK, while FORMAL_HISTORY, the selected POV, "
                "and the structured visibility contract remain factual authority."
            )
        if experiment:
            from .literary_experiment_runner import project_writer_context
            safe = project_writer_context(safe, experiment)
        source_manifest = safe.get("source_manifest")
        if isinstance(source_manifest, dict) and isinstance(source_manifest.get("scenes"), list):
            expected_scene_ids = [
                str(scene["scene_id"])
                for scene in source_manifest["scenes"]
                if isinstance(scene, dict) and scene.get("scene_id")
            ]
            output_contract["scene_coverage"] = {
                "type": "array<string>",
                "required_exact_ordered_values": expected_scene_ids,
                "instruction": "Return exactly the required scene IDs in this order. Do not omit scenes or invent IDs.",
            }
            # formal_history.scenes already contains the exact POV-safe chapter
            # source. Keep only the identifiers needed for scene coverage and
            # avoid serializing that evidence a second time.
            safe["source_manifest"] = prompt_source_manifest_projection(source_manifest)
        rendering_config = ((safe.get("source_manifest") or {}).get("rendering_config") or {})
        output_contract["prose"] = {
            "type": "non-empty string",
            "minimum_chinese_character_count": rendering_config.get("min_words"),
            "target_chinese_character_count": rendering_config.get("target_words"),
            "maximum_chinese_character_count": rendering_config.get("max_words"),
            "counting_rule": "Each CJK ideograph counts as one. Write a complete developed scene, not a summary. Count prose only.",
        }
        return [
            {"role": "system", "content": system},
            {
                "role": "user",
                "content": json.dumps(
                    {"context": safe, "output_contract": output_contract},
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ),
            },
        ]
