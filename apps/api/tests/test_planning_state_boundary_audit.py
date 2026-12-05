import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.models import Project, StoryPlanChapter
from app.planning import _state_boundary_audit, persist_plan, refresh_plan_state_boundary_audit


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


def chapter(number, *, start_state=None, end_state=None):
    return {
        "number": number,
        "start_state": start_state or {},
        "end_state": end_state or {},
    }


def test_state_boundary_audit_counts_shared_type_sensitive_mismatches_without_values():
    audit = _state_boundary_audit([
        chapter(1, end_state={"private_key": 1, "nested": {"flag": True}}),
        chapter(2, start_state={"private_key": True, "nested": {"flag": 1}, "new_key": "private prose"}),
    ])

    assert audit["boundaries"] == [{
        "from_chapter": 1,
        "to_chapter": 2,
        "shared_key_count": 2,
        "mismatch_count": 2,
        "end_only_key_count": 0,
        "start_only_key_count": 1,
    }]
    assert "private_key" not in repr(audit)
    assert "private prose" not in repr(audit)


def test_state_boundary_audit_counts_keys_with_no_shared_state():
    audit = _state_boundary_audit([
        chapter(1, end_state={"end_key": "value"}),
        chapter(2, start_state={"start_key": "value"}),
    ])

    assert audit["boundaries"][0] == {
        "from_chapter": 1,
        "to_chapter": 2,
        "shared_key_count": 0,
        "mismatch_count": 0,
        "end_only_key_count": 1,
        "start_only_key_count": 1,
    }


def test_state_boundary_audit_reports_exact_match_and_numbering_gaps():
    audit = _state_boundary_audit([
        chapter(1, end_state={"nested": [1, {"ok": True}]}),
        chapter(3, start_state={"nested": [1, {"ok": True}]}),
    ])

    assert audit["missing_chapter_number_count"] == 1
    assert audit["duplicate_chapter_number_count"] == 0
    assert audit["boundaries"][0] == {
        "from_chapter": 1,
        "to_chapter": 3,
        "shared_key_count": 1,
        "mismatch_count": 0,
        "end_only_key_count": 0,
        "start_only_key_count": 0,
    }


def test_state_boundary_audit_counts_duplicate_chapter_numbers():
    audit = _state_boundary_audit([
        chapter(2),
        chapter(2),
        chapter(4),
    ])

    assert audit["duplicate_chapter_number_count"] == 1
    assert audit["missing_chapter_number_count"] == 1
    assert [(item["from_chapter"], item["to_chapter"]) for item in audit["boundaries"]] == [(2, 2), (2, 4)]


def test_persist_plan_adds_aggregate_audit_and_preserves_existing_report(session):
    project = Project(name="Planning audit")
    session.add(project)
    session.flush()
    payload = {
        "framing": {"target_chapters": 2},
        "chapters": [
            {"number": 1, "title": "First", "start_state": {"opening": "private opening"}, "end_state": {"checkpoint": 1}},
            {"number": 2, "title": "Second", "start_state": {"checkpoint": True}, "end_state": {"closing": "private ending"}},
        ],
    }

    plan = persist_plan(session, project, payload, report={"existing_report": {"kept": True}})
    session.flush()

    assert plan.generation_report["existing_report"] == {"kept": True}
    assert plan.generation_report["state_boundary_audit"] == {
        "chapter_count": 2,
        "boundary_count": 1,
        "missing_chapter_number_count": 0,
        "duplicate_chapter_number_count": 0,
        "boundaries": [{
            "from_chapter": 1,
            "to_chapter": 2,
            "shared_key_count": 1,
            "mismatch_count": 1,
            "end_only_key_count": 0,
            "start_only_key_count": 0,
        }],
    }
    assert "private opening" not in repr(plan.generation_report)
    assert "private ending" not in repr(plan.generation_report)
    chapters = session.scalars(select(StoryPlanChapter).where(StoryPlanChapter.plan_id == plan.id).order_by(StoryPlanChapter.number)).all()
    assert chapters[0].end_state == {"checkpoint": 1}
    assert chapters[1].start_state == {"checkpoint": True}


def test_refresh_plan_state_boundary_audit_tracks_persisted_task_mutation(session):
    project = Project(name="Planning audit refresh")
    session.add(project)
    session.flush()
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": 2},
        "chapters": [
            {"number": 1, "start_state": {}, "end_state": {"checkpoint": "A"}},
            {"number": 2, "start_state": {"checkpoint": "B"}, "end_state": {}},
        ],
    }, report={"existing_report": {"kept": True}})
    session.flush()
    assert plan.generation_report["state_boundary_audit"]["boundaries"][0]["mismatch_count"] == 1

    second = session.scalar(select(StoryPlanChapter).where(
        StoryPlanChapter.plan_id == plan.id,
        StoryPlanChapter.number == 2,
    ))
    second.start_state = {"checkpoint": "A"}
    refreshed = refresh_plan_state_boundary_audit(session, plan)

    assert refreshed["boundaries"][0]["mismatch_count"] == 0
    assert plan.generation_report["state_boundary_audit"] == refreshed
    assert plan.generation_report["existing_report"] == {"kept": True}
    assert "checkpoint" not in repr(refreshed)
    assert "A" not in repr(refreshed)
