"""Persistent candidate world state for an automatically written chapter."""
from __future__ import annotations

import copy
from datetime import datetime
from types import SimpleNamespace
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from .execution_trace import stable_fingerprint
from .formal_state import FormalStateIdentityService
from .models import (
    Chapter, ChapterSceneBinding, ChapterStructureStatus, ChapterWorldBranch,
    ChapterWorldBranchStatus, Character, KnowledgeStatus, Project, Scene, SceneStatus,
    StoryThread, StateDeltaItem, StateDeltaTargetType, WorldEntity,
)
from .revision import _pointer, _record
from .snapshot_storage import snapshot_fingerprint


BRANCH_MODE_INFO_KEY = "chapter_world_branch"


class ChapterWorldBranchService:
    @staticmethod
    def world_resolution_confirmation_key(
        performance_id: str,
        performance_turn_id: str | None = None,
    ) -> str:
        return (
            f"{performance_id}:{performance_turn_id}"
            if performance_turn_id
            else performance_id
        )

    EDITORIAL_CHAPTER_FIELDS = frozenset({
        "current_quality_assessment_id",
        "current_writer_draft_id",
        "quality_approved_at",
        "quality_content_fingerprint",
        "quality_report",
        "quality_status",
        "status",
        "word_count",
        "writer_content_fingerprint",
        "writer_context_fingerprint",
        "written_at",
    })
    collection_by_type = {
        StateDeltaTargetType.CHARACTER: "characters",
        StateDeltaTargetType.WORLD_ENTITY: "world_entities",
        StateDeltaTargetType.STORY_THREAD: "story_threads",
        StateDeltaTargetType.PROJECT: "project",
    }
    model_by_collection = {
        "characters": Character,
        "world_entities": WorldEntity,
        "story_threads": StoryThread,
        "project": Project,
    }

    def get_or_create(
        self,
        db: Session,
        project_id: str,
        run_id: str,
        chapter_number: int,
        *,
        history_fingerprint: str,
    ) -> ChapterWorldBranch:
        branch = db.scalar(select(ChapterWorldBranch).where(
            ChapterWorldBranch.run_id == run_id,
            ChapterWorldBranch.chapter_number == chapter_number,
        ).with_for_update())
        if branch:
            if branch.project_id != project_id:
                raise ValueError("CHAPTER_WORLD_BRANCH_SCOPE_MISMATCH")
            if branch.status not in {ChapterWorldBranchStatus.OPEN, ChapterWorldBranchStatus.READY}:
                raise ValueError("CHAPTER_WORLD_BRANCH_NOT_OPEN")
            if not branch.chapter_id:
                branch.chapter_id = self._chapter_shell(db, project_id, chapter_number, branch).id
            return branch

        project = db.scalar(select(Project).where(Project.id == project_id).with_for_update())
        if not project:
            raise LookupError("CHAPTER_WORLD_BRANCH_PROJECT_NOT_FOUND")
        base_fingerprint, _ = FormalStateIdentityService().current(db, project_id)
        branch = ChapterWorldBranch(
            project_id=project_id,
            run_id=run_id,
            chapter_number=chapter_number,
            status=ChapterWorldBranchStatus.OPEN,
            base_world_fingerprint=base_fingerprint,
            base_history_fingerprint=history_fingerprint,
            state_overrides={},
            scene_ids=[],
            performance_ids=[],
        )
        branch.current_fingerprint = self.fingerprint(branch)
        db.add(branch)
        db.flush()
        branch.chapter_id = self._chapter_shell(db, project_id, chapter_number, branch).id
        db.flush()
        return branch

    def _chapter_shell(self, db: Session, project_id: str, number: int, branch: ChapterWorldBranch) -> Chapter:
        chapter = db.scalar(select(Chapter).where(
            Chapter.project_id == project_id,
            Chapter.number == number,
            Chapter.active.is_(True),
        ).with_for_update())
        if chapter:
            if chapter.world_branch_id and chapter.world_branch_id != branch.id:
                raise ValueError("CHAPTER_WORLD_BRANCH_CHAPTER_OWNED")
            if chapter.pending_world_branch_id and chapter.pending_world_branch_id != branch.id:
                raise ValueError("CHAPTER_WORLD_BRANCH_CHAPTER_OWNED")
            if not chapter.pending_world_branch_id:
                chapter.pending_world_branch_id = branch.id
                db.flush()
            return chapter
        chapter = Chapter(
            project_id=project_id,
            world_branch_id=branch.id,
            pending_world_branch_id=branch.id,
            number=number,
            source_scene_ids=[],
            content=None,
            word_count=0,
            quality_report={},
            status="DRAFT",
            active=True,
            structure_status=ChapterStructureStatus.PROVISIONAL,
            start_sequence=None,
            end_sequence=None,
            structure_fingerprint=stable_fingerprint(
                {"branch_id": branch.id, "chapter_number": number},
                "chapter-world-branch-shell-v1",
            ),
            boundary_metadata={"world_branch_id": branch.id},
        )
        previous_sync = db.info.get("formal_state_sync_in_progress")
        db.info["formal_state_sync_in_progress"] = True
        try:
            db.add(chapter)
            db.flush()
        finally:
            if previous_sync is None:
                db.info.pop("formal_state_sync_in_progress", None)
            else:
                db.info["formal_state_sync_in_progress"] = previous_sync
        return chapter

    def activate(self, db: Session, branch: ChapterWorldBranch) -> None:
        if branch.status not in {ChapterWorldBranchStatus.OPEN, ChapterWorldBranchStatus.READY}:
            raise ValueError("CHAPTER_WORLD_BRANCH_NOT_OPEN")
        db.info[BRANCH_MODE_INFO_KEY] = branch

    @staticmethod
    def active(db: Session) -> ChapterWorldBranch | None:
        branch = db.info.get(BRANCH_MODE_INFO_KEY)
        if branch is not None and branch.status in {ChapterWorldBranchStatus.OPEN, ChapterWorldBranchStatus.READY}:
            return branch
        return None

    def for_chapter(self, db: Session, chapter: Chapter) -> ChapterWorldBranch | None:
        active = self.active(db)
        if active and active.chapter_id == chapter.id:
            return active
        branch_id = chapter.pending_world_branch_id or chapter.source_world_branch_id or chapter.world_branch_id
        return db.get(ChapterWorldBranch, branch_id) if branch_id else None

    def clear(self, db: Session) -> None:
        db.info.pop(BRANCH_MODE_INFO_KEY, None)

    def fingerprint(self, branch: ChapterWorldBranch) -> str:
        return stable_fingerprint({
            "base_world_fingerprint": branch.base_world_fingerprint,
            "state_overrides": branch.state_overrides or {},
            "staged_cognition": branch.staged_cognition or {},
            "state_changes": branch.state_changes or [],
            "scene_ids": branch.scene_ids or [],
        }, "chapter-world-branch-state-v1")

    @staticmethod
    def _author_world_context_fingerprint(
        branch: ChapterWorldBranch,
        performance_id: str,
        performance_turn_id: str | None = None,
    ) -> str:
        overrides = copy.deepcopy(branch.state_overrides or {})
        overrides.pop("author_confirmed_world_contexts", None)
        payload = {
            "performance_id": performance_id,
            "base_world_fingerprint": branch.base_world_fingerprint,
            "state_overrides": overrides,
            "state_changes": branch.state_changes or [],
            "scene_ids": branch.scene_ids or [],
        }
        if performance_turn_id:
            payload["performance_turn_id"] = performance_turn_id
        return stable_fingerprint(payload, "author-confirmed-branch-world-context-v1")

    def confirm_world_resolution_context(
        self,
        branch: ChapterWorldBranch,
        performance_id: str,
        performance_turn_id: str | None = None,
    ) -> None:
        """Authorize one resolver retry against the current candidate-branch turn."""
        overrides = copy.deepcopy(branch.state_overrides or {})
        confirmations = overrides.setdefault("author_confirmed_world_contexts", {})
        confirmation_key = self.world_resolution_confirmation_key(
            performance_id,
            performance_turn_id,
        )
        confirmations[confirmation_key] = {
            "performance_id": performance_id,
            "performance_turn_id": performance_turn_id,
            "context_fingerprint": self._author_world_context_fingerprint(
                branch,
                performance_id,
                performance_turn_id,
            ),
        }
        branch.state_overrides = overrides
        branch.current_fingerprint = self.fingerprint(branch)
        self.invalidate_writer_source(branch)

    def has_confirmed_world_resolution_context(
        self,
        branch: ChapterWorldBranch | None,
        performance_id: str | None,
        performance_turn_id: str | None = None,
    ) -> bool:
        if not branch or not performance_id:
            return False
        confirmation_key = self.world_resolution_confirmation_key(
            performance_id,
            performance_turn_id,
        )
        confirmation = ((branch.state_overrides or {}).get(
            "author_confirmed_world_contexts", {}
        ) or {}).get(confirmation_key)
        if not isinstance(confirmation, dict):
            return False
        if (
            confirmation.get("performance_id", performance_id) != performance_id
            or confirmation.get("performance_turn_id") != performance_turn_id
        ):
            return False
        return confirmation.get("context_fingerprint") == self._author_world_context_fingerprint(
            branch,
            performance_id,
            performance_turn_id,
        )

    def rebase_empty_branch(
        self,
        db: Session,
        branch: ChapterWorldBranch,
        *,
        world_fingerprint: str,
        history_fingerprint: str,
    ) -> None:
        """Rebase a failed, still-empty candidate chapter after author context changes.

        A branch with any candidate scenes, state deltas or staged cognition must
        keep its original baseline and go through normal review/recovery.
        """
        persisted = db.scalar(
            select(ChapterWorldBranch).where(ChapterWorldBranch.id == branch.id).with_for_update()
        )
        if not persisted or persisted.status != ChapterWorldBranchStatus.OPEN:
            raise ValueError("CHAPTER_WORLD_BRANCH_NOT_OPEN")
        if (
            persisted.scene_ids
            or persisted.performance_ids
            or persisted.state_changes
            or persisted.state_overrides
            or (persisted.staged_cognition or {}).get("scenes")
        ):
            raise ValueError("CHAPTER_WORLD_BRANCH_REBASE_NOT_EMPTY")
        persisted.base_world_fingerprint = world_fingerprint
        persisted.base_history_fingerprint = history_fingerprint
        persisted.current_fingerprint = self.fingerprint(persisted)
        self.invalidate_writer_source(persisted)
        db.flush()

    def rebase_after_verified_editorial_changes(
        self,
        db: Session,
        branch: ChapterWorldBranch,
        baseline_payload: dict[str, Any],
    ) -> str:
        """Refresh a staged branch only when its baseline diff is editorial metadata.

        The caller must supply the complete, previously persisted world payload
        whose fingerprint equals the branch base. This path preserves all
        staged scenes, performances, cognition, and state changes.
        """
        persisted = db.scalar(
            select(ChapterWorldBranch).where(ChapterWorldBranch.id == branch.id).with_for_update()
        )
        if not persisted or persisted.status != ChapterWorldBranchStatus.OPEN:
            raise ValueError("CHAPTER_WORLD_BRANCH_NOT_OPEN")
        if self.active(db):
            raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_ACTIVE_CONTEXT")
        if snapshot_fingerprint(baseline_payload) != persisted.base_world_fingerprint:
            raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_BASELINE_INVALID")

        from .director import DirectorContextBuilder
        from .versioning import WorldSnapshotBuilder

        current_payload, current_fingerprint = WorldSnapshotBuilder().build(db, persisted.project_id)
        self.validate_editorial_snapshot_delta(
            baseline_payload,
            current_payload,
            chapter_number=persisted.chapter_number,
        )

        current_history = DirectorContextBuilder().build(db, persisted.project_id)[
            "current_history_fingerprint"
        ]
        if current_history != persisted.base_history_fingerprint:
            raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_HISTORY_CHANGED")

        persisted.base_world_fingerprint = current_fingerprint
        persisted.current_fingerprint = self.fingerprint(persisted)
        self.invalidate_writer_source(persisted)
        db.flush()
        return current_fingerprint

    @classmethod
    def validate_editorial_snapshot_delta(
        cls,
        baseline_payload: dict[str, Any],
        current_payload: dict[str, Any],
        *,
        chapter_number: int,
    ) -> None:
        baseline_rows = cls._snapshot_rows(baseline_payload)
        current_rows = cls._snapshot_rows(current_payload)
        if baseline_rows.keys() != current_rows.keys():
            raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_SCOPE_CHANGED")

        changed = False
        for row_key, baseline_row in baseline_rows.items():
            current_row = current_rows[row_key]
            changed_fields = {
                field
                for field in baseline_row.keys() | current_row.keys()
                if baseline_row.get(field) != current_row.get(field)
                or type(baseline_row.get(field)) is not type(current_row.get(field))
            }
            if not changed_fields:
                continue
            collection, _ = row_key
            if collection != "chapters" or not changed_fields <= cls.EDITORIAL_CHAPTER_FIELDS:
                raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_SCOPE_CHANGED")
            if int(current_row.get("number") or 0) >= chapter_number:
                raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_SCOPE_CHANGED")
            changed = True
        if not changed:
            raise ValueError("CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_NOT_NEEDED")

    @staticmethod
    def _snapshot_rows(payload: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
        rows: dict[tuple[str, str], dict[str, Any]] = {}
        project = payload.get("project") or {}
        if project.get("id"):
            rows[("project", str(project["id"]))] = project
        for collection, values in payload.items():
            if collection == "project":
                continue
            for value in values or []:
                if value.get("id"):
                    rows[(collection, str(value["id"]))] = value
        return rows

    @staticmethod
    def invalidate_writer_source(branch: ChapterWorldBranch) -> None:
        if branch.writer_source_manifest:
            branch.writer_source_manifest = {}
            branch.source_fingerprint = None

    def effective_record(self, db: Session, row: Any) -> dict[str, Any]:
        branch = self.active(db)
        record = _record(row)
        if not branch:
            return record
        collection = None
        if isinstance(row, Character):
            collection = "characters"
        elif isinstance(row, WorldEntity):
            collection = "world_entities"
        elif isinstance(row, StoryThread):
            collection = "story_threads"
        elif isinstance(row, Project):
            collection = "project"
        if not collection:
            return record
        override = (branch.state_overrides or {}).get(collection, {}).get(row.id)
        return {**record, **copy.deepcopy(override or {})}

    def effective_object(self, db: Session, row: Any) -> Any:
        if row is None:
            return None
        branch = self.active(db)
        values = _record(row)
        collection = None
        if isinstance(row, Character):
            collection = "characters"
        elif isinstance(row, WorldEntity):
            collection = "world_entities"
        elif isinstance(row, StoryThread):
            collection = "story_threads"
        elif isinstance(row, Project):
            collection = "project"
        override = (branch.state_overrides or {}).get(collection, {}).get(row.id) if branch and collection else None
        return SimpleNamespace(**{**values, **copy.deepcopy(override or {})})

    def read_path(self, db: Session, target_type: StateDeltaTargetType, target_id: str, path: str) -> tuple[Any, bool]:
        model = self.model_by_collection[self.collection_by_type[target_type]]
        row = db.get(model, target_id)
        if not row:
            raise ValueError("STATE_DELTA_TARGET_NOT_FOUND")
        branch = self.active(db)
        collection = self.collection_by_type[target_type]
        document = self.effective_record(db, row)
        current: Any = document
        try:
            for part in _pointer(path):
                if isinstance(current, dict) and part in current:
                    current = current[part]
                elif isinstance(current, list) and part.isdigit() and 0 <= int(part) < len(current):
                    current = current[int(part)]
                else:
                    return None, False
        except ValueError as exc:
            raise ValueError("STATE_DELTA_PATH_UNRESOLVED") from exc
        return copy.deepcopy(current), True

    def apply_items(self, db: Session, branch: ChapterWorldBranch, items: list[StateDeltaItem]) -> None:
        overrides = copy.deepcopy(branch.state_overrides or {})
        for item in items:
            collection = self.collection_by_type[item.target_type]
            rows = overrides.setdefault(collection, {})
            if item.target_id not in rows:
                model = self.model_by_collection[collection]
                target = db.get(model, item.target_id)
                if not target or (target.id if collection == "project" else target.project_id) != branch.project_id:
                    raise ValueError("CHAPTER_WORLD_BRANCH_TARGET_NOT_LOADED")
                rows[item.target_id] = _record(target)
            parts = _pointer(item.path)
            if not parts:
                raise ValueError("CHAPTER_WORLD_BRANCH_PATH_INVALID")
            document = rows[item.target_id]
            current: Any = document
            for part in parts[:-1]:
                if not isinstance(current, dict):
                    raise ValueError("CHAPTER_WORLD_BRANCH_PATH_INVALID")
                if part not in current:
                    current[part] = {}
                current = current[part]
            if not isinstance(current, dict):
                raise ValueError("CHAPTER_WORLD_BRANCH_PATH_INVALID")
            current[parts[-1]] = copy.deepcopy(item.after_value)
        branch.state_overrides = overrides
        changes = list(branch.state_changes or [])
        changes.extend({
            "id": item.id,
            "batch_id": item.batch_id,
            "ordinal": item.ordinal,
            "target_type": getattr(item.target_type, "value", item.target_type),
            "target_id": item.target_id,
            "path": item.path,
            "before_value": item.before_value,
            "after_value": item.after_value,
            "event_fingerprint": item.semantic_fingerprint,
        } for item in items)
        branch.state_changes = changes
        branch.current_fingerprint = self.fingerprint(branch)
        self.invalidate_writer_source(branch)

    @staticmethod
    def stage_cognition(branch: ChapterWorldBranch, scene_id: str, knowledge: list[Any], memories: list[Any]) -> None:
        staged = copy.deepcopy(branch.staged_cognition or {})
        scenes = staged.setdefault("scenes", {})
        scenes[scene_id] = {
            "knowledge": [dict(item) for item in knowledge],
            "memories": [dict(item) for item in memories],
        }
        branch.staged_cognition = staged

    def cognition_rows(
        self,
        db: Session,
        character_id: str,
        resource_type: str,
        *,
        branch: ChapterWorldBranch | None = None,
        before_scene_id: str | None = None,
    ) -> list[Any]:
        branch = branch or self.active(db)
        if not branch:
            return []
        key = "knowledge" if resource_type == "KNOWLEDGE" else "memories"
        rows = []
        scene_ids = list(branch.scene_ids or [])
        if before_scene_id is not None and before_scene_id not in scene_ids:
            return []
        for scene_id in scene_ids:
            if scene_id == before_scene_id:
                break
            staged = (branch.staged_cognition or {}).get("scenes", {}).get(scene_id, {})
            for values in staged.get(key, []):
                if values.get("character_id") == character_id:
                    row = copy.deepcopy(values)
                    if key == "knowledge":
                        row["status"] = KnowledgeStatus(row["status"])
                    rows.append(SimpleNamespace(**row))
        return rows

    def scene_ids(self, db: Session, branch: ChapterWorldBranch | None = None) -> list[str]:
        branch = branch or self.active(db)
        return list(branch.scene_ids or []) if branch else []

    def branch_scene_rows(self, db: Session, branch: ChapterWorldBranch | None = None) -> list[Scene]:
        branch = branch or self.active(db)
        if not branch:
            return []
        return self.staged_scenes(db, branch)

    def add_scene(self, db: Session, branch: ChapterWorldBranch, scene: Scene, performance_id: str, items: list[StateDeltaItem]) -> None:
        scenes = list(branch.scene_ids or [])
        performances = list(branch.performance_ids or [])
        if scene.id not in scenes:
            scenes.append(scene.id)
        if performance_id not in performances:
            performances.append(performance_id)
        changes = list(branch.state_changes or [])
        item_ids = {item.id for item in items}
        for change in changes:
            if change.get("id") in item_ids:
                change["scene_id"] = scene.id
                change["sequence"] = scene.sequence
        branch.state_changes = changes
        branch.scene_ids = scenes
        branch.performance_ids = performances
        branch.current_fingerprint = self.fingerprint(branch)
        self.invalidate_writer_source(branch)
        db.flush()

    def scene_context(self, db: Session, branch: ChapterWorldBranch | None = None) -> list[dict[str, Any]]:
        rows = self.branch_scene_rows(db, branch)
        return [{
            "id": row.id,
            "sequence": row.sequence,
            "location": row.location,
            "participants": list(row.participants or []),
            "intent": row.intent,
            "story_threads": list(row.story_threads or []),
            "facts": list(row.facts or []),
            "result": dict(row.result or {}),
        } for row in rows]

    def staged_scenes(self, db: Session, branch: ChapterWorldBranch) -> list[Scene]:
        if not branch.scene_ids:
            return []
        rows = {row.id: row for row in db.scalars(select(Scene).where(
            Scene.project_id == branch.project_id,
            Scene.id.in_(branch.scene_ids),
            or_(Scene.world_branch_id == branch.id, Scene.history_status == "ACTIVE"),
        )).all()}
        return [rows[scene_id] for scene_id in branch.scene_ids if scene_id in rows]

    def record_history_change(self, branch: ChapterWorldBranch) -> None:
        branch.current_fingerprint = self.fingerprint(branch)
        branch.updated_at = datetime.utcnow()

    def publish(self, db: Session, branch: ChapterWorldBranch) -> list[Scene]:
        from .director import DirectorContextBuilder
        from .scene_commit import SceneCommitService

        branch = db.scalar(select(ChapterWorldBranch).where(
            ChapterWorldBranch.id == branch.id,
        ).with_for_update())
        if not branch or branch.status != ChapterWorldBranchStatus.READY:
            raise ValueError("CHAPTER_WORLD_BRANCH_NOT_READY")
        if (
            not branch.writer_source_manifest
            or branch.writer_source_manifest.get("world_branch_fingerprint") != branch.current_fingerprint
            or branch.writer_source_manifest.get("source_fingerprint") != branch.source_fingerprint
        ):
            raise ValueError("CHAPTER_WORLD_BRANCH_SOURCE_STALE")
        if not db.scalar(select(Project).where(Project.id == branch.project_id).with_for_update()):
            raise ValueError("CHAPTER_WORLD_BRANCH_PROJECT_NOT_FOUND")

        self.clear(db)
        current_world, _ = FormalStateIdentityService().current(db, branch.project_id)
        current_history = DirectorContextBuilder().build(db, branch.project_id)["current_history_fingerprint"]
        if current_world != branch.base_world_fingerprint or current_history != branch.base_history_fingerprint:
            raise ValueError("CHAPTER_WORLD_BRANCH_BASELINE_CHANGED")

        db.info["publishing_chapter_world_branch"] = branch
        published: list[Scene] = []
        try:
            commit_service = SceneCommitService()
            for performance_id in branch.performance_ids or []:
                result = commit_service.commit(db, branch.project_id, performance_id)
                published.append(result.scene)
        finally:
            db.info.pop("publishing_chapter_world_branch", None)
        if branch.chapter_id:
            chapter = db.get(Chapter, branch.chapter_id)
            if chapter:
                expected_scene_ids = [item.get("scene_id") for item in (branch.writer_source_manifest or {}).get("scenes", [])]
                published_scene_ids = [item.id for item in published]
                if expected_scene_ids != list(branch.scene_ids or []) or expected_scene_ids != published_scene_ids:
                    raise ValueError("CHAPTER_WORLD_BRANCH_STRUCTURE_CHANGED")
                bindings = db.scalars(select(ChapterSceneBinding).where(
                    ChapterSceneBinding.chapter_id == chapter.id,
                ).order_by(ChapterSceneBinding.ordinal)).all()
                actual_scene_ids = [item.scene_id for item in bindings]
                if actual_scene_ids and actual_scene_ids != expected_scene_ids:
                    raise ValueError("CHAPTER_WORLD_BRANCH_STRUCTURE_CHANGED")
                if not actual_scene_ids:
                    for ordinal, scene in enumerate(published, start=1):
                        db.add(ChapterSceneBinding(
                            chapter_id=chapter.id,
                            scene_id=scene.id,
                            ordinal=ordinal,
                            scene_sequence=scene.sequence,
                        ))
                sequences = [item.sequence for item in published]
                if not sequences or sequences != list(range(sequences[0], sequences[-1] + 1)):
                    raise ValueError("CHAPTER_WORLD_BRANCH_SEQUENCE_CHANGED")
                chapter.source_scene_ids = expected_scene_ids
                chapter.start_sequence = sequences[0]
                chapter.end_sequence = sequences[-1]
                # A branch-derived chapter has no NarrativeStructureRevision,
                # so it must remain provisional instead of claiming a sealed
                # narrative-structure contract.
                chapter.structure_status = ChapterStructureStatus.PROVISIONAL
                chapter.structure_fingerprint = branch.chapter_structure_fingerprint
                chapter.source_world_branch_id = branch.id
                chapter.pending_world_branch_id = None
                db.flush()
        self.activate(db, branch)
        return published
