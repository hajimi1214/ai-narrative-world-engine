import hashlib
import json
import os
from pathlib import Path
import sys

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db import Base
from app.models import Project, StoryPlan, StoryPlanStatus
from scripts import export_tidal_echo_provenance_manifest as manifest_module
from scripts.export_tidal_echo_provenance_manifest import (
    MANIFEST_NAME,
    SOURCE_FILES,
    write_provenance_manifest,
)


def _synthetic_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "tidal-echo"
    output = workspace / "output"
    output.mkdir(parents=True)
    database = workspace / "tidal-echo.sqlite"
    engine = create_engine(f"sqlite:///{database}")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        project = Project(name="Synthetic provenance QA")
        db.add(project)
        db.flush()
        plan = StoryPlan(
            project_id=project.id,
            version=8,
            status=StoryPlanStatus.APPROVED,
            source_fingerprint="sha256:synthetic-plan-v8",
        )
        db.add(plan)
        db.commit()
        project_id = project.id

    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}),
        encoding="utf-8",
    )
    payloads = {
        "chapter-plan-v8-approved.json": {
            "project_id": project_id,
            "plan_version": 8,
            "plan_status": "APPROVED",
            "plan_fingerprint": "sha256:synthetic-plan-v8",
        },
        "planned-chapter-summaries-v8.json": {
            "plan_version": 8,
            "plan_status": "APPROVED",
            "summary_status": "PLANNED_NOT_REALIZED_PROSE",
        },
        "world_archive-from-database.json": {
            "approved_plan": {
                "version": 8,
                "status": "APPROVED",
                "fingerprint": "sha256:synthetic-plan-v8",
            },
        },
        "character-dossiers-from-database.json": {"approved_plan_version": 8},
        "structured-timeline-from-database.json": {"approved_plan_version": 8},
        "foreshadowing-status-from-database.json": {"approved_plan_version": 8},
        "approved-v8-state-boundary-audit.json": {
            "plan_version": 8,
            "plan_status": "APPROVED",
        },
        "tidal-echo-version-metadata.json": {
            "project_id": project_id,
            "content_included": False,
        },
        "phase07-progress-snapshot.json": {
            "project_id": project_id,
            "approved_plan": {"version": 8},
            "output_files": sorted((*SOURCE_FILES, MANIFEST_NAME)),
        },
    }
    for filename, payload in payloads.items():
        (output / filename).write_text(json.dumps(payload), encoding="utf-8")
    (output / "tidal-echo-version-metadata.csv").write_text("version,chapter\n1,1\n", encoding="utf-8")
    readme_files = sorted((set(SOURCE_FILES) - {"README-structured-reference-exports.md"}) | {MANIFEST_NAME})
    readme = "Synthetic export index.\n" + "\n".join(f"`{name}`" for name in readme_files) + "\n"
    (output / "README-structured-reference-exports.md").write_text(readme, encoding="utf-8")
    engine.dispose()
    return workspace


def test_provenance_manifest_validates_and_hashes_the_same_read_only_file_bytes(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()
    original_read_bytes = Path.read_bytes
    observed_bytes = {}
    read_counts = {}

    def capture_source_bytes(path):
        data = original_read_bytes(path)
        if path.parent == output and path.name in SOURCE_FILES:
            observed_bytes[path.name] = data
            read_counts[path.name] = read_counts.get(path.name, 0) + 1
        return data

    monkeypatch.setattr(Path, "read_bytes", capture_source_bytes)

    path = write_provenance_manifest(workspace)
    manifest = json.loads(path.read_text(encoding="utf-8"))

    assert path.name == MANIFEST_NAME
    assert manifest["approved_plan"]["plan_version"] == 8
    assert manifest["approved_plan"]["plan_status"] == "APPROVED"
    assert manifest["file_count_excluding_this_manifest"] == len(SOURCE_FILES)
    assert manifest["manifest_included_in_own_digest_list"] is False
    assert manifest["provenance_classes"]["historical_foundation_package"]["status"] == "UNVERIFIED_AGAINST_CURRENT_APPROVED_PLAN"
    assert manifest["completion_boundary"]["realized_chapter_prose_complete"] is False
    assert read_counts == {filename: 1 for filename in SOURCE_FILES}
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest

    files = {item["file"]: item for item in manifest["files"]}
    assert set(files) == set(SOURCE_FILES)
    for filename, entry in files.items():
        data = observed_bytes[filename]
        assert entry["bytes"] == len(data)
        assert entry["sha256"] == hashlib.sha256(data).hexdigest()


def test_provenance_manifest_refuses_to_overwrite_existing_target(tmp_path):
    workspace = tmp_path / "tidal-echo"
    output = workspace / "output"
    output.mkdir(parents=True)
    path = output / MANIFEST_NAME
    path.write_text("existing\n", encoding="utf-8")

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_PROVENANCE_MANIFEST_EXISTS"):
        write_provenance_manifest(workspace)

    assert path.read_text(encoding="utf-8") == "existing\n"


def test_provenance_manifest_publish_is_no_clobber_under_race(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    target = workspace / "output" / MANIFEST_NAME
    original_link = os.link

    def competing_writer(source, destination):
        Path(destination).write_text("racing writer\n", encoding="utf-8")
        return original_link(source, destination)

    monkeypatch.setattr(manifest_module.os, "link", competing_writer)

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_PROVENANCE_MANIFEST_EXISTS"):
        write_provenance_manifest(workspace)

    assert target.read_text(encoding="utf-8") == "racing writer\n"
