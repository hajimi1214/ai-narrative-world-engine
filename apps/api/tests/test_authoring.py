import hashlib
import io
import json
import zipfile
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import sessionmaker

import app.api as api_module
from app.authoring import AuthorDraftService
from app.main import app
from app.models import (
    AutoDirectorRun, BookContract, Chapter, ChapterPlanningWindow,
    Character, ChapterQualityAssessment, ChapterWindowStatus, ChapterWriterDraft,
    ExecutionTrace, Project,
    Scene, StoryPlan, StoryPlanChapter,
    StoryPlanStatus, TimelineEvent, TimelineEventType, TimelineOrigin,
    VolumeContract, VolumeContractStatus,
    VolumeContinuitySnapshot,
)
from app.narrative_structure import NarrativeStructureService
from app.planning import persist_plan
from app.quality import QualityAssessmentAudit, QualityAssessmentFreshnessChecker, QualityGateService
from app.writer import WriterContextFingerprintBuilder, WriterDomainError, WriterProjectionService
from test_writer import render, session, writer_project  # shared isolated fixtures


def adopted(session, writer_project):
    chapter = writer_project[3]
    parent = render(session, chapter)
    WriterProjectionService().adopt(session, parent.id)
    session.flush()
    return chapter, parent


def edit_request(parent, **changes):
    return {
        "base_draft_id": parent.id, "expected_current_draft_id": parent.id,
        "content": "林修复了档案。纸页响了一声，他没有回头。", "client_request_id": "author-edit-1",
        **changes,
    }


def client_for(session, monkeypatch):
    session.commit()
    monkeypatch.setattr(api_module, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    return TestClient(app)


def test_author_edit_preserves_history_invalidates_approval_and_world(writer_project, session):
    chapter, parent = adopted(session, writer_project)
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    assert assessment.status.value == "PASS"
    QualityGateService().approve(session, assessment.id)
    scene_before = [(item.id, item.facts, item.result) for item in session.scalars(select(Scene)).all()]

    draft = AuthorDraftService().save(session, chapter.id, edit_request(parent))
    assert draft.origin.value == "AUTHOR_EDIT" and draft.version == parent.version + 1
    assert draft.parent_draft_id == parent.id and draft.status.value == "ADOPTED"
    component_key = WriterContextFingerprintBuilder.component_metadata_key
    assert component_key in draft.source_manifest
    assert draft.source_manifest[component_key]
    assert parent.content == "The hall remains quiet." and parent.status.value == "SUPERSEDED"
    assert chapter.content == draft.content and chapter.status == "DRAFT"
    assert chapter.current_quality_assessment_id is None and chapter.quality_status == "STALE"
    assert not assessment.active and assessment.status.value == "STALE"
    assert scene_before == [(item.id, item.facts, item.result) for item in session.scalars(select(Scene)).all()]
    replacement = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    assert replacement.content_fingerprint == draft.content_fingerprint


def test_author_edit_is_idempotent_and_rejects_old_current_version(writer_project, session):
    chapter, parent = adopted(session, writer_project)
    request = edit_request(parent)
    draft = AuthorDraftService().save(session, chapter.id, request)
    assert AuthorDraftService().save(session, chapter.id, request).id == draft.id
    assert session.scalar(select(func.count(ChapterWriterDraft.id))) == 2
    with pytest.raises(WriterDomainError, match="AUTHOR_EDIT_CONFLICT"):
        AuthorDraftService().save(session, chapter.id, edit_request(parent, client_request_id="second", content="旧页面修改"))
    assert chapter.content == draft.content


def test_author_edit_rejects_empty_and_cross_chapter_base(writer_project, session):
    chapter, parent = adopted(session, writer_project)
    with pytest.raises(WriterDomainError, match="AUTHOR_CONTENT_EMPTY"):
        AuthorDraftService().save(session, chapter.id, edit_request(parent, content="  \n "))
    other = Project(name="Other")
    session.add(other); session.flush()
    other_chapter = Chapter(project_id=other.id, number=1, active=True)
    session.add(other_chapter); session.flush()
    with pytest.raises(WriterDomainError, match="WRITER_DRAFT_NOT_FOUND"):
        AuthorDraftService().save(session, other_chapter.id, edit_request(parent, expected_current_draft_id=None))


def test_sealed_volume_blocks_manual_edit_render_and_replacement(writer_project, session):
    project, _, _, chapter = writer_project
    chapter, parent = adopted(session, writer_project)
    session.add(VolumeContract(project_id=project.id, volume_number=1, status=VolumeContractStatus.SEALED,
                              actual_chapter_start=chapter.number, actual_chapter_end=chapter.number))
    session.flush()
    with pytest.raises(WriterDomainError, match="VOLUME_SEALED"):
        AuthorDraftService().save(session, chapter.id, edit_request(parent))
    with pytest.raises(WriterDomainError, match="VOLUME_SEALED"):
        render(session, chapter)
    assert chapter.content == parent.content


def test_manual_edit_requires_automatic_run_to_pause(writer_project, session):
    chapter, parent = adopted(session, writer_project)
    session.add(AutoDirectorRun(project_id=chapter.project_id, idempotency_key="running", status="RUNNING"))
    session.flush()
    with pytest.raises(WriterDomainError, match="AUTHOR_EDIT_REQUIRES_PAUSE"):
        AuthorDraftService().save(session, chapter.id, edit_request(parent))


def test_manual_edit_http_scope_and_validation(writer_project, session, monkeypatch):
    chapter, parent = adopted(session, writer_project)
    client = client_for(session, monkeypatch)
    path = f"/projects/{chapter.project_id}/chapters/{chapter.id}/writer/edit"
    response = client.post(path, json=edit_request(parent))
    assert response.status_code == 201, response.text
    assert response.json()["origin"] == "AUTHOR_EDIT"
    assert client.post(path, json=edit_request(parent)).json()["id"] == response.json()["id"]
    assert client.post(path, json={"content": "missing lineage"}).status_code == 422
    assert client.post(path.replace(chapter.project_id, "foreign-project"), json=edit_request(parent)).status_code == 404


def test_manual_author_edit_creates_first_draft_only_for_empty_projection(writer_project, session, monkeypatch):
    project, actor, _, chapter = writer_project
    assert chapter.current_writer_draft_id is None and chapter.content is None
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": 1},
        "chapters": [{"number": 1, "pov_character_ref": actor.id}],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()
    client = client_for(session, monkeypatch)
    path = f"/projects/{project.id}/chapters/{chapter.id}/writer/edit"
    payload = {
        "content": "林遥把没有回执的申请单夹进本子。纸边擦过指腹，她没有把‘已收’写成‘已核’。",
        "base_draft_id": None,
        "expected_current_draft_id": None,
        "client_request_id": "first-manual-draft",
    }

    run = AutoDirectorRun(project_id=project.id, idempotency_key="manual-empty-chapter", status="RUNNING")
    session.add(run)
    session.commit()
    blocked = client.post(path, json=payload)
    assert blocked.status_code == 409 and blocked.json()["detail"]["code"] == "AUTHOR_EDIT_REQUIRES_PAUSE"
    session.refresh(chapter)
    assert chapter.current_writer_draft_id is None and chapter.content is None
    run.status = "PAUSED"
    session.commit()

    created = client.post(path, json=payload)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["origin"] == "AUTHOR_EDIT" and body["status"] == "ADOPTED"
    assert body["version"] == 1 and body["parent_draft_id"] is None
    assert body["content"] == payload["content"]
    assert body["writer_context_fingerprint"] and body["chapter_source_fingerprint"]
    assert body["validation_report"]["requires_quality_assessment"] is True

    repeated = client.post(path, json=payload)
    assert repeated.status_code == 201 and repeated.json()["id"] == body["id"]
    stale = client.post(path, json={**payload, "client_request_id": "second-first-draft"})
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "AUTHOR_EDIT_CONFLICT"
    assert client.post(path, json={key: value for key, value in payload.items() if key != "base_draft_id"}).status_code == 422
    session.refresh(chapter)
    assert chapter.current_writer_draft_id == body["id"] and chapter.content == payload["content"]


def test_manuscript_exports_saved_chapters_in_order_with_volume_scope(writer_project, session, monkeypatch):
    chapter, parent = adopted(session, writer_project)
    project = writer_project[0]
    session.add(Chapter(project_id=project.id, number=2, title="第二场", content="第二章已保存的正文。", active=True))
    volume = VolumeContract(project_id=project.id, volume_number=1, title="首卷", actual_chapter_start=1, actual_chapter_end=1)
    session.add(volume); session.flush()
    volume_id = volume.id
    client = client_for(session, monkeypatch)
    path = f"/projects/{project.id}/manuscript"
    response = client.get(path)
    assert response.status_code == 200 and response.content.startswith(b"\xef\xbb\xbf")
    assert response.text.index(parent.content) < response.text.index("第二章已保存的正文。")
    assert "attachment;" in response.headers["content-disposition"]
    assert response.headers["x-manuscript-chapters"] == "2"
    one = client.get(path, params={"format": "md", "volume_id": volume_id})
    assert one.status_code == 200 and "## " in one.text
    assert parent.content in one.text and "第二章已保存的正文。" not in one.text
    assert client.get(path, params={"format": "exe"}).status_code == 422
    assert client.get(path, params={"volume_id": "foreign"}).status_code == 404


def test_approved_manuscript_excludes_edited_working_text(writer_project, session, monkeypatch):
    chapter, parent = adopted(session, writer_project)
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    QualityGateService().approve(session, assessment.id)
    client = client_for(session, monkeypatch)
    path = f"/projects/{chapter.project_id}/manuscript?approved_only=true"
    assert client.get(path).status_code == 200
    session.expire_all()
    AuthorDraftService().save(session, chapter.id, edit_request(parent))
    session.commit()
    response = client.get(path)
    assert response.status_code == 409 and response.json()["detail"]["code"] == "MANUSCRIPT_EMPTY"


def approved_chapter_plan(session, project, chapter_count):
    plan = persist_plan(session, project, {
        "framing": {"target_chapters": chapter_count},
        "chapters": [{"number": number} for number in range(1, chapter_count + 1)],
    })
    plan.status = StoryPlanStatus.APPROVED
    session.flush()
    return plan


def complete_book(session, writer_project, *, approve_all=True, chapter_count=12):
    project, actor, first_scene, _ = writer_project
    for sequence in range(2, chapter_count + 1):
        session.add(Scene(
            project_id=project.id, sequence=sequence,
            world_time=first_scene.world_time + timedelta(days=sequence - 1),
            location="hall", participants=[actor.id], facts=[], result={},
            summary=f"Synthetic scene {sequence}", intent="test chapter export",
            story_threads=[], status="OCCURRED", history_status="ACTIVE",
        ))
    NarrativeStructureService().sync(session, project.id, {
        "chapter_min_scenes": 1,
        "chapter_target_scenes": 1,
        "chapter_max_scenes": 1,
    })
    chapters = session.scalars(
        select(Chapter).where(Chapter.project_id == project.id, Chapter.active.is_(True)).order_by(Chapter.number),
    ).all()
    assert len(chapters) == chapter_count
    approved_chapter_plan(session, project, chapter_count)

    for index, chapter in enumerate(chapters):
        draft = render(session, chapter)
        WriterProjectionService().adopt(session, draft.id)
        assessment = QualityGateService().assess(
            session, chapter.id, {"config": {"require_critic": False}},
        )
        assert assessment.status.value == "PASS"
        if approve_all or index < len(chapters) - 1:
            QualityGateService().approve(session, assessment.id)
    return chapters


def test_complete_manuscript_rejects_missing_chapters(writer_project, session, monkeypatch):
    chapter, _ = adopted(session, writer_project)
    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    QualityGateService().approve(session, assessment.id)
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapter.project_id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MANUSCRIPT_INCOMPLETE"
    assert "The hall remains quiet." not in response.text


def test_complete_manuscript_rejects_unapproved_chapter(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project, approve_all=False)
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapters[0].project_id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MANUSCRIPT_INCOMPLETE"
    assert "12" in json.dumps(response.json()["detail"])



def test_complete_manuscript_rejects_stale_quality_assessment(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project)
    writer_project[0].autonomy_settings = {"quality_gate": {"min_overall_score": 99}}
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapters[0].project_id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    failures = response.json()["detail"]["chapters"]
    assert len(failures) == 12
    assert all("CURRENT_PASS_ASSESSMENT_STALE" in item["reasons"] for item in failures)
    assert "The hall remains quiet." not in response.text

def test_complete_manuscript_rejects_active_chapter_out_of_range(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project, chapter_count=3)
    project = writer_project[0]
    session.add(Chapter(project_id=project.id, number=13, active=True))
    # Isolate the range gate from the structure-fingerprint change caused by this extra row.
    monkeypatch.setattr(QualityAssessmentFreshnessChecker, "check", lambda self, *args, **kwargs: {"fresh": True})
    monkeypatch.setattr(QualityAssessmentAudit, "audit", lambda self, *args, **kwargs: None)
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{project.id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    failures = response.json()["detail"]["chapters"]
    assert failures == [{"chapter_number": 13, "reasons": ["CHAPTER_OUT_OF_RANGE"]}]


def test_complete_manuscript_rejects_changed_chapter_evidence(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project)
    chapters[-1].content = "合成测试中被篡改的正文。"
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapters[0].project_id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MANUSCRIPT_INCOMPLETE"
    failed_chapters = response.json()["detail"]["chapters"]
    assert len(failed_chapters) == 1
    assert failed_chapters[0]["chapter_number"] == 12
    assert "CURRENT_DRAFT_MISMATCH" in failed_chapters[0]["reasons"]


def test_complete_manuscript_rejects_volume_scope(writer_project, session, monkeypatch):
    chapter, _ = adopted(session, writer_project)
    volume = VolumeContract(
        project_id=chapter.project_id, volume_number=1,
        actual_chapter_start=1, actual_chapter_end=12,
    )
    session.add(volume)
    session.flush()
    client = client_for(session, monkeypatch)

    response = client.get(
        f"/projects/{chapter.project_id}/manuscript",
        params={"complete": True, "volume_id": volume.id},
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "MANUSCRIPT_COMPLETE_SCOPE_UNSUPPORTED"


def _author_guided_volume(session, project, contract, number, start, end, *, status, source_snapshot_id=None):
    volume = VolumeContract(
        project_id=project.id, book_contract_id=contract.id, volume_number=number,
        status=status, actual_chapter_start=start, actual_chapter_end=end,
        opening_state={"source_volume_snapshot_id": source_snapshot_id} if source_snapshot_id else {},
        sealed_at=datetime.utcnow() if status == VolumeContractStatus.SEALED else None,
    )
    session.add(volume)
    session.flush()
    if status == VolumeContractStatus.SEALED:
        snapshot = VolumeContinuitySnapshot(
            project_id=project.id, book_contract_id=contract.id, volume_id=volume.id,
            snapshot_version=1, summary=f"Synthetic volume {number} continuity",
            confirmed_facts=[], character_states={}, relationship_changes=[],
            timeline_end={"chapter_start": start, "chapter_end": end},
            location_states={}, item_states={}, active_threads=[],
            unresolved_foreshadowings=[], paid_off_foreshadowings=[],
            forbidden_future_reveals=[], next_volume_hooks=[],
            source_fingerprint=f"synthetic-volume-{number}",
        )
        session.add(snapshot)
        session.flush()
        volume.sealed_snapshot_id = snapshot.id
        from app.author_guided_volume import AuthorGuidedVolumeService
        snapshot.source_fingerprint = AuthorGuidedVolumeService.snapshot_source_fingerprint(volume, snapshot)
    window = ChapterPlanningWindow(
        project_id=project.id, volume_id=volume.id, start_chapter_number=start,
        end_chapter_number=end, actual_generated_count=end - start + 1,
        status=ChapterWindowStatus.COMPLETED,
    )
    session.add(window)
    session.flush()
    return volume, window


def test_complete_manuscript_rejects_open_author_guided_single_window(writer_project, session, monkeypatch):
    complete_book(session, writer_project, chapter_count=3)
    project = writer_project[0]
    plan = session.scalar(select(StoryPlan).where(StoryPlan.project_id == project.id))
    plan.generation_report = {"author_guided": True, "author_window_id": "synthetic-window-1"}
    contract = BookContract(project_id=project.id, status="ACTIVE", length_policy={"allow_auto_complete": True})
    session.add(contract)
    session.flush()
    volume, _window = _author_guided_volume(
        session, project, contract, 1, 1, 3, status=VolumeContractStatus.ACTIVE,
    )
    assert volume.actual_chapter_end == 3
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{project.id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MANUSCRIPT_INCOMPLETE"


def test_complete_manuscript_exports_completed_author_guided_windows_across_volumes(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project, chapter_count=6)
    project = writer_project[0]
    first_plan = session.scalar(select(StoryPlan).where(StoryPlan.project_id == project.id))
    first_plan.framing = {**first_plan.framing, "target_chapters": 3}
    first_plan.generation_report = {"author_guided": True, "author_window_id": "synthetic-window-1"}
    for task in session.scalars(select(StoryPlanChapter).where(
        StoryPlanChapter.plan_id == first_plan.id, StoryPlanChapter.number > 3,
    )).all():
        session.delete(task)
    contract = BookContract(project_id=project.id, status="COMPLETED", length_policy={"allow_auto_complete": True})
    session.add(contract)
    session.flush()
    first_volume, first_window = _author_guided_volume(
        session, project, contract, 1, 1, 3, status=VolumeContractStatus.SEALED,
    )
    second_volume, second_window = _author_guided_volume(
        session, project, contract, 2, 4, 6, status=VolumeContractStatus.ACTIVE,
        source_snapshot_id=first_volume.sealed_snapshot_id,
    )
    first_plan.generation_report = {"author_guided": True, "author_window_id": first_window.id}
    second_plan = persist_plan(session, project, {
        "framing": {"target_chapters": 3, "author_window_id": second_window.id},
        "chapters": [{"number": number, "volume_number": 2} for number in range(4, 7)],
    }, report={"author_guided": True, "author_window_id": second_window.id}, archive_latest=False)
    second_plan.status = StoryPlanStatus.APPROVED
    session.flush()
    second_tasks = {
        task.number: task for task in session.scalars(select(StoryPlanChapter).where(
            StoryPlanChapter.plan_id == second_plan.id,
        )).all()
    }
    for chapter in chapters[3:]:
        draft = session.get(ChapterWriterDraft, chapter.current_writer_draft_id)
        task = second_tasks[chapter.number]
        draft.source_manifest = {
            **draft.source_manifest,
            "planning_task": {
                "plan_id": second_plan.id,
                "chapter_plan_id": task.id,
            },
        }
    second_volume.target_closing_state = {"done": True}
    # This case isolates author-guided scope aggregation from the existing
    # independent freshness-audit coverage for changed project context.
    monkeypatch.setattr(QualityAssessmentFreshnessChecker, "check", lambda self, *args, **kwargs: {"fresh": True})
    monkeypatch.setattr(QualityAssessmentAudit, "audit", lambda self, *args, **kwargs: None)
    from app.author_guided_volume import AuthorGuidedVolumeService

    def current_approved_evidence(self, db, chapter):
        draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
        assessment = db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id)
        if not draft or not assessment:
            return None
        return {
            "assessment_id": assessment.id, "draft_id": draft.id,
            "content_fingerprint": draft.content_fingerprint,
            "planning_task": {}, "evidence": [],
        }

    monkeypatch.setattr(AuthorGuidedVolumeService, "_chapter_evidence", current_approved_evidence)
    monkeypatch.setattr(AuthorGuidedVolumeService, "_chapter_scenes_published", staticmethod(lambda db, chapter: True))
    monkeypatch.setattr(AuthorGuidedVolumeService, "_formal_world_matches_target", lambda self, db, volume: True)
    client = client_for(session, monkeypatch)

    proposal = client.get(f"/projects/{project.id}/volumes/{second_volume.id}/completion-proposal")
    assert proposal.status_code == 200 and proposal.json()["status"] == "PROPOSED", proposal.text
    confirmed = client.post(
        f"/projects/{project.id}/completion-proposals/{proposal.json()['id']}/confirm",
        json={"author_confirmed": True},
    )
    assert confirmed.status_code == 200 and confirmed.json()["book_completed"] is True, confirmed.text

    response = client.get(f"/projects/{project.id}/manuscript", params={"complete": True})

    assert response.status_code == 200, response.text
    assert response.headers["x-manuscript-chapters"] == "6"
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
    assert manifest["chapter_count"] == 6
    assert [item["chapter_number"] for item in manifest["chapters"]] == list(range(1, 7))


def test_phase07_delivery_package_reuses_complete_manuscript_gate(writer_project, session, monkeypatch):
    chapter, _ = adopted(session, writer_project)
    assessment = QualityGateService().assess(
        session, chapter.id, {"config": {"require_critic": False}},
    )
    QualityGateService().approve(session, assessment.id)
    client = client_for(session, monkeypatch)

    response = client.get(
        f"/projects/{chapter.project_id}/manuscript/delivery-package",
        params={"format": "md"},
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MANUSCRIPT_INCOMPLETE"
    assert "The hall remains quiet." not in response.text


def test_phase07_delivery_package_contains_hashed_safe_project_evidence(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project, chapter_count=3)
    project = writer_project[0]
    character = Character(
        project_id=project.id,
        name="Synthetic character",
        profile={
            "role": "test", "api_key": "BUNDLE-PRIVATE-KEY",
            "prompt": "BUNDLE-PRIVATE-PROMPT",
            "nested": {
                "accessToken": "BUNDLE-PRIVATE-TOKEN",
                "Authorization": "BUNDLE-PRIVATE-AUTHORIZATION",
                "pass" + "word": "BUNDLE-PRIVATE-PASSWORD",
            },
        },
    )
    trace = ExecutionTrace(
        project_id=project.id, stage="WRITER", status="SUCCEEDED",
        provider="synthetic", model="safe-model", latency_ms=2,
        reported_model="provider-model-v2",
        request_id="BUNDLE-PRIVATE-REQUEST-ID",
    )
    failed_trace = ExecutionTrace(
        project_id=project.id, stage="CRITIC", status="FAILED",
        provider="synthetic", model="safe-model", error_code="SYNTHETIC_TEST_FAILURE",
    )
    timeline_events = [
        TimelineEvent(
            project_id=project.id, event_type=TimelineEventType.SCENE_OCCURRED,
            source_type="SCENE", source_id="scene-time-valid", source_key="scene-time-valid",
            sequence=1, ordinal=1, world_time=datetime(2062, 9, 18, 10),
            origin=TimelineOrigin.LEGACY_BACKFILL, active=True,
            before_value=None, after_value=None, structured_payload={}, event_fingerprint="bundle-time-valid",
        ),
        TimelineEvent(
            project_id=project.id, event_type=TimelineEventType.STATE_CHANGE,
            source_type="SCENE", source_id="scene-time-missing", source_key="scene-time-missing",
            sequence=2, ordinal=1, world_time=None,
            origin=TimelineOrigin.LEGACY_BACKFILL, active=True,
            before_value=None, after_value=None, structured_payload={}, event_fingerprint="bundle-time-missing",
        ),
        TimelineEvent(
            project_id=project.id, event_type=TimelineEventType.STATE_CHANGE,
            source_type="SCENE", source_id="scene-time-inactive", source_key="scene-time-inactive",
            sequence=3, ordinal=1, world_time=None,
            origin=TimelineOrigin.LEGACY_BACKFILL, active=False,
            before_value=None, after_value=None, structured_payload={}, event_fingerprint="bundle-time-inactive",
        ),
        TimelineEvent(
            project_id=project.id, event_type=TimelineEventType.RETCON_APPLIED,
            source_type="RETCON_APPLICATION", source_id="retcon-time-not-applicable", source_key="retcon-time-not-applicable",
            sequence=None, ordinal=None, world_time=None, scene_id=None,
            origin=TimelineOrigin.RETCON, active=True,
            before_value=None, after_value=None, structured_payload={}, event_fingerprint="bundle-retcon-no-time",
        ),
        TimelineEvent(
            project_id=project.id, event_type=TimelineEventType.REPLAY_COMMITTED,
            source_type="REPLAY_SESSION", source_id="replay-time-not-applicable", source_key="replay-time-not-applicable",
            sequence=None, ordinal=None, world_time=None, scene_id=None,
            origin=TimelineOrigin.REPLAY_COMMIT, active=True,
            before_value=None, after_value=None, structured_payload={}, event_fingerprint="bundle-replay-no-time",
        ),
    ]
    session.add_all([character, trace, failed_trace, *timeline_events])
    session.flush()
    client = client_for(session, monkeypatch)

    response = client.get(
        f"/projects/{project.id}/manuscript/delivery-package",
        params={"format": "md"},
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/zip")
    with zipfile.ZipFile(io.BytesIO(response.content)) as package:
        names = set(package.namelist())
        assert {
            "manuscript/manuscript.md", "planning/approved-plan.json",
            "planning/chapter-summaries.json",
            "setting/story-bible.json", "continuity/timeline-and-foreshadowings.json",
            "chapters/version-history.json", "review/literary-quality-evidence.json",
            "reports/real-model-execution.json", "engineering/issues.json",
            "engineering/roadmap.json",
            "manifest.json",
        } <= names
        manifest = json.loads(package.read("manifest.json"))
        assert manifest["consistency"] == "independent_api_reads"
        assert manifest["chapter_count"] == len(chapters)
        assert manifest["manuscript_quality_gate"] == "PASSED_CURRENT_ASSESSMENT_FOR_ALL_SELECTED_CHAPTERS"
        assert manifest["files"]["engineering/issues.json"]["status"] == "AVAILABLE"
        assert manifest["files"]["engineering/roadmap.json"]["status"] == "UNAVAILABLE"
        assert "engineering/roadmap.json" in manifest["missing_files"]
        for name, details in manifest["files"].items():
            assert hashlib.sha256(package.read(name)).hexdigest() == details["sha256"]
        summaries = json.loads(package.read("planning/chapter-summaries.json"))
        assert len(summaries["chapters"]) == len(chapters)
        literary = json.loads(package.read("review/literary-quality-evidence.json"))
        assert len(literary["assessments"]) == len(chapters)
        assert {item["freshness"] for item in literary["assessments"]} == {"VERIFIED_CURRENT_PASS"}
        continuity = json.loads(package.read("continuity/timeline-and-foreshadowings.json"))
        model_execution = json.loads(package.read("reports/real-model-execution.json"))
        final_acceptance = json.loads(package.read("reports/final-acceptance.json"))
        engineering_issues = json.loads(package.read("engineering/issues.json"))
        engineering_roadmap = json.loads(package.read("engineering/roadmap.json"))
        writer_trace = next(item for item in model_execution["recent_traces"] if item["provider"] == "synthetic")
        assert writer_trace["model"] == "safe-model"
        assert writer_trace["reported_model"] == "provider-model-v2"
        assert "request_id" not in writer_trace
        assert final_acceptance["REAL_MODEL_STATUS"]["status"] == "UNVERIFIED"
        assert final_acceptance["REAL_MODEL_STATUS"]["evidence"]["execution_trace_summary_proves_real_model_identity_or_content_provenance"] is False
        assert engineering_issues["failure_code_counts"] == {"SYNTHETIC_TEST_FAILURE": 1}
        assert engineering_issues["trace_count"] >= 2
        assert engineering_roadmap["status"] == "UNAVAILABLE"
        assert engineering_roadmap["reason"] == "NO_REVIEWED_ROADMAP_SOURCE"
        assert continuity["timeline_world_time_coverage"] == {
            "status": "INCOMPLETE",
            "scope": "active_scene_timeline_events",
            "count_unit": "scene_timeline_ledger_events",
            "active_scene_timeline_event_count": 2,
            "active_non_scene_event_count": 2,
            "events_with_world_time": 1,
            "events_missing_world_time": 1,
            "coverage_percent": 50,
            "semantics": "仅统计 active=true 且类型为 SCENE_OCCURRED 或 STATE_CHANGE 的场景时间线事件；RETCON_APPLIED、REPLAY_COMMITTED 等其他活动账本事件单列且不适用世界时间。此字段覆盖不代表场景数量、时间顺序或整书连续性验收通过。",
        }
        assert len(continuity["timeline"]) == 5
        assert sum(item["active"] is True for item in continuity["timeline"]) == 4
        assert sum(item["active"] is False for item in continuity["timeline"]) == 1
        combined = b"\n".join(package.read(name) for name in names)
        assert b"BUNDLE-PRIVATE-KEY" not in combined
        assert b"BUNDLE-PRIVATE-PROMPT" not in combined
        assert b"BUNDLE-PRIVATE-TOKEN" not in combined
        assert b"BUNDLE-PRIVATE-AUTHORIZATION" not in combined
        assert b"BUNDLE-PRIVATE-PASSWORD" not in combined
        assert b"BUNDLE-PRIVATE-REQUEST-ID" not in combined


def test_delivery_package_time_coverage_is_unverifiable_without_active_events(writer_project, session):
    from app.routes.manuscript import _continuity_export

    project = writer_project[0]
    session.add(TimelineEvent(
        project_id=project.id, event_type=TimelineEventType.STATE_CHANGE,
        source_type="SCENE", source_id="inactive-only", source_key="inactive-only",
        sequence=1, ordinal=1, world_time=None,
        origin=TimelineOrigin.LEGACY_BACKFILL, active=False,
        before_value=None, after_value=None, structured_payload={}, event_fingerprint="inactive-only-fingerprint",
    ))
    session.add(TimelineEvent(
        project_id=project.id, event_type=TimelineEventType.RETCON_APPLIED,
        source_type="RETCON_APPLICATION", source_id="active-unlinked", source_key="active-unlinked",
        sequence=None, ordinal=None, world_time=None, scene_id=None,
        origin=TimelineOrigin.RETCON, active=True,
        before_value=None, after_value=None, structured_payload={}, event_fingerprint="active-unlinked-fingerprint",
    ))
    session.flush()

    continuity = _continuity_export(session, project.id)

    assert continuity["timeline_world_time_coverage"] == {
        "status": "UNVERIFIABLE",
        "scope": "active_scene_timeline_events",
        "count_unit": "scene_timeline_ledger_events",
        "active_scene_timeline_event_count": 0,
        "active_non_scene_event_count": 1,
        "events_with_world_time": 0,
        "events_missing_world_time": 0,
        "coverage_percent": None,
        "semantics": "仅统计 active=true 且类型为 SCENE_OCCURRED 或 STATE_CHANGE 的场景时间线事件；RETCON_APPLIED、REPLAY_COMMITTED 等其他活动账本事件单列且不适用世界时间。此字段覆盖不代表场景数量、时间顺序或整书连续性验收通过。",
    }
    assert len(continuity["timeline"]) == 2


def test_complete_manuscript_exports_txt_and_markdown_archives_with_hash_manifest(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project)
    client = client_for(session, monkeypatch)

    for export_format in ("txt", "md"):
        response = client.get(
            f"/projects/{chapters[0].project_id}/manuscript",
            params={"complete": True, "format": export_format},
        )

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/zip")
        assert response.headers["x-manuscript-chapters"] == "12"
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            assert set(archive.namelist()) == {f"manuscript.{export_format}", "manifest.json"}
            manuscript_bytes = archive.read(f"manuscript.{export_format}")
            manifest = json.loads(archive.read("manifest.json"))
        assert manifest["manifest_version"] == 1
        assert manifest["chapter_count"] == 12
        assert manifest["format"] == export_format
        assert manifest["manuscript_sha256"] == hashlib.sha256(manuscript_bytes).hexdigest()
        assert [item["chapter_number"] for item in manifest["chapters"]] == list(range(1, 13))
        assert len({item["chapter_id"] for item in manifest["chapters"]}) == 12
        assert len({item["draft_id"] for item in manifest["chapters"]}) == 12
        assert len({item["assessment_id"] for item in manifest["chapters"]}) == 12
        assert [item["draft_id"] for item in manifest["chapters"]] == [chapter.current_writer_draft_id for chapter in chapters]
        assert [item["assessment_id"] for item in manifest["chapters"]] == [chapter.current_quality_assessment_id for chapter in chapters]
        for chapter, item in zip(chapters, manifest["chapters"], strict=True):
            expected = hashlib.sha256(chapter.content.strip().encode("utf-8")).hexdigest()
            assert item["sha256"] == expected
            assert chapter.content.strip().encode("utf-8") in manuscript_bytes


@pytest.mark.parametrize("requested_format", ["md", "txt"])
def test_phase07_delivery_package_contains_both_manuscript_formats_from_same_approved_chapters(
    writer_project, session, monkeypatch, requested_format,
):
    chapters = complete_book(session, writer_project)
    project_id = chapters[0].project_id
    client = client_for(session, monkeypatch)

    response = client.get(
        f"/projects/{project_id}/manuscript/delivery-package",
        params={"format": requested_format},
    )

    assert response.status_code == 200, response.text
    with zipfile.ZipFile(io.BytesIO(response.content)) as package:
        markdown_path = "manuscript/manuscript.md"
        text_path = "manuscript/manuscript.txt"
        names = set(package.namelist())
        assert {markdown_path, text_path, "reports/final-acceptance.json", "manifest.json"} <= names
        markdown_bytes = package.read(markdown_path)
        text_bytes = package.read(text_path)
        acceptance = json.loads(package.read("reports/final-acceptance.json"))
        manifest = json.loads(package.read("manifest.json"))

    assert manifest["manuscript_format"] == requested_format
    assert manifest["chapter_count"] == 12
    source_chapters = manifest["source_manuscript_manifest"]["chapters"]
    assert [item["chapter_number"] for item in source_chapters] == list(range(1, 13))
    assert [item["chapter_id"] for item in source_chapters] == [chapter.id for chapter in chapters]
    assert [item["draft_id"] for item in source_chapters] == [chapter.current_writer_draft_id for chapter in chapters]
    assert [item["assessment_id"] for item in source_chapters] == [chapter.current_quality_assessment_id for chapter in chapters]

    status_names = {
        "ENGINEERING_STATUS", "REAL_MODEL_STATUS", "NOVEL_COMPLETION_STATUS",
        "NARRATIVE_CONSISTENCY_STATUS", "LITERARY_QUALITY_STATUS", "EXPORT_STATUS",
    }
    assert status_names <= acceptance.keys()
    for name in status_names:
        assert isinstance(acceptance[name].get("status"), str), name
        assert isinstance(acceptance[name].get("evidence"), dict), name
        assert "pending" in acceptance[name] or "reason" in acceptance[name], name
    assert acceptance["ENGINEERING_STATUS"]["status"] == "PARTIAL"
    assert acceptance["REAL_MODEL_STATUS"]["status"] == "UNVERIFIED"
    assert acceptance["REAL_MODEL_STATUS"]["evidence"]["execution_trace_summary_proves_real_model_identity_or_content_provenance"] is False
    assert acceptance["NOVEL_COMPLETION_STATUS"]["status"] == "PARTIAL"
    novel_evidence = acceptance["NOVEL_COMPLETION_STATUS"]["evidence"]
    assert novel_evidence["exported_chapter_count"] == 12
    assert novel_evidence["total_stored_word_count"] == sum(chapter.word_count for chapter in chapters)
    assert novel_evidence["draft_threshold_met"] is (
        len(chapters) == 12 and sum(chapter.word_count for chapter in chapters) >= 30000
    )
    assert "RECORDED_LITERARY_REVISION_EVIDENCE_MISSING" in acceptance["NOVEL_COMPLETION_STATUS"]["pending"]
    assert acceptance["NARRATIVE_CONSISTENCY_STATUS"]["status"] == "PARTIAL"
    assert acceptance["LITERARY_QUALITY_STATUS"]["status"] == "PARTIAL"
    assert acceptance["EXPORT_STATUS"]["status"] == "PARTIAL"

    files = manifest["files"]
    for path, content in ((markdown_path, markdown_bytes), (text_path, text_bytes)):
        assert files[path]["status"] == "AVAILABLE"
        assert files[path]["sha256"] == hashlib.sha256(content).hexdigest()
        assert files[path]["source_fingerprint"]
        for chapter in chapters:
            assert chapter.content.strip().encode("utf-8") in content


@pytest.mark.parametrize("chapter_count", [3, 13])
def test_complete_manuscript_exports_non_twelve_chapter_approved_plan(writer_project, session, monkeypatch, chapter_count):
    chapters = complete_book(session, writer_project, chapter_count=chapter_count)
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapters[0].project_id}/manuscript", params={"complete": True})

    assert response.status_code == 200
    assert response.headers["x-manuscript-chapters"] == str(chapter_count)
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
    assert manifest["chapter_count"] == chapter_count
    assert [item["chapter_number"] for item in manifest["chapters"]] == list(range(1, chapter_count + 1))


def test_complete_manuscript_blocks_missing_approved_plan_chapter(writer_project, session, monkeypatch):
    chapters = complete_book(session, writer_project, chapter_count=13)
    missing_tasks = session.scalars(select(StoryPlanChapter).where(
        StoryPlanChapter.project_id == chapters[0].project_id,
        StoryPlanChapter.number > 10,
    )).all()
    for task in missing_tasks:
        session.delete(task)
    session.flush()
    # Keep this regression focused on the missing plan tasks after otherwise valid chapter approvals.
    monkeypatch.setattr(QualityAssessmentFreshnessChecker, "check", lambda self, *args, **kwargs: {"fresh": True})
    monkeypatch.setattr(QualityAssessmentAudit, "audit", lambda self, *args, **kwargs: None)
    client = client_for(session, monkeypatch)

    response = client.get(f"/projects/{chapters[0].project_id}/manuscript", params={"complete": True})

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "MANUSCRIPT_INCOMPLETE"
    assert detail["chapters"] == [
        {"chapter_number": number, "reasons": ["PLAN_CHAPTER_MISSING"]}
        for number in (11, 12, 13)
    ]


def test_old_approved_version_can_be_restored_as_new_draft_and_reaudited(writer_project, session):
    chapter, original = adopted(session, writer_project)
    original_assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    QualityGateService().approve(session, original_assessment.id)

    first_edit = AuthorDraftService().save(
        session, chapter.id,
        edit_request(original, content="第一版人工修改留下的回声。", client_request_id="first-edit"),
    )
    current = AuthorDraftService().save(
        session, chapter.id,
        edit_request(first_edit, expected_current_draft_id=first_edit.id,
                     content="第二版人工修改覆盖了原来的收束。", client_request_id="second-edit"),
    )
    assert current.id == chapter.current_writer_draft_id
    assert first_edit.status.value == "SUPERSEDED"
    assert chapter.current_quality_assessment_id is None

    # Restoring v2 saves its text as v4 and leaves v1/v2/v3 immutable history.
    restored = AuthorDraftService().save(
        session, chapter.id,
        edit_request(first_edit, expected_current_draft_id=current.id,
                     content=first_edit.content, client_request_id="restore-edit-v2"),
    )
    assert restored.version == 4
    assert restored.origin.value == "AUTHOR_EDIT"
    assert WriterContextFingerprintBuilder.component_metadata_key in restored.source_manifest
    assert restored.parent_draft_id == first_edit.id
    assert restored.content == first_edit.content == "第一版人工修改留下的回声。"
    assert restored.status.value == "ADOPTED"
    assert chapter.content == first_edit.content
    assert original.status.value == "SUPERSEDED"
    assert first_edit.status.value == "SUPERSEDED"
    assert current.status.value == "SUPERSEDED"
    assert chapter.quality_status == "STALE"

    assessment = QualityGateService().assess(session, chapter.id, {"config": {"require_critic": False}})
    assert assessment.status.value == "PASS"
    assert assessment.writer_draft_id == restored.id
    assert assessment.content_fingerprint == restored.content_fingerprint
    QualityGateService().approve(session, assessment.id)
    assert chapter.current_quality_assessment_id == assessment.id
    assert chapter.status == "QUALITY_APPROVED"


def test_restore_historical_version_through_api_creates_new_immutable_revisions(writer_project, session, monkeypatch):
    chapter, original = adopted(session, writer_project)
    first = AuthorDraftService().save(
        session, chapter.id,
        edit_request(original, content="旧版里保存的尾声。", client_request_id="api-first-edit"),
    )
    current = AuthorDraftService().save(
        session, chapter.id,
        edit_request(first, expected_current_draft_id=first.id,
                     content="当前版后来改写了尾声。", client_request_id="api-second-edit"),
    )
    session.commit()
    client = client_for(session, monkeypatch)
    path = f"/projects/{chapter.project_id}/chapters/{chapter.id}/writer/edit"
    payload = {
        "base_draft_id": first.id,
        "expected_current_draft_id": current.id,
        "content": first.content,
        "client_request_id": "api-restore-v2",
    }

    restored = client.post(path, json=payload)
    assert restored.status_code == 201, restored.text
    body = restored.json()
    assert body["origin"] == "AUTHOR_EDIT"
    assert body["parent_draft_id"] == first.id
    assert body["version"] == 4
    assert body["content"] == "旧版里保存的尾声。"
    assert body["status"] == "ADOPTED"

    repeated = client.post(path, json=payload)
    assert repeated.status_code == 201 and repeated.json()["id"] == body["id"]
    stale = client.post(path, json={**payload, "expected_current_draft_id": current.id, "client_request_id": "api-stale-tab"})
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "AUTHOR_EDIT_CONFLICT"
    with session.bind.connect() as connection:
        assert connection.scalar(select(func.count()).select_from(ChapterWriterDraft.__table__)) == 4


def test_restore_historical_version_rejects_sealed_chapter(writer_project, session):
    project, _, _, chapter = writer_project
    chapter, original = adopted(session, writer_project)
    older = AuthorDraftService().save(session, chapter.id, edit_request(original, content="历史版本正文。", client_request_id="sealed-history-edit"))
    current = AuthorDraftService().save(session, chapter.id, edit_request(older, expected_current_draft_id=older.id, content="当前正文。", client_request_id="sealed-current-edit"))
    session.add(VolumeContract(project_id=project.id, volume_number=1, status=VolumeContractStatus.SEALED, actual_chapter_start=1, actual_chapter_end=1))
    session.flush()
    with pytest.raises(WriterDomainError, match="VOLUME_SEALED"):
        AuthorDraftService().save(session, chapter.id, edit_request(older, expected_current_draft_id=current.id, content=older.content, client_request_id="sealed-restore"))
    assert chapter.current_writer_draft_id == current.id and chapter.content == "当前正文。"
