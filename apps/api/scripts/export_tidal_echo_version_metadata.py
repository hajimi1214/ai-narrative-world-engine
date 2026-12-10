"""Export version and assessment metadata without selecting manuscript text."""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine, event, select, text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import Chapter, ChapterQualityAssessment, ChapterWriterDraft, Project


def _value(value: Any) -> Any:
    return getattr(value, "value", value)


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _project_identity(workspace: Path) -> str:
    summary_path = workspace / "workspace-summary.json"
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    project_id = summary.get("project_id")
    if not isinstance(project_id, str) or not project_id:
        raise ValueError("TIDAL_ECHO_PROJECT_ID_MISSING")
    return project_id


def _publish_no_clobber(path: Path, data: str, *, encoding: str) -> tuple[int, int]:
    descriptor, temporary_name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=path.parent)
    temporary_path = Path(temporary_name)
    published_identity = None
    try:
        with os.fdopen(descriptor, "w", encoding=encoding, newline="") as handle:
            if data:
                handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            file_stat = os.fstat(handle.fileno())
        try:
            os.link(temporary_path, path)
        except FileExistsError as exc:
            raise FileExistsError("TIDAL_ECHO_VERSION_EXPORT_EXISTS") from exc
        published_identity = (file_stat.st_dev, file_stat.st_ino)
        return published_identity
    finally:
        try:
            temporary_path.unlink(missing_ok=True)
        except BaseException:
            if published_identity is not None:
                try:
                    _remove_published_file(path, published_identity)
                except BaseException:
                    pass
            raise


def _remove_published_file(path: Path, file_identity: tuple[int, int]) -> None:
    try:
        published_stat = path.lstat()
    except FileNotFoundError:
        return
    if (published_stat.st_dev, published_stat.st_ino) == file_identity:
        path.unlink(missing_ok=True)


def export_version_metadata(workspace: Path) -> tuple[Path, Path, dict[str, Any]]:
    workspace = workspace.resolve()
    database_path = workspace / "tidal-echo.sqlite"
    if not database_path.is_file():
        raise FileNotFoundError("TIDAL_ECHO_DATABASE_MISSING")

    output_directory = workspace / "output"
    output_directory.mkdir(parents=True, exist_ok=True)
    json_path = output_directory / "tidal-echo-version-metadata.json"
    csv_path = output_directory / "tidal-echo-version-metadata.csv"
    if json_path.exists() or csv_path.exists():
        raise FileExistsError("TIDAL_ECHO_VERSION_EXPORT_EXISTS")

    project_id = _project_identity(workspace)
    database_url = f"sqlite:///file:{database_path.as_posix()}?mode=ro&uri=true"
    engine = create_engine(database_url, connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_read_only(connection, _record):
        connection.execute("PRAGMA query_only=ON")

    with Session(engine) as session:
        session.execute(text("PRAGMA query_only=ON"))
        if session.execute(text("PRAGMA query_only")).scalar_one() != 1:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_NOT_ACTIVE")

        project = session.execute(
            select(Project.id, Project.name).where(Project.id == project_id)
        ).one_or_none()
        if project is None:
            raise ValueError("TIDAL_ECHO_PROJECT_NOT_FOUND")

        chapter_rows = session.execute(
            select(
                Chapter.id,
                Chapter.number,
                Chapter.active,
                Chapter.current_writer_draft_id,
            )
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.number, Chapter.id)
        ).all()
        chapters = {row.id: row for row in chapter_rows}
        draft_rows = session.execute(
            select(
                ChapterWriterDraft.id,
                ChapterWriterDraft.chapter_id,
                ChapterWriterDraft.version,
                ChapterWriterDraft.status,
                ChapterWriterDraft.origin,
                ChapterWriterDraft.word_count,
                ChapterWriterDraft.parent_draft_id,
                ChapterWriterDraft.supersedes_draft_id,
                ChapterWriterDraft.provider,
                ChapterWriterDraft.model,
                ChapterWriterDraft.created_at,
                ChapterWriterDraft.completed_at,
                ChapterWriterDraft.adopted_at,
                ChapterWriterDraft.stale_at,
            )
            .where(ChapterWriterDraft.project_id == project_id)
            .order_by(ChapterWriterDraft.chapter_id, ChapterWriterDraft.version, ChapterWriterDraft.id)
        ).all()

        assessment_rows = session.execute(
            select(
                ChapterQualityAssessment.id,
                ChapterQualityAssessment.chapter_id,
                ChapterQualityAssessment.writer_draft_id,
                ChapterQualityAssessment.version,
                ChapterQualityAssessment.status,
                ChapterQualityAssessment.active,
                ChapterQualityAssessment.overall_score,
                ChapterQualityAssessment.created_at,
                ChapterQualityAssessment.completed_at,
                ChapterQualityAssessment.approved_at,
                ChapterQualityAssessment.stale_at,
            )
            .where(ChapterQualityAssessment.project_id == project_id)
            .order_by(
                ChapterQualityAssessment.chapter_id,
                ChapterQualityAssessment.writer_draft_id,
                ChapterQualityAssessment.version,
                ChapterQualityAssessment.id,
            )
        ).all()

        draft_versions = {row.id: row.version for row in draft_rows}
        assessments_by_draft: dict[str, list[dict[str, Any]]] = {}
        for row in assessment_rows:
            assessments_by_draft.setdefault(row.writer_draft_id, []).append(
                {
                    "assessment_version": row.version,
                    "status": _value(row.status),
                    "active": row.active,
                    "overall_score": row.overall_score,
                    "created_at": _iso(row.created_at),
                    "completed_at": _iso(row.completed_at),
                    "approved_at": _iso(row.approved_at),
                    "stale_at": _iso(row.stale_at),
                }
            )

        records: list[dict[str, Any]] = []
        for row in draft_rows:
            chapter = chapters.get(row.chapter_id)
            if chapter is None:
                continue
            assessments = assessments_by_draft.get(row.id, [])
            newest = max(assessments, key=lambda item: item["assessment_version"], default=None)
            records.append(
                {
                    "chapter_number": chapter.number,
                    "draft_version": row.version,
                    "draft_origin": _value(row.origin),
                    "draft_status": _value(row.status),
                    "word_count": row.word_count,
                    "is_current_draft": chapter.current_writer_draft_id == row.id,
                    "is_active_chapter": chapter.active,
                    "parent_draft_version": draft_versions.get(row.parent_draft_id),
                    "supersedes_draft_version": draft_versions.get(row.supersedes_draft_id),
                    "provider": row.provider,
                    "model": row.model,
                    "created_at": _iso(row.created_at),
                    "completed_at": _iso(row.completed_at),
                    "adopted_at": _iso(row.adopted_at),
                    "stale_at": _iso(row.stale_at),
                    "assessment_count": len(assessments),
                    "newest_assessment_version": newest["assessment_version"] if newest else None,
                    "newest_assessment_status": newest["status"] if newest else None,
                    "newest_assessment_active": newest["active"] if newest else None,
                    "newest_assessment_score": newest["overall_score"] if newest else None,
                    "assessments": assessments,
                }
            )

        table_counts = {
            "chapters": len(chapter_rows),
            "writer_drafts": len(draft_rows),
            "quality_assessments": len(assessment_rows),
        }
        if not session.is_active:
            raise RuntimeError("TIDAL_ECHO_READ_ONLY_SESSION_INACTIVE")

    engine.dispose()

    metadata = {
        "artifact": "tidal-echo-version-metadata",
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "project_id": project.id,
        "project_name": project.name,
        "source": "isolated phase07 Tidal Echo database, read-only connection",
        "table_counts": table_counts,
        "record_count": len(records),
        "records": records,
        "content_included": False,
    }

    json_data = json.dumps(metadata, ensure_ascii=False, indent=2) + "\n"
    fieldnames = [key for key in records[0] if key != "assessments"] if records else []
    with io.StringIO(newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames, extrasaction="ignore")
        if fieldnames:
            writer.writeheader()
            for record in records:
                writer.writerow(record)
        csv_data = handle.getvalue()
    json_identity = _publish_no_clobber(json_path, json_data, encoding="utf-8")
    try:
        _publish_no_clobber(csv_path, csv_data, encoding="utf-8-sig")
    except BaseException:
        _remove_published_file(json_path, json_identity)
        raise
    return json_path, csv_path, metadata


def main() -> int:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA_REQUIRED")
    workspace = Path(local_app_data) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"
    json_path, csv_path, metadata = export_version_metadata(workspace)
    print(
        json.dumps(
            {
                "json_path": str(json_path),
                "csv_path": str(csv_path),
                "record_count": metadata["record_count"],
                "table_counts": metadata["table_counts"],
                "content_included": metadata["content_included"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
