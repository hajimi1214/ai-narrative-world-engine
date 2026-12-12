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
                created_at TEXT, settings TEXT, context TEXT
            );
            CREATE TABLE scenes (
                id TEXT PRIMARY KEY, project_id TEXT, history_status TEXT, status TEXT,
                world_time TEXT, content TEXT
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
                 '2026-12-08T00:00:00','SECRET_RUN_SETTINGS_SENTINEL','{}');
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
    assert result["planned_chapter_count"] == 12
    assert result["missing_active_chapter_numbers"] == list(range(3, 13))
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
    assert result["continuity_metadata"] == {
        "active_scene_count": 0,
        "active_scenes_without_world_time": 0,
    }

    selects = [statement.upper() for statement in statements if statement.lstrip().upper().startswith("SELECT")]
    assert len(selects) == 4
    assert all("CONTENT" not in statement for statement in selects)
    assert all("PROMPT" not in statement for statement in selects)
    assert all("PREMISE" not in statement for statement in selects)
    assert all("SUMMARY" not in statement for statement in selects)
    assert all("SETTINGS" not in statement for statement in selects)
    scene_count_query = next(statement for statement in selects if "FROM SCENES" in statement)
    assert "JULIANDAY(TRIM(WORLD_TIME))" in scene_count_query
    assert "TRIM(WORLD_TIME) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'" in scene_count_query
    assert "SCENE_ID" not in scene_count_query
    assert not any("PROVIDER-CALL-LEDGER" in statement for statement in statements)


def test_safe_snapshot_counts_only_active_occurred_missing_scene_times(tmp_path):
    workspace, database_path = _synthetic_workspace(tmp_path)
    with sqlite3.connect(database_path) as connection:
        connection.executemany(
            "INSERT INTO scenes VALUES (?, ?, ?, ?, ?, ?)",
            [
                ("PRIVATE_SCENE_ID_MISSING", "synthetic-project", "ACTIVE", "OCCURRED", None, "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_EMPTY", "synthetic-project", "ACTIVE", "OCCURRED", "", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_WHITESPACE", "synthetic-project", "ACTIVE", "OCCURRED", "   ", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_INVALID", "synthetic-project", "ACTIVE", "OCCURRED", "INVALID_WORLD_TIME_SENTINEL", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_NOW", "synthetic-project", "ACTIVE", "OCCURRED", "now", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_INVALID_DATE", "synthetic-project", "ACTIVE", "OCCURRED", "2062-99-99T10:00:00Z", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_DAY_OVERFLOW", "synthetic-project", "ACTIVE", "OCCURRED", "2062-04-31", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_FEBRUARY_OVERFLOW", "synthetic-project", "ACTIVE", "OCCURRED", "2062-02-30", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_TIMED", "synthetic-project", "ACTIVE", "OCCURRED", "2062-09-18T10:00:00Z", "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_STAGED", "synthetic-project", "STAGED", "OCCURRED", None, "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_PLANNED", "synthetic-project", "ACTIVE", "PLANNED", None, "PRIVATE_SCENE_CONTENT_SENTINEL"),
                ("PRIVATE_SCENE_ID_OTHER_PROJECT", "other-project", "ACTIVE", "OCCURRED", None, "PRIVATE_SCENE_CONTENT_SENTINEL"),
            ],
        )

    result = snapshot_module.build_safe_progress_snapshot(workspace)

    assert result["continuity_metadata"] == {
        "active_scene_count": 9,
        "active_scenes_without_world_time": 8,
    }
    assert result["content_included"] is False
    serialized = json.dumps(result)
    for private_value in (
        "PRIVATE_SCENE_ID_", "PRIVATE_SCENE_CONTENT_SENTINEL", "2062-09-18T10:00:00Z",
        "INVALID_WORLD_TIME_SENTINEL", "now", "2062-99-99T10:00:00Z",
        "2062-04-31", "2062-02-30",
    ):
        assert private_value not in serialized


@pytest.mark.parametrize("chapter_number", [9, 13])
def test_safe_snapshot_uses_run_context_chapter_number_without_exposing_context(tmp_path, chapter_number):
    workspace, database_path = _synthetic_workspace(tmp_path)
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "UPDATE auto_director_runs SET current_chapter_id = NULL, context = ? WHERE id = ?",
            (json.dumps({"current_chapter_number": chapter_number, "private_marker": "PRIVATE_RUN_CONTEXT_SENTINEL"}), "run-1"),
        )

    result = snapshot_module.build_safe_progress_snapshot(workspace)

    assert result["latest_auto_director_run"]["current_chapter_number"] == chapter_number
    assert "PRIVATE_RUN_CONTEXT_SENTINEL" not in json.dumps(result)


@pytest.mark.parametrize(
    "chapter_number",
    [None, True, False, 0, -1, 1.5, "9", "bad", [], {}],
    ids=["null", "true", "false", "zero", "negative", "fraction", "numeric-string", "text", "array", "object"],
)
def test_safe_snapshot_ignores_invalid_run_context_chapter_number(tmp_path, chapter_number):
    workspace, database_path = _synthetic_workspace(tmp_path)
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "UPDATE auto_director_runs SET current_chapter_id = NULL, context = ? WHERE id = ?",
            (json.dumps({"current_chapter_number": chapter_number, "private_marker": "PRIVATE_RUN_CONTEXT_SENTINEL"}), "run-1"),
        )

    result = snapshot_module.build_safe_progress_snapshot(workspace)

    assert result["latest_auto_director_run"]["current_chapter_number"] is None
    assert "PRIVATE_RUN_CONTEXT_SENTINEL" not in json.dumps(result)


def test_safe_snapshot_prefers_linked_chapter_number_over_run_context(tmp_path):
    workspace, database_path = _synthetic_workspace(tmp_path)
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "UPDATE auto_director_runs SET context = ? WHERE id = ?",
            (json.dumps({"current_chapter_number": 9, "private_marker": "PRIVATE_RUN_CONTEXT_SENTINEL"}), "run-1"),
        )

    result = snapshot_module.build_safe_progress_snapshot(workspace)

    assert result["latest_auto_director_run"]["current_chapter_number"] == 2
    assert "PRIVATE_RUN_CONTEXT_SENTINEL" not in json.dumps(result)


def test_safe_snapshot_ignores_malformed_run_context(tmp_path):
    workspace, database_path = _synthetic_workspace(tmp_path)
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "UPDATE auto_director_runs SET current_chapter_id = NULL, context = ? WHERE id = ?",
            ("{broken PRIVATE_RUN_CONTEXT_SENTINEL", "run-1"),
        )

    result = snapshot_module.build_safe_progress_snapshot(workspace)

    assert result["latest_auto_director_run"]["current_chapter_number"] is None
    assert "PRIVATE_RUN_CONTEXT_SENTINEL" not in json.dumps(result)


def test_safe_snapshot_cli_writes_output_without_printing_local_path(tmp_path, monkeypatch, capsys):
    local_app_data = tmp_path / "LOCALAPPDATA_PRIVATE_PATH_SENTINEL"
    workspace_parent = local_app_data / "AI Narrative World Engine" / "phase07-runs"
    workspace_parent.mkdir(parents=True)
    workspace, _ = _synthetic_workspace(workspace_parent)
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))

    result = snapshot_module.main()

    captured = capsys.readouterr()
    expected_output = workspace / "output" / "safe-progress-snapshot.json"
    assert result == 0
    assert expected_output.is_file()
    assert captured.err == ""
    summary = json.loads(captured.out)
    assert summary == {
        "artifact": "safe-progress-snapshot.json",
        "chapter_count": 2,
        "current_draft_count": 1,
        "cost_gate": "UNKNOWN_NOT_READ",
        "content_included": False,
    }
    assert str(local_app_data) not in captured.out
    assert "LOCALAPPDATA_PRIVATE_PATH_SENTINEL" not in captured.out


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
