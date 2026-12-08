import json
import sqlite3

import pytest
from sqlalchemy import event
from sqlalchemy.exc import OperationalError

from scripts import export_tidal_echo_safe_progress_snapshot as snapshot_module


def _synthetic_workspace(tmp_path):
    workspace = tmp_path / "tidal-echo"
    workspace.mkdir()
    database_path = workspace / "tidal-echo.sqlite"
    with sqlite3.connect(database_path) as connection:
        connection.executescript("""
            CREATE TABLE chapters (
                id TEXT PRIMARY KEY, project_id TEXT, number INTEGER, active INTEGER,
                status TEXT, current_writer_draft_id TEXT, current_quality_assessment_id TEXT,
                quality_status TEXT, content TEXT, title TEXT
            );
            CREATE TABLE chapter_writer_drafts (
                id TEXT PRIMARY KEY, project_id TEXT, chapter_id TEXT, version INTEGER,
                status TEXT, word_count INTEGER, content TEXT, prompt TEXT
            );
            CREATE TABLE chapter_quality_assessments (
                id TEXT PRIMARY KEY, project_id TEXT, chapter_id TEXT, writer_draft_id TEXT,
                status TEXT, active INTEGER, content TEXT
            );
            CREATE TABLE story_plans (
                id TEXT PRIMARY KEY, project_id TEXT, version INTEGER, status TEXT, premise TEXT
            );
            CREATE TABLE story_plan_chapters (
                id TEXT PRIMARY KEY, project_id TEXT, plan_id TEXT, number INTEGER, summary TEXT
            );
            CREATE TABLE auto_director_runs (
                id TEXT PRIMARY KEY, project_id TEXT, status TEXT, current_stage TEXT,
                current_chapter_id TEXT, total_calls INTEGER, total_tokens INTEGER,
                created_at TEXT, settings TEXT
            );
            INSERT INTO chapters VALUES
                ('chapter-1','synthetic-project',1,1,'QUALITY_APPROVED','draft-1','assessment-1','PASS',
                 'SYNTHETIC_PRIVATE_PROSE_SENTINEL','PRIVATE TITLE'),
                ('chapter-2','synthetic-project',2,1,'DRAFT',NULL,NULL,NULL,
                 'OTHER_PRIVATE_PROSE_SENTINEL','OTHER PRIVATE TITLE');
            INSERT INTO chapter_writer_drafts VALUES
                ('draft-1','synthetic-project','chapter-1',7,'ADOPTED',1234,
                 'SYNTHETIC_PRIVATE_PROSE_SENTINEL','SECRET_PROMPT_SENTINEL');
            INSERT INTO chapter_quality_assessments VALUES
                ('assessment-1','synthetic-project','chapter-1','draft-1','PASS',1,
                 'SYNTHETIC_PRIVATE_PROSE_SENTINEL');
            INSERT INTO story_plans VALUES
                ('plan-1','synthetic-project',8,'APPROVED','SECRET_PLAN_PREMISE_SENTINEL');
            INSERT INTO story_plan_chapters VALUES
                ('plan-chapter-1','synthetic-project','plan-1',1,'SECRET_PLAN_SUMMARY_SENTINEL');
            INSERT INTO auto_director_runs VALUES
                ('run-1','synthetic-project','FAILED','WORLD_RESOLVER','chapter-2',12,3456,
                 '2026-12-08T00:00:00','SECRET_RUN_SETTINGS_SENTINEL');
        """)
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": "synthetic-project"}), encoding="utf-8",
    )
    return workspace, database_path


def test_safe_snapshot_selects_only_whitelisted_fields_and_omits_sensitive_values(tmp_path, monkeypatch):
    workspace, _ = _synthetic_workspace(tmp_path)
    statements = []
    create_engine = snapshot_module.create_engine

    def capture_engine(*args, **kwargs):
        engine = create_engine(*args, **kwargs)
        event.listen(engine, "before_cursor_execute", lambda _c, _cu, statement, _p, _ctx, _many: statements.append(statement))
        return engine

    monkeypatch.setattr(snapshot_module, "create_engine", capture_engine)
    result = snapshot_module.build_safe_progress_snapshot(workspace)

    serialized = json.dumps(result)
    for sentinel in (
        "SYNTHETIC_PRIVATE_PROSE_SENTINEL", "OTHER_PRIVATE_PROSE_SENTINEL",
        "SECRET_PROMPT_SENTINEL", "SECRET_PLAN_PREMISE_SENTINEL",
        "SECRET_PLAN_SUMMARY_SENTINEL", "SECRET_RUN_SETTINGS_SENTINEL",
        "PRIVATE TITLE", "synthetic-project", "chapter-1", "draft-1", "assessment-1",
    ):
        assert sentinel not in serialized
    assert result["chapter_count"] == 2
    assert result["current_draft_count"] == 1
    assert result["chapters"][0]["current_draft_word_count"] == 1234
    assert result["chapters"][0]["assessment_matches_current_draft"] is True
    assert result["chapters"][1]["current_draft_present"] is False
    assert result["approved_plan"] == {"version": 8, "status": "APPROVED", "chapter_task_count": 1}
    assert result["latest_auto_director_run"] == {
        "status": "FAILED", "stage": "WORLD_RESOLVER", "current_chapter_number": 2,
        "total_calls": 12, "total_tokens": 3456,
    }
    assert result["cost_gate"] == {"status": "UNKNOWN_NOT_READ", "ledger_access": "NOT_READ"}
    assert result["content_included"] is False

    selects = [statement.upper() for statement in statements if statement.lstrip().upper().startswith("SELECT")]
    assert len(selects) == 3
    assert all("CONTENT" not in statement for statement in selects)
    assert all("PROMPT" not in statement for statement in selects)
    assert all("PREMISE" not in statement for statement in selects)
    assert all("SUMMARY" not in statement for statement in selects)
    assert all("SETTINGS" not in statement for statement in selects)
    assert not any("PROVIDER-CALL-LEDGER" in statement for statement in statements)


def test_snapshot_engine_is_read_only(tmp_path):
    _, database_path = _synthetic_workspace(tmp_path)
    engine = snapshot_module._read_only_engine(database_path)
    try:
        with engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA query_only").scalar_one() == 1
            with pytest.raises(OperationalError):
                connection.exec_driver_sql("UPDATE chapters SET status = 'CHANGED' WHERE number = 1")
    finally:
        engine.dispose()
