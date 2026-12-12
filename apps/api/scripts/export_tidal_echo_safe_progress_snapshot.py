"""Export Phase 07 progress using explicit, non-content SQL projections."""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, text


CHAPTERS_SQL = text("""
    SELECT
        c.number AS chapter_number,
        c.active AS chapter_active,
        c.status AS chapter_status,
        CASE WHEN d.id IS NULL THEN 0 ELSE 1 END AS current_draft_present,
        d.version AS current_draft_version,
        d.word_count AS current_draft_word_count,
        c.quality_status AS stored_quality_status,
        q.status AS current_assessment_status,
        CASE
            WHEN q.id = c.current_quality_assessment_id
             AND q.writer_draft_id = c.current_writer_draft_id
             AND q.chapter_id = c.id
             AND q.project_id = c.project_id
             AND q.active = 1
            THEN 1 ELSE 0
        END AS assessment_matches_current_draft
    FROM chapters AS c
    LEFT JOIN chapter_writer_drafts AS d
      ON d.id = c.current_writer_draft_id
     AND d.project_id = c.project_id
     AND d.chapter_id = c.id
    LEFT JOIN chapter_quality_assessments AS q
      ON q.id = c.current_quality_assessment_id
     AND q.project_id = c.project_id
     AND q.chapter_id = c.id
    WHERE c.project_id = :project_id AND c.active = 1
    ORDER BY c.number, c.id
""")

APPROVED_PLAN_SQL = text("""
    SELECT
        p.version,
        p.status,
        (SELECT COUNT(*) FROM story_plan_chapters AS pc
         WHERE pc.plan_id = p.id AND pc.project_id = p.project_id) AS chapter_task_count
    FROM story_plans AS p
    WHERE p.project_id = :project_id AND p.status = 'APPROVED'
    ORDER BY p.version DESC, p.id DESC
    LIMIT 1
""")

LATEST_RUN_SQL = text("""
    SELECT
        r.status,
        r.current_stage AS stage,
        COALESCE(
            c.number,
            CASE WHEN json_valid(r.context)
                 THEN CASE
                     WHEN json_type(r.context, '$.current_chapter_number') = 'integer'
                      AND typeof(json_extract(r.context, '$.current_chapter_number')) = 'integer'
                      AND json_extract(r.context, '$.current_chapter_number') > 0
                     THEN json_extract(r.context, '$.current_chapter_number')
                 END
            END
        ) AS current_chapter_number,
        r.total_calls,
        r.total_tokens
    FROM auto_director_runs AS r
    LEFT JOIN chapters AS c
      ON c.id = r.current_chapter_id AND c.project_id = r.project_id
    WHERE r.project_id = :project_id
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT 1
""")

SCENE_TIME_COUNTS_SQL = text("""
    SELECT
        COUNT(*) AS active_scene_count,
        COUNT(*) - COUNT(CASE
            WHEN trim(world_time) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
             AND julianday(trim(world_time)) IS NOT NULL
             AND date(substr(trim(world_time), 1, 10), '+0 days') = substr(trim(world_time), 1, 10)
            THEN 1
        END)
            AS active_scenes_without_world_time
    FROM scenes
    WHERE project_id = :project_id
      AND history_status = 'ACTIVE'
      AND status = 'OCCURRED'
""")


def build_safe_progress_snapshot(workspace: Path) -> dict[str, Any]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    summary_path = workspace / "workspace-summary.json"
    if not database_path.is_file() or not summary_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_SAFE_SNAPSHOT_INPUT_MISSING")

    project_id = json.loads(summary_path.read_text(encoding="utf-8")).get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")

    engine = _read_only_engine(database_path)

    try:
        with engine.connect() as connection:
            if connection.execute(text("PRAGMA query_only")).scalar_one() != 1:
                raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")
            parameters = {"project_id": project_id}
            chapters = [dict(row) for row in connection.execute(CHAPTERS_SQL, parameters).mappings()]
            plan_row = connection.execute(APPROVED_PLAN_SQL, parameters).mappings().first()
            run_row = connection.execute(LATEST_RUN_SQL, parameters).mappings().first()
            scene_counts = connection.execute(SCENE_TIME_COUNTS_SQL, parameters).mappings().one()
    finally:
        engine.dispose()

    chapters = [
        {
            "chapter_number": row["chapter_number"],
            "active": bool(row["chapter_active"]),
            "chapter_status": row["chapter_status"],
            "current_draft_present": bool(row["current_draft_present"]),
            "current_draft_version": row["current_draft_version"],
            "current_draft_word_count": row["current_draft_word_count"],
            "stored_quality_status": row["stored_quality_status"],
            "current_assessment_status": row["current_assessment_status"],
            "assessment_matches_current_draft": bool(row["assessment_matches_current_draft"]),
        }
        for row in chapters
    ]
    draft_count = sum(item["current_draft_present"] for item in chapters)
    planned_chapter_count = 12
    active_chapter_numbers = {
        item["chapter_number"]
        for item in chapters
        if type(item["chapter_number"]) is int and 1 <= item["chapter_number"] <= planned_chapter_count
    }
    return {
        "artifact": "tidal-echo-safe-progress-snapshot",
        "snapshot_at": datetime.now(timezone.utc).isoformat(),
        "approved_plan": dict(plan_row) if plan_row else None,
        "chapters": chapters,
        "chapter_count": len(chapters),
        "planned_chapter_count": planned_chapter_count,
        "missing_active_chapter_numbers": [
            number for number in range(1, planned_chapter_count + 1)
            if number not in active_chapter_numbers
        ],
        "current_draft_count": draft_count,
        "continuity_metadata": {
            "active_scene_count": scene_counts["active_scene_count"],
            "active_scenes_without_world_time": scene_counts["active_scenes_without_world_time"],
        },
        "cost_gate": {
            "status": "UNKNOWN_NOT_READ",
            "ledger_access": "NOT_READ",
        },
        "latest_auto_director_run": dict(run_row) if run_row else None,
        "content_included": False,
    }


def _read_only_engine(database_path: Path):
    url = f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true"
    engine = create_engine(url, connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    return engine


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    output_path = workspace / "output" / "safe-progress-snapshot.json"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot = build_safe_progress_snapshot(workspace)
    temporary_path = output_path.with_suffix(".json.tmp")
    temporary_path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary_path.replace(output_path)
    print(json.dumps({
        "artifact": "safe-progress-snapshot.json",
        "chapter_count": snapshot["chapter_count"],
        "current_draft_count": snapshot["current_draft_count"],
        "cost_gate": snapshot["cost_gate"]["status"],
        "content_included": snapshot["content_included"],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
