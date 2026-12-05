import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.chapter_world_branch import ChapterWorldBranchService
from app.db import Base
from app.director import DirectorContextBuilder
from app.models import (
    AutoDirectorRun,
    AutoDirectorRunStatus,
    Chapter,
    ChapterWorldBranch,
    ChapterWorldBranchStatus,
    Project,
)
from app.versioning import WorldSnapshotBuilder


@pytest.fixture
def session():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as db:
        yield db
    engine.dispose()


def create_staged_branch(db):
    project = Project(name="Branch recovery")
    db.add(project)
    db.flush()
    run = AutoDirectorRun(
        project_id=project.id,
        idempotency_key="branch-recovery",
        status=AutoDirectorRunStatus.PAUSED,
        run_mode="AUTHOR_GUIDED_VOLUME",
    )
    chapter = Chapter(
        project_id=project.id,
        number=5,
        status="QUALITY_APPROVED",
        active=True,
        current_writer_draft_id="draft-v1",
        current_quality_assessment_id="assessment-v1",
        quality_status="PASS",
        quality_content_fingerprint="chapter-content-v1:old",
        word_count=2800,
    )
    db.add_all([run, chapter])
    db.flush()
    payload, baseline_fingerprint = WorldSnapshotBuilder().build(db, project.id)
    history_fingerprint = DirectorContextBuilder().build(db, project.id)[
        "current_history_fingerprint"
    ]
    branch = ChapterWorldBranch(
        project_id=project.id,
        run_id=run.id,
        chapter_id="chapter-six",
        chapter_number=6,
        status=ChapterWorldBranchStatus.OPEN,
        base_world_fingerprint=baseline_fingerprint,
        base_history_fingerprint=history_fingerprint,
        current_fingerprint="chapter-world-branch-state-v1:initial",
        state_overrides={},
        staged_cognition={"scenes": {"scene-1": {"knowledge": [], "memories": []}}},
        state_changes=[],
        scene_ids=["scene-1"],
        performance_ids=["performance-1"],
        source_fingerprint="writer-source-v1:old",
        writer_source_manifest={"world_branch_fingerprint": "old"},
    )
    db.add(branch)
    db.flush()
    branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
    return chapter, branch, payload, history_fingerprint


def test_verified_editorial_rebase_preserves_nonempty_branch(session):
    chapter, branch, baseline_payload, history_fingerprint = create_staged_branch(session)
    chapter.current_writer_draft_id = "draft-v2"
    chapter.current_quality_assessment_id = None
    chapter.quality_status = "STALE"
    chapter.quality_content_fingerprint = None
    chapter.status = "DRAFT"
    chapter.word_count = 2900
    chapter.quality_report = {"status": "STALE"}

    expected_current_history = DirectorContextBuilder().build(session, chapter.project_id)[
        "current_history_fingerprint"
    ]
    assert expected_current_history == history_fingerprint

    service = ChapterWorldBranchService()
    old_scene_ids = list(branch.scene_ids)
    old_performance_ids = list(branch.performance_ids)
    current_fingerprint = service.rebase_after_verified_editorial_changes(
        session,
        branch,
        baseline_payload,
    )

    assert branch.base_world_fingerprint == current_fingerprint
    assert branch.current_fingerprint == service.fingerprint(branch)
    assert branch.scene_ids == old_scene_ids
    assert branch.performance_ids == old_performance_ids
    assert branch.staged_cognition["scenes"]
    assert branch.state_changes == []
    assert branch.source_fingerprint is None
    assert branch.writer_source_manifest == {}


def test_verified_editorial_rebase_rejects_world_fact_changes(session):
    chapter, branch, baseline_payload, _ = create_staged_branch(session)
    chapter.title = "Changed chapter title"
    old_base = branch.base_world_fingerprint
    old_fingerprint = branch.current_fingerprint
    old_scene_ids = list(branch.scene_ids)

    with pytest.raises(ValueError, match="CHAPTER_WORLD_BRANCH_EDITORIAL_REBASE_SCOPE_CHANGED"):
        ChapterWorldBranchService().rebase_after_verified_editorial_changes(
            session,
            branch,
            baseline_payload,
        )

    assert branch.base_world_fingerprint == old_base
    assert branch.current_fingerprint == old_fingerprint
    assert branch.scene_ids == old_scene_ids
