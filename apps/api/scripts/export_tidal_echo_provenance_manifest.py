"""Write a redacted provenance and integrity manifest for Tidal Echo exports."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import Project, StoryPlan, StoryPlanStatus


MANIFEST_NAME = "tidal-echo-export-provenance-manifest-2026-12-04.json"
SOURCE_FILES = (
    "README-structured-reference-exports.md",
    "approved-v8-state-boundary-audit.json",
    "chapter-plan-v8-approved.json",
    "character-dossiers-from-database.json",
    "foreshadowing-status-from-database.json",
    "phase07-progress-snapshot.json",
    "planned-chapter-summaries-v8.json",
    "structured-timeline-from-database.json",
    "tidal-echo-version-metadata.csv",
    "tidal-echo-version-metadata.json",
    "world_archive-from-database.json",
)


def _read_json(data: bytes) -> dict[str, Any]:
    value = json.loads(data.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("TIDAL_ECHO_EXPORT_METADATA_INVALID")
    return value


def _approved_plan_metadata(workspace: Path, project_id: str) -> dict[str, Any]:
    database_path = workspace / "tidal-echo.sqlite"
    if not database_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_DATABASE_MISSING")
    url = f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true"
    engine = create_engine(url, connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    try:
        with Session(engine) as db:
            db.execute(text("PRAGMA query_only=ON"))
            if db.execute(text("PRAGMA query_only")).scalar_one() != 1:
                raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")
            project = db.get(Project, project_id)
            if not project:
                raise ValueError("TIDAL_ECHO_PROJECT_NOT_FOUND")
            plan = db.scalar(
                select(StoryPlan).where(
                    StoryPlan.project_id == project_id,
                    StoryPlan.status == StoryPlanStatus.APPROVED,
                ).order_by(StoryPlan.version.desc(), StoryPlan.id.desc())
            )
            if not plan:
                raise ValueError("APPROVED_STORY_PLAN_NOT_FOUND")
            return {
                "project_id": project_id,
                "plan_id": plan.id,
                "plan_version": plan.version,
                "plan_status": getattr(plan.status, "value", plan.status),
                "plan_fingerprint": plan.source_fingerprint,
            }
    finally:
        engine.dispose()


def _validate_provenance(source_bytes: dict[str, bytes], approved_plan: dict[str, Any]) -> dict[str, Any]:
    missing = [name for name in SOURCE_FILES if name not in source_bytes]
    if missing:
        raise FileNotFoundError("TIDAL_ECHO_EXPORT_SOURCE_MISSING")

    plan = _read_json(source_bytes["chapter-plan-v8-approved.json"])
    summaries = _read_json(source_bytes["planned-chapter-summaries-v8.json"])
    world = _read_json(source_bytes["world_archive-from-database.json"])
    characters = _read_json(source_bytes["character-dossiers-from-database.json"])
    timeline = _read_json(source_bytes["structured-timeline-from-database.json"])
    foreshadowing = _read_json(source_bytes["foreshadowing-status-from-database.json"])
    boundary = _read_json(source_bytes["approved-v8-state-boundary-audit.json"])
    version_metadata = _read_json(source_bytes["tidal-echo-version-metadata.json"])
    progress = _read_json(source_bytes["phase07-progress-snapshot.json"])

    project_id = approved_plan["project_id"]
    plan_version = approved_plan["plan_version"]
    plan_fingerprint = approved_plan["plan_fingerprint"]
    plan_matches = (
        plan.get("project_id") == project_id
        and plan.get("plan_version") == plan_version
        and plan.get("plan_status") == approved_plan["plan_status"]
        and plan.get("plan_fingerprint") == plan_fingerprint
    )
    if not plan_matches:
        raise ValueError("TIDAL_ECHO_APPROVED_PLAN_EXPORT_MISMATCH")

    world_binding = world.get("approved_plan") or {}
    if (
        world_binding.get("version") != plan_version
        or world_binding.get("status") != approved_plan["plan_status"]
        or world_binding.get("fingerprint") != plan_fingerprint
    ):
        raise ValueError("TIDAL_ECHO_WORLD_ARCHIVE_PLAN_MISMATCH")

    versioned_exports = {
        "planned-chapter-summaries-v8.json": summaries,
        "character-dossiers-from-database.json": characters,
        "structured-timeline-from-database.json": timeline,
        "foreshadowing-status-from-database.json": foreshadowing,
        "approved-v8-state-boundary-audit.json": boundary,
    }
    if any(item.get("plan_version", item.get("approved_plan_version")) != plan_version for item in versioned_exports.values()):
        raise ValueError("TIDAL_ECHO_VERSIONED_EXPORT_PLAN_MISMATCH")
    if summaries.get("summary_status") != "PLANNED_NOT_REALIZED_PROSE":
        raise ValueError("TIDAL_ECHO_PLANNED_SUMMARY_STATUS_INVALID")
    if version_metadata.get("project_id") != project_id or version_metadata.get("content_included") is not False:
        raise ValueError("TIDAL_ECHO_VERSION_METADATA_SCOPE_INVALID")
    if progress.get("project_id") != project_id or (progress.get("approved_plan") or {}).get("version") != plan_version:
        raise ValueError("TIDAL_ECHO_PROGRESS_SNAPSHOT_PLAN_MISMATCH")

    readme = source_bytes["README-structured-reference-exports.md"].decode("utf-8")
    indexed_files = set(re.findall(r"`([^`]+\.(?:json|csv|md))`", readme))
    expected_index = (set(SOURCE_FILES) - {"README-structured-reference-exports.md"}) | {MANIFEST_NAME}
    if indexed_files != expected_index:
        raise ValueError("TIDAL_ECHO_README_INVENTORY_MISMATCH")
    expected_snapshot_files = set(SOURCE_FILES) | {MANIFEST_NAME}
    if set(progress.get("output_files") or []) != expected_snapshot_files:
        raise ValueError("TIDAL_ECHO_PROGRESS_INVENTORY_MISMATCH")

    return {
        "explicit_plan_id_and_fingerprint": [
            "chapter-plan-v8-approved.json",
            "world_archive-from-database.json",
        ],
        "explicit_plan_version_only": [
            "planned-chapter-summaries-v8.json",
            "character-dossiers-from-database.json",
            "structured-timeline-from-database.json",
            "foreshadowing-status-from-database.json",
            "approved-v8-state-boundary-audit.json",
        ],
        "database_or_workspace_snapshot": [
            "tidal-echo-version-metadata.csv",
            "tidal-echo-version-metadata.json",
            "phase07-progress-snapshot.json",
        ],
        "index_only": ["README-structured-reference-exports.md"],
        "historical_foundation_package": {
            "status": "UNVERIFIED_AGAINST_CURRENT_APPROVED_PLAN",
            "details": "phase-07-foundation-v8-provenance-coverage-audit-2026-12-04.md",
        },
    }


def build_provenance_manifest(workspace: Path) -> dict[str, Any]:
    workspace = workspace.resolve()
    summary_path = workspace / "workspace-summary.json"
    if not summary_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_WORKSPACE_SUMMARY_MISSING")
    project_id = json.loads(summary_path.read_text(encoding="utf-8")).get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")

    approved_plan = _approved_plan_metadata(workspace, project_id)
    output = workspace / "output"
    source_bytes = {name: (output / name).read_bytes() for name in SOURCE_FILES if (output / name).is_file()}
    provenance = _validate_provenance(source_bytes, approved_plan)
    source_files = []
    for name in SOURCE_FILES:
        data = source_bytes[name]
        digest = hashlib.sha256(data).hexdigest()
        source_files.append({
            "file": name,
            "bytes": len(data),
            "sha256": digest,
            "provenance_class": (
                "EXPLICIT_PLAN_ID_AND_FINGERPRINT" if name in provenance["explicit_plan_id_and_fingerprint"]
                else "EXPLICIT_PLAN_VERSION" if name in provenance["explicit_plan_version_only"]
                else "DATABASE_OR_WORKSPACE_SNAPSHOT" if name in provenance["database_or_workspace_snapshot"]
                else "INDEX_ONLY"
            ),
        })

    return {
        "artifact": "tidal-echo-export-provenance-manifest",
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "project_id": project_id,
        "approved_plan": approved_plan,
        "provenance_classes": provenance,
        "file_count_excluding_this_manifest": len(source_files),
        "manifest_included_in_own_digest_list": False,
        "files": source_files,
        "completion_boundary": {
            "realized_chapter_prose_complete": False,
            "whole_book_continuity_review_complete": False,
            "whole_book_literary_revision_complete": False,
            "historical_foundation_package_certified_against_current_plan": False,
        },
    }


def write_provenance_manifest(workspace: Path) -> Path:
    workspace = workspace.resolve()
    output = workspace / "output"
    output.mkdir(parents=True, exist_ok=True)
    path = output / MANIFEST_NAME
    if path.exists():
        raise FileExistsError("TIDAL_ECHO_PROVENANCE_MANIFEST_EXISTS")
    manifest = build_provenance_manifest(workspace)
    data = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    descriptor, temporary_name = tempfile.mkstemp(prefix=f"{MANIFEST_NAME}.", suffix=".tmp", dir=output)
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(temporary_path, path)
        except FileExistsError as exc:
            raise FileExistsError("TIDAL_ECHO_PROVENANCE_MANIFEST_EXISTS") from exc
    finally:
        temporary_path.unlink(missing_ok=True)
    return path


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    path = write_provenance_manifest(workspace)
    print(json.dumps({"path": str(path), "provenance_check": "SELECTED_METADATA_MATCHED", "manifest_hash_count": len(SOURCE_FILES)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
