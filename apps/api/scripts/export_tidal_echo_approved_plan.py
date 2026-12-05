"""Export the current approved Tidal Echo plan from the isolated database."""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import StoryPlan, StoryPlanArc, StoryPlanChapter, StoryPlanStatus, StoryPlanVolume


def _json_value(value: Any) -> Any:
    if hasattr(value, "value"):
        return value.value
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


def _record(instance: Any, excluded: set[str] | None = None) -> dict[str, Any]:
    excluded = excluded or set()
    return {
        column.name: _json_value(getattr(instance, column.name))
        for column in instance.__table__.columns
        if column.name not in excluded
    }


def export_approved_plan(workspace: Path) -> tuple[Path, dict[str, Any]]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    summary_path = workspace / "workspace-summary.json"
    if not database_path.is_file() or not summary_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_WORKSPACE_INCOMPLETE")

    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    project_id = summary.get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")

    output_directory = workspace / "output"
    output_directory.mkdir(parents=True, exist_ok=True)
    output_path = output_directory / "chapter-plan-v8-approved.json"
    if output_path.exists():
        raise FileExistsError("TIDAL_ECHO_APPROVED_PLAN_EXPORT_EXISTS")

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
            select(StoryPlan)
            .where(
                StoryPlan.project_id == project_id,
                StoryPlan.version == 8,
                StoryPlan.status == StoryPlanStatus.APPROVED,
            )
        )
        if not plan:
            raise ValueError("APPROVED_PLAN_V8_NOT_FOUND")

        chapters = session.scalars(
            select(StoryPlanChapter)
            .where(StoryPlanChapter.plan_id == plan.id)
            .order_by(StoryPlanChapter.number, StoryPlanChapter.id)
        ).all()
        volumes = session.scalars(
            select(StoryPlanVolume)
            .where(StoryPlanVolume.plan_id == plan.id)
            .order_by(StoryPlanVolume.number, StoryPlanVolume.id)
        ).all()
        arcs = session.scalars(
            select(StoryPlanArc)
            .where(StoryPlanArc.plan_id == plan.id)
            .order_by(StoryPlanArc.volume_number, StoryPlanArc.number, StoryPlanArc.id)
        ).all()

        exported = {
            "artifact": "tidal-echo-approved-chapter-plan",
            "exported_at": datetime.now(timezone.utc).isoformat(),
            "project_id": project_id,
            "plan_version": plan.version,
            "plan_status": _json_value(plan.status),
            "plan_fingerprint": plan.source_fingerprint,
            "framing": plan.framing or {},
            "premise": plan.premise,
            "macro_plan": plan.macro_plan or {},
            "style_guide": plan.style_guide or {},
            "anti_ai_rules": plan.anti_ai_rules or {},
            "volumes": [_record(item, {"id", "plan_id"}) for item in volumes],
            "arcs": [_record(item, {"id", "plan_id"}) for item in arcs],
            "chapters": [_record(item, {"id", "project_id", "plan_id", "created_at", "updated_at"}) for item in chapters],
            "counts": {"volumes": len(volumes), "arcs": len(arcs), "chapters": len(chapters)},
        }
        output_path.write_text(json.dumps(exported, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        result = {"path": str(output_path), "version": plan.version, "status": _json_value(plan.status), "counts": exported["counts"]}

    engine.dispose()
    return output_path, result


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    _, result = export_approved_plan(workspace)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
