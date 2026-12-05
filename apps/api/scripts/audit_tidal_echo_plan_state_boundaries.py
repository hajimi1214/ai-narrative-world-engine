"""Audit approved Tidal Echo plan state handoffs without exporting state values."""
from __future__ import annotations

import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import StoryPlan, StoryPlanChapter, StoryPlanStatus


def audit_state_boundaries(workspace: Path) -> tuple[Path, dict[str, Any]]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    summary_path = workspace / "workspace-summary.json"
    if not database_path.is_file() or not summary_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_WORKSPACE_INCOMPLETE")

    project_id = json.loads(summary_path.read_text(encoding="utf-8")).get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")

    output_directory = workspace / "output"
    output_directory.mkdir(parents=True, exist_ok=True)
    report_path = output_directory / "approved-v8-state-boundary-audit.json"
    if report_path.exists():
        raise FileExistsError("TIDAL_ECHO_STATE_BOUNDARY_REPORT_EXISTS")

    url = f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true"
    engine = create_engine(url, connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    with Session(engine) as session:
        session.execute(text("PRAGMA query_only=ON"))
        if session.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")

        plan = session.scalar(
            select(StoryPlan).where(
                StoryPlan.project_id == project_id,
                StoryPlan.version == 8,
                StoryPlan.status == StoryPlanStatus.APPROVED,
            )
        )
        if not plan:
            raise ValueError("APPROVED_PLAN_V8_NOT_FOUND")

        tasks = session.execute(
            select(
                StoryPlanChapter.number,
                StoryPlanChapter.start_state,
                StoryPlanChapter.end_state,
            )
            .where(StoryPlanChapter.plan_id == plan.id)
            .order_by(StoryPlanChapter.number, StoryPlanChapter.id)
        ).all()

        boundaries: list[dict[str, Any]] = []
        end_key_counts: Counter[str] = Counter()
        start_key_counts: Counter[str] = Counter()
        for task in tasks:
            end_keys = task.end_state.keys() if isinstance(task.end_state, dict) else ()
            start_keys = task.start_state.keys() if isinstance(task.start_state, dict) else ()
            end_key_counts.update(str(key) for key in end_keys)
            start_key_counts.update(str(key) for key in start_keys)

        for current, following in zip(tasks, tasks[1:]):
            current_end = current.end_state if isinstance(current.end_state, dict) else {}
            following_start = following.start_state if isinstance(following.start_state, dict) else {}
            end_keys = set(current_end)
            start_keys = set(following_start)
            shared = sorted(end_keys & start_keys)
            boundaries.append(
                {
                    "from_chapter": current.number,
                    "to_chapter": following.number,
                    "shared_key_names": shared,
                    "end_only_key_names": sorted(end_keys - start_keys),
                    "start_only_key_names": sorted(start_keys - end_keys),
                    "mismatched_shared_key_names": sorted(
                        key for key in shared if current_end[key] != following_start[key]
                    ),
                }
            )

        chapter_numbers = [row.number for row in tasks]
        report = {
            "artifact": "tidal-echo-approved-plan-state-boundary-audit",
            "exported_at": datetime.now(timezone.utc).isoformat(),
            "project_id": project_id,
            "plan_version": plan.version,
            "plan_status": getattr(plan.status, "value", plan.status),
            "task_count": len(tasks),
            "chapter_numbers": chapter_numbers,
            "boundaries": boundaries,
            "aggregate": {
                "boundary_count": len(boundaries),
                "boundaries_with_shared_keys": sum(bool(item["shared_key_names"]) for item in boundaries),
                "boundaries_with_mismatches": sum(bool(item["mismatched_shared_key_names"]) for item in boundaries),
                "mismatched_chapters": [
                    item["to_chapter"] for item in boundaries if item["mismatched_shared_key_names"]
                ],
                "end_only_key_total": sum(len(item["end_only_key_names"]) for item in boundaries),
                "start_only_key_total": sum(len(item["start_only_key_names"]) for item in boundaries),
                "end_key_frequency": dict(sorted(end_key_counts.items())),
                "start_key_frequency": dict(sorted(start_key_counts.items())),
            },
            "state_values_included": False,
        }

        if session.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")

    engine.dispose()
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return report_path, report


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    report_path, report = audit_state_boundaries(workspace)
    summary = {
        "path": str(report_path),
        "plan_version": report["plan_version"],
        "task_count": report["task_count"],
        "aggregate": report["aggregate"],
        "state_values_included": report["state_values_included"],
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
