"""Export read-only, structured reference materials for the Tidal Echo experiment."""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import (
    CanonFact,
    Character,
    CharacterKnowledge,
    Chapter,
    ChapterSceneBinding,
    ForeshadowingLedger,
    Project,
    Scene,
    StoryPlan,
    StoryPlanChapter,
    StoryPlanStatus,
    StoryThread,
    TimelineEvent,
    WorldEntity,
)


def _value(value: Any) -> Any:
    if hasattr(value, "value"):
        return value.value
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


def _require_project(workspace: Path) -> str:
    summary_path = workspace / "workspace-summary.json"
    if not summary_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_WORKSPACE_SUMMARY_MISSING")
    project_id = json.loads(summary_path.read_text(encoding="utf-8")).get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")
    return project_id


def export_structured_reference_materials(workspace: Path) -> dict[str, Any]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    if not database_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_DATABASE_MISSING")
    project_id = _require_project(workspace)
    output_directory = workspace / "output"
    output_directory.mkdir(parents=True, exist_ok=True)

    filenames = {
        "world_archive": "world_archive-from-database.json",
        "character_dossiers": "character-dossiers-from-database.json",
        "timeline": "structured-timeline-from-database.json",
        "foreshadowing": "foreshadowing-status-from-database.json",
    }
    existing = [name for name in filenames.values() if (output_directory / name).exists()]
    if existing:
        raise FileExistsError("TIDAL_ECHO_STRUCTURED_EXPORT_EXISTS")

    engine = create_engine(
        f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true",
        connect_args={"check_same_thread": False},
    )

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    exported_at = datetime.now(timezone.utc).isoformat()
    with Session(engine) as session:
        session.execute(text("PRAGMA query_only=ON"))
        if session.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")

        project = session.execute(
            select(
                Project.id,
                Project.name,
                Project.status,
                Project.creation_mode,
                Project.current_world_time,
            ).where(Project.id == project_id)
        ).one_or_none()
        if project is None:
            raise ValueError("TIDAL_ECHO_PROJECT_NOT_FOUND")

        plan = session.execute(
            select(StoryPlan.id, StoryPlan.version, StoryPlan.status, StoryPlan.source_fingerprint)
            .where(
                StoryPlan.project_id == project_id,
                StoryPlan.version == 8,
                StoryPlan.status == StoryPlanStatus.APPROVED,
            )
        ).one_or_none()
        if plan is None:
            raise ValueError("APPROVED_PLAN_V8_NOT_FOUND")
        plan_id = plan.id

        facts = session.execute(
            select(CanonFact.id, CanonFact.fact_type, CanonFact.proposition, CanonFact.data, CanonFact.locked)
            .where(CanonFact.project_id == project_id)
            .order_by(CanonFact.id)
        ).all()
        entities = session.execute(
            select(WorldEntity.id, WorldEntity.entity_type, WorldEntity.name, WorldEntity.profile, WorldEntity.active)
            .where(WorldEntity.project_id == project_id)
            .order_by(WorldEntity.entity_type, WorldEntity.name, WorldEntity.id)
        ).all()
        threads = session.execute(
            select(
                StoryThread.id,
                StoryThread.title,
                StoryThread.type,
                StoryThread.status,
                StoryThread.weight,
                StoryThread.goal,
                StoryThread.progress,
                StoryThread.state,
            )
            .where(StoryThread.project_id == project_id)
            .order_by(StoryThread.id)
        ).all()
        knowledge_count = session.scalar(
            select(func.count()).select_from(CharacterKnowledge).join(
                Character, Character.id == CharacterKnowledge.character_id,
            ).where(Character.project_id == project_id)
        ) or 0

        characters = session.execute(
            select(
                Character.id,
                Character.name,
                Character.profile,
                Character.personality,
                Character.core_values,
                Character.boundaries,
                Character.goals,
                Character.current_state,
                Character.physical_state,
                Character.emotional_state,
                Character.abilities,
                Character.voice_profile,
                Character.relationships,
                Character.secrets,
                Character.narrative_relevance,
                Character.active,
            )
            .where(Character.project_id == project_id)
            .order_by(Character.name, Character.id)
        ).all()

        chapters = session.execute(
            select(Chapter.id, Chapter.number, Chapter.active)
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.number, Chapter.id)
        ).all()
        chapter_by_id = {row.id: row.number for row in chapters}
        active_scene_bindings = session.execute(
            select(ChapterSceneBinding.scene_id, Chapter.number, ChapterSceneBinding.ordinal)
            .join(Chapter, Chapter.id == ChapterSceneBinding.chapter_id)
            .where(Chapter.project_id == project_id, Chapter.active.is_(True))
            .order_by(Chapter.number, ChapterSceneBinding.ordinal)
        ).all()
        binding_by_scene: dict[str, list[dict[str, int]]] = {}
        for binding in active_scene_bindings:
            binding_by_scene.setdefault(binding.scene_id, []).append(
                {"chapter_number": binding.number, "ordinal": binding.ordinal}
            )

        scenes = session.execute(
            select(
                Scene.id,
                Scene.sequence,
                Scene.world_time,
                Scene.location,
                Scene.participants,
                Scene.story_threads,
                Scene.status,
                Scene.history_status,
            )
            .where(Scene.project_id == project_id, Scene.history_status == "ACTIVE")
            .order_by(Scene.sequence, Scene.id)
        ).all()

        timeline_events = session.execute(
            select(
                TimelineEvent.id,
                TimelineEvent.event_type,
                TimelineEvent.source_type,
                TimelineEvent.source_id,
                TimelineEvent.scene_id,
                TimelineEvent.sequence,
                TimelineEvent.ordinal,
                TimelineEvent.world_time,
                TimelineEvent.origin,
                TimelineEvent.active,
                TimelineEvent.target_type,
                TimelineEvent.target_id,
                TimelineEvent.path,
            )
            .where(TimelineEvent.project_id == project_id, TimelineEvent.active.is_(True))
            .order_by(TimelineEvent.sequence, TimelineEvent.ordinal, TimelineEvent.id)
        ).all()

        foreshadow_ledger = session.execute(
            select(
                ForeshadowingLedger.foreshadow_ref,
                ForeshadowingLedger.title,
                ForeshadowingLedger.source_chapter_id,
                ForeshadowingLedger.status,
                ForeshadowingLedger.earliest_payoff_volume,
                ForeshadowingLedger.target_payoff_volume,
                ForeshadowingLedger.allowed_reveal_level,
            )
            .where(ForeshadowingLedger.project_id == project_id)
            .order_by(ForeshadowingLedger.foreshadow_ref)
        ).all()
        plan_tasks = session.execute(
            select(
                StoryPlanChapter.number,
                StoryPlanChapter.foreshadow_create,
                StoryPlanChapter.foreshadow_payoff,
            )
            .where(StoryPlanChapter.plan_id == plan_id)
            .order_by(StoryPlanChapter.number)
        ).all()

        missing_scene_times = sum(row.world_time is None for row in scenes)
        missing_event_times = sum(row.world_time is None for row in timeline_events)
        if session.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")

    engine.dispose()

    world_archive = {
        "artifact": "tidal-echo-structured-world-archive",
        "exported_at": exported_at,
        "project": {
            "id": project.id,
            "name": project.name,
            "status": _value(project.status),
            "creation_mode": _value(project.creation_mode),
            "current_world_time": _value(project.current_world_time),
        },
        "approved_plan": {
            "version": plan.version,
            "status": _value(plan.status),
            "fingerprint": plan.source_fingerprint,
        },
        "world_entities": [
            {
                "id": row.id,
                "entity_type": _value(row.entity_type),
                "name": row.name,
                "profile": row.profile or {},
                "active": row.active,
            }
            for row in entities
        ],
        "canon_facts": [
            {
                "id": row.id,
                "fact_type": _value(row.fact_type),
                "proposition": row.proposition,
                "data": row.data or {},
                "locked": row.locked,
            }
            for row in facts
        ],
        "story_threads": [
            {
                "id": row.id,
                "title": row.title,
                "type": row.type,
                "status": _value(row.status),
                "weight": row.weight,
                "goal": row.goal,
                "progress": row.progress,
                "state": row.state or {},
            }
            for row in threads
        ],
        "data_scope": "structured database records; this export does not validate prose-level truth or reveal consistency",
        "chapter_prose_included": False,
        "prompt_or_response_included": False,
        "structured_setting_records_included": True,
    }

    character_dossiers = {
        "artifact": "tidal-echo-character-dossiers",
        "exported_at": exported_at,
        "approved_plan_version": plan.version,
        "character_knowledge_record_count": knowledge_count,
        "knowledge_warning": "No character-knowledge records exist. Profiles and memories are not automatically treated as character knowledge.",
        "characters": [
            {
                "id": row.id,
                "name": row.name,
                "profile": row.profile or {},
                "personality": row.personality or {},
                "core_values": row.core_values or [],
                "boundaries": row.boundaries or [],
                "goals": row.goals or {},
                "current_state": row.current_state or {},
                "physical_state": row.physical_state or {},
                "emotional_state": row.emotional_state or {},
                "abilities": row.abilities or [],
                "voice_profile": row.voice_profile or {},
                "relationships": row.relationships or {},
                "secrets": row.secrets or [],
                "narrative_relevance": row.narrative_relevance or {},
                "active": row.active,
            }
            for row in characters
        ],
        "chapter_prose_included": False,
        "prompt_or_response_included": False,
        "structured_setting_records_included": True,
    }

    timeline = {
        "artifact": "tidal-echo-structured-timeline",
        "exported_at": exported_at,
        "approved_plan_version": plan.version,
        "project_current_world_time": _value(project.current_world_time),
        "active_scene_count": len(scenes),
        "active_scenes_missing_world_time": missing_scene_times,
        "active_timeline_event_count": len(timeline_events),
        "active_timeline_events_missing_world_time": missing_event_times,
        "scenes": [
            {
                "sequence": row.sequence,
                "scene_id": row.id,
                "chapter_bindings": binding_by_scene.get(row.id, []),
                "world_time": _value(row.world_time),
                "location": row.location,
                "participants": row.participants or [],
                "story_thread_ids": row.story_threads or [],
                "status": _value(row.status),
            }
            for row in scenes
        ],
        "events": [
            {
                "sequence": row.sequence,
                "ordinal": row.ordinal,
                "event_id": row.id,
                "event_type": _value(row.event_type),
                "source_type": row.source_type,
                "source_id": row.source_id,
                "scene_id": row.scene_id,
                "world_time": _value(row.world_time),
                "origin": _value(row.origin),
                "target_type": row.target_type,
                "target_id": row.target_id,
                "path": row.path,
            }
            for row in timeline_events
        ],
        "event_state_values_included": False,
        "chapter_prose_included": False,
        "prompt_or_response_included": False,
    }

    planned_creations = [
        {"chapter_number": row.number, "declaration": item}
        for row in plan_tasks
        for item in (row.foreshadow_create or [])
    ]
    planned_payoffs = [
        {"chapter_number": row.number, "declaration": item}
        for row in plan_tasks
        for item in (row.foreshadow_payoff or [])
    ]
    foreshadowing = {
        "artifact": "tidal-echo-foreshadowing-status",
        "exported_at": exported_at,
        "approved_plan_version": plan.version,
        "ledger_entry_count": len(foreshadow_ledger),
        "plan_creation_declaration_count": len(planned_creations),
        "plan_payoff_declaration_count": len(planned_payoffs),
        "ledger_entries": [
            {
                "reference": row.foreshadow_ref,
                "title": row.title,
                "source_chapter_id": row.source_chapter_id,
                "status": _value(row.status),
                "earliest_payoff_volume": row.earliest_payoff_volume,
                "target_payoff_volume": row.target_payoff_volume,
                "allowed_reveal_level": row.allowed_reveal_level,
            }
            for row in foreshadow_ledger
        ],
        "planned_creation_declarations": planned_creations,
        "planned_payoff_declarations": planned_payoffs,
        "evidence_warning": "Planned declarations are not proof that a cue appears in prose or that a payoff has occurred. The formal foreshadowing ledger is empty.",
        "chapter_prose_included": False,
        "prompt_or_response_included": False,
        "structured_setting_records_included": True,
    }

    exports = {
        "world_archive-from-database.json": world_archive,
        "character-dossiers-from-database.json": character_dossiers,
        "structured-timeline-from-database.json": timeline,
        "foreshadowing-status-from-database.json": foreshadowing,
    }
    output_directory = workspace / "output"
    paths = {name: output_directory / name for name in exports}
    existing = [str(path) for path in paths.values() if path.exists()]
    if existing:
        raise FileExistsError("TIDAL_ECHO_STRUCTURED_EXPORT_EXISTS")
    for name, payload in exports.items():
        paths[name].write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return {
        "world_entity_count": len(entities),
        "canon_fact_count": len(facts),
        "story_thread_count": len(threads),
        "character_count": len(characters),
        "scene_count": len(scenes),
        "scene_times_missing": missing_scene_times,
        "timeline_event_count": len(timeline_events),
        "event_times_missing": missing_event_times,
        "foreshadow_ledger_count": len(foreshadow_ledger),
        "plan_creation_declaration_count": len(planned_creations),
        "plan_payoff_declaration_count": len(planned_payoffs),
        "files": [str(path) for path in paths.values()],
    }


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    print(json.dumps(export_structured_reference_materials(workspace), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
