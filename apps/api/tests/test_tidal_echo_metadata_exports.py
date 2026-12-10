import csv
import hashlib
import json
from pathlib import Path
import sys

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db import Base
from app.models import Chapter, ChapterWriterDraft, Project, WriterDraftOrigin, WriterDraftStatus, WriterPOVMode
from scripts import export_tidal_echo_version_metadata as version_metadata_module
from scripts.export_tidal_echo_progress_snapshot import build_progress_snapshot
from scripts.export_tidal_echo_version_metadata import export_version_metadata


SYNTHETIC_PROSE_MARKER = "SYNTHETIC_PRIVATE_PROSE_MARKER_DO_NOT_EXPORT"


def _synthetic_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "tidal-echo"
    output = workspace / "output"
    output.mkdir(parents=True)
    database_path = workspace / "tidal-echo.sqlite"
    engine = create_engine(f"sqlite:///{database_path}")
    Base.metadata.create_all(engine)

    project_id = "synthetic-project"
    chapter_id = "synthetic-chapter"
    draft_id = "synthetic-draft"
    with Session(engine) as db:
        project = Project(id=project_id, name="Synthetic metadata export QA")
        db.add(project)
        db.flush()

        chapter = Chapter(
            id=chapter_id,
            project_id=project_id,
            number=1,
            title="Synthetic chapter",
            content=SYNTHETIC_PROSE_MARKER,
            word_count=7,
            status="DRAFT",
            active=True,
            quality_status="NOT_ASSESSED",
            writer_content_fingerprint="sha256:synthetic-draft-content",
        )
        db.add(chapter)
        db.flush()

        draft = ChapterWriterDraft(
            id=draft_id,
            project_id=project_id,
            chapter_id=chapter_id,
            version=1,
            status=WriterDraftStatus.ADOPTED,
            request_fingerprint="sha256:synthetic-request",
            chapter_structure_fingerprint="sha256:synthetic-structure",
            chapter_source_fingerprint="sha256:synthetic-source",
            writer_context_fingerprint="sha256:synthetic-context",
            source_structure_status="PROVISIONAL",
            writing_bible_fingerprint="sha256:synthetic-writing-bible",
            pov_mode=WriterPOVMode.OBJECTIVE,
            content=SYNTHETIC_PROSE_MARKER,
            content_fingerprint="sha256:synthetic-draft-content",
            word_count=7,
            origin=WriterDraftOrigin.WRITER,
        )
        db.add(draft)
        db.flush()
        chapter.current_writer_draft_id = draft.id
        chapter.writer_context_fingerprint = draft.writer_context_fingerprint
        db.commit()

    engine.dispose()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}),
        encoding="utf-8",
    )
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps(
            {
                "additional_spend_control": {
                    "status": "USAGE_UNKNOWN",
                    "currency": "CNY",
                    "estimated_spend_micros": 1200,
                    "reserved_spend_micros": 300,
                    "additional_limit_micros": 2000,
                    "previous_spend_reconciled": False,
                    "provider_account_limit_changed": False,
                },
                "attempts": [],
                "capability_calls": [],
            }
        ),
        encoding="utf-8",
    )
    (output / "synthetic-export-marker.json").write_text("{}\n", encoding="utf-8")
    return workspace


def _contains_private_payload_fields(value) -> bool:
    if isinstance(value, dict):
        keys = {key.lower() for key in value}
        if keys & {"content", "prose"} or any("prompt" in key or "response" in key for key in keys):
            return True
        return any(_contains_private_payload_fields(item) for item in value.values())
    if isinstance(value, list):
        return any(_contains_private_payload_fields(item) for item in value)
    return False


def test_version_metadata_export_contains_only_structured_metadata(tmp_path):
    workspace = _synthetic_workspace(tmp_path)
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    json_path, csv_path, metadata = export_version_metadata(workspace)

    exported_json = json_path.read_text(encoding="utf-8")
    exported_csv = csv_path.read_text(encoding="utf-8-sig")
    records = metadata["records"]
    allowed_record_fields = {
        "chapter_number",
        "draft_version",
        "draft_origin",
        "draft_status",
        "word_count",
        "is_current_draft",
        "is_active_chapter",
        "parent_draft_version",
        "supersedes_draft_version",
        "provider",
        "model",
        "created_at",
        "completed_at",
        "adopted_at",
        "stale_at",
        "assessment_count",
        "newest_assessment_version",
        "newest_assessment_status",
        "newest_assessment_active",
        "newest_assessment_score",
        "assessments",
    }

    assert metadata["content_included"] is False
    assert metadata["table_counts"] == {
        "chapters": 1,
        "writer_drafts": 1,
        "quality_assessments": 0,
    }
    assert metadata["record_count"] == len(records) == 1
    assert set(records[0]) == allowed_record_fields
    assert records[0]["draft_status"] == WriterDraftStatus.ADOPTED.value
    assert records[0]["is_current_draft"] is True
    assert records[0]["assessment_count"] == 0
    exported_json_records = json.loads(exported_json)["records"]
    assert exported_json_records == records
    csv_reader = csv.DictReader(exported_csv.splitlines())
    exported_csv_records = list(csv_reader)
    assert len(exported_json_records) == len(exported_csv_records) == metadata["record_count"]
    csv_fields = {field.lower() for field in csv_reader.fieldnames or []}
    assert csv_fields.isdisjoint({"content", "prose"})
    assert all("prompt" not in field and "response" not in field for field in csv_fields)
    assert not _contains_private_payload_fields(metadata)
    assert SYNTHETIC_PROSE_MARKER not in exported_json
    assert SYNTHETIC_PROSE_MARKER not in exported_csv
    assert csv_path.read_bytes().startswith(b"\xef\xbb\xbf")
    assert b"\r\r\n" not in csv_path.read_bytes()
    assert not list((workspace / "output").glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


def test_progress_snapshot_reports_draft_and_unassessed_status_without_prose(tmp_path):
    workspace = _synthetic_workspace(tmp_path)
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    snapshot = build_progress_snapshot(workspace)
    exported_snapshot = json.dumps(snapshot, ensure_ascii=False, sort_keys=True)
    chapter = snapshot["chapters"][0]

    assert snapshot["content_included"] is False
    assert chapter["chapter_number"] == 1
    assert chapter["current_draft_version"] == 1
    assert chapter["current_draft_word_count"] == 7
    assert chapter["current_draft_present"] is True
    assert chapter["current_assessment_version"] is None
    assert chapter["effective_quality_status"] == "NOT_ASSESSED"
    assert chapter["freshness_reason_codes"] == ["QUALITY_NOT_ASSESSED"]
    assert snapshot["quality_assessment_status_counts"] == {}
    assert snapshot["local_cost_gate"]["status"] == "USAGE_UNKNOWN"
    assert snapshot["local_cost_gate"]["in_flight_call_count"] == 0
    assert "content" not in chapter
    assert not _contains_private_payload_fields(snapshot)
    assert SYNTHETIC_PROSE_MARKER not in exported_snapshot
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


@pytest.mark.parametrize("extension", ["json", "csv"])
def test_version_metadata_export_refuses_existing_output(tmp_path, extension):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    target = output / f"tidal-echo-version-metadata.{extension}"
    existing_bytes = b"existing metadata must remain unchanged\n"
    target.write_bytes(existing_bytes)
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_VERSION_EXPORT_EXISTS"):
        export_version_metadata(workspace)

    assert target.read_bytes() == existing_bytes
    other_extension = "csv" if extension == "json" else "json"
    assert not (output / f"tidal-echo-version-metadata.{other_extension}").exists()
    assert not list(output.glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


@pytest.mark.parametrize("operation", ["fsync", "link"])
def test_version_metadata_export_cleans_temporary_file_after_publish_failure(tmp_path, monkeypatch, operation):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    def fail_publish(*args, **kwargs):
        raise OSError("synthetic publish failure")

    monkeypatch.setattr(version_metadata_module.os, operation, fail_publish)

    with pytest.raises(OSError, match="synthetic publish failure"):
        export_version_metadata(workspace)

    assert not (output / "tidal-echo-version-metadata.json").exists()
    assert not (output / "tidal-echo-version-metadata.csv").exists()
    assert not list(output.glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


def test_version_metadata_export_preserves_empty_csv_without_bom(tmp_path):
    workspace = _synthetic_workspace(tmp_path)
    database_path = workspace / "tidal-echo.sqlite"
    engine = create_engine(f"sqlite:///{database_path}")
    try:
        with Session(engine) as db:
            chapter = db.get(Chapter, "synthetic-chapter")
            chapter.current_writer_draft_id = None
            db.flush()
            db.delete(db.get(ChapterWriterDraft, "synthetic-draft"))
            db.flush()
            db.delete(chapter)
            db.commit()
    finally:
        engine.dispose()
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    json_path, csv_path, metadata = export_version_metadata(workspace)

    assert metadata["record_count"] == 0
    assert json.loads(json_path.read_text(encoding="utf-8"))["records"] == []
    assert csv_path.read_bytes() == b""
    assert not list((workspace / "output").glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


@pytest.mark.parametrize("extension", ["json", "csv"])
def test_version_metadata_export_publish_is_no_clobber_under_race(tmp_path, monkeypatch, extension):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    target = output / f"tidal-echo-version-metadata.{extension}"
    competing_bytes = b"metadata published by another process\n"
    original_exists = Path.exists
    raced = False
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()

    def competing_writer_after_check(path):
        nonlocal raced
        exists = original_exists(path)
        if path == target and not exists and not raced:
            target.write_bytes(competing_bytes)
            raced = True
        return exists

    monkeypatch.setattr(Path, "exists", competing_writer_after_check)

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_VERSION_EXPORT_EXISTS"):
        export_version_metadata(workspace)

    assert raced is True
    assert target.read_bytes() == competing_bytes
    if extension == "json":
        assert not (output / "tidal-echo-version-metadata.csv").exists()
    else:
        assert not (output / "tidal-echo-version-metadata.json").exists()
    assert not list(output.glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


def test_version_metadata_export_removes_first_file_when_second_publish_loses_race(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    json_path = output / "tidal-echo-version-metadata.json"
    csv_path = output / "tidal-echo-version-metadata.csv"
    competing_csv_bytes = b"metadata published by another process\n"
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()
    original_link = version_metadata_module.os.link

    def competing_writer_before_csv_publish(source, destination):
        if Path(destination) == csv_path:
            csv_path.write_bytes(competing_csv_bytes)
        return original_link(source, destination)

    monkeypatch.setattr(version_metadata_module.os, "link", competing_writer_before_csv_publish)

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_VERSION_EXPORT_EXISTS"):
        export_version_metadata(workspace)

    assert not json_path.exists()
    assert csv_path.read_bytes() == competing_csv_bytes
    assert not list(output.glob("*.tmp"))
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest


def test_version_metadata_export_rolls_back_csv_when_temporary_cleanup_fails(tmp_path, monkeypatch):
    workspace = _synthetic_workspace(tmp_path)
    output = workspace / "output"
    json_path = output / "tidal-echo-version-metadata.json"
    csv_path = output / "tidal-echo-version-metadata.csv"
    database_path = workspace / "tidal-echo.sqlite"
    database_digest = hashlib.sha256(database_path.read_bytes()).hexdigest()
    original_unlink = Path.unlink

    def fail_csv_temporary_cleanup(path, *args, **kwargs):
        if path.name.startswith(f"{csv_path.name}.") and path.suffix == ".tmp":
            raise OSError("synthetic temporary cleanup failure")
        return original_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_csv_temporary_cleanup)

    with pytest.raises(OSError, match="synthetic temporary cleanup failure"):
        export_version_metadata(workspace)

    assert not json_path.exists()
    assert not csv_path.exists()
    temporary_files = list(output.glob("*.tmp"))
    assert len(temporary_files) == 1
    assert temporary_files[0].name.startswith(f"{csv_path.name}.")
    assert hashlib.sha256(database_path.read_bytes()).hexdigest() == database_digest
