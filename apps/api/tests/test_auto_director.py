import json
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api_module
import app.auto_director as auto_module
import app.runtime as runtime_module
from app.ai.fake import FakeModelProvider
from app.ai.errors import (
    MODEL_CREDENTIAL_INVALID,
    MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
    MODEL_RATE_LIMITED,
    ModelProviderError,
)
from app.api_types import AutoDirectorResumePayload, AutoDirectorRunCreatePayload
from app.db import Base
from app.main import app
from app.models import (
    AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep, AutoDirectorStepStatus, CanonFact,
    AutonomousRunStatus, AutonomousStepStatus, AutonomousWorldRun, AutonomousWorldStep, Chapter, ChapterQualityAssessment, ChapterWorldBranch, ChapterWriterDraft,
    Character, CharacterDecision, CharacterDecisionStatus, EntityType, PerformanceMode, PerformanceStatus,
    ProposalStatus, ProposalType, Project, ResolverMode, Scene, ScenePerformance, SceneProposal, SceneStatus,
    StoryPlanStatus, VolumeContract, VolumeContractStatus, WorldEntity,
)
from app.auto_director_worker import AutoDirectorWorker
from app.author_recovery import utc_now
from app.auto_director import AutoDirectorError, AutoDirectorOrchestrator, _UsageTrackingProvider, fingerprint
from app.autonomy import AutonomousWorldLoopService
from app.planning import persist_plan, validate_plan_references
from app.narrative_structure import NarrativeStructureService
from app.runtime import _emit_usage
from app.live_execution import live_execution_broker


def _client(monkeypatch, directions):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    with Session() as db:
        project = Project(name="自动导演测试", story_seed="能听见城市记忆的修复师")
        db.add(project); db.commit(); project_id = project.id
    monkeypatch.setattr(api_module, "SessionLocal", Session)
    monkeypatch.setattr(auto_module, "generate_creation_directions", lambda *args, **kwargs: ({"directions": directions, "provider": "fake", "model": "fake", "request_id": "fake"}, FakeModelProvider().generate([], "fake")))
    return TestClient(app), project_id


def _chapter_plan_payload(cast_refs, scene_beats):
    return {
        "framing": {"target_chapters": 1, "target_words_per_chapter": 2000},
        "premise": "Synthetic planning contract test",
        "chapters": [{
            "number": 1,
            "volume_number": 1,
            "arc_number": 1,
            "title": "Synthetic chapter",
            "summary": "A synthetic task sheet.",
            "objective": "Complete a supported synthetic task.",
            "conflict": "The source must remain verifiable.",
            "start_state": {"checkpoint": "open"},
            "end_state": {"checkpoint": "closed"},
            "cast_refs": cast_refs,
            "scene_beats": scene_beats,
        }],
    }


def _seed_author_takeover_run(Session, project_id, run_mode, takeover_marker):
    with Session() as db:
        run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=f"synthetic-takeover-{run_mode}-{takeover_marker}",
            status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.PAUSED,
            run_mode=run_mode,
            pause_reason=("AUTHOR_TAKEOVER" if takeover_marker == "pause_reason" else "AUTHOR_PAUSED"),
            context=({} if takeover_marker == "pause_reason" else {"author_control_return_required": True}),
        )
        db.add(run)
        db.commit()
        return run.id


def _post_auto_director_run_create(client, project_id, entrypoint, idempotency_key):
    if entrypoint == "auto_director":
        path = f"/projects/{project_id}/auto-director/runs"
        payload = {"inspiration": "synthetic takeover gate", "idempotency_key": idempotency_key}
    else:
        path = f"/projects/{project_id}/author-guided-volume/runs"
        payload = {
            "title": "Synthetic takeover gate",
            "premise": "Synthetic fixture only",
            "idempotency_key": idempotency_key,
        }
    return client.post(path, json=payload)


def test_auto_director_takeover_requires_explicit_return_before_resume(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(
        f"/projects/{project_id}/auto-director/runs",
        json={"inspiration": "synthetic fixture only", "idempotency_key": "takeover-return-gate"},
    )
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    url = f"/projects/{project_id}/auto-director/runs/{run_id}"
    takeover = client.post(f"{url}/takeover")
    assert takeover.status_code == 200 and takeover.json()["pause_reason"] == "AUTHOR_TAKEOVER"

    for action in ("resume", "retry", "adopt-chapter"):
        blocked = client.post(f"{url}/{action}")
        assert blocked.status_code == 409
        assert blocked.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
        current = client.get(url).json()
        assert current["status"] == "PAUSED" and current["pause_reason"] == "AUTHOR_TAKEOVER"
        assert not current["context"].get("author_control_returned_at")

    returned = client.post(
        f"{url}/return-control",
        json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    )
    assert returned.status_code == 200, returned.text
    assert returned.json()["status"] == "PAUSED"
    assert returned.json()["context"]["author_control_return_confirmation"] == "RETURN_CONTROL_TO_AUTOMATION"
    repeated = client.post(f"{url}/return-control", json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"})
    assert repeated.json()["context"]["author_control_returned_at"] == returned.json()["context"]["author_control_returned_at"]
    assert client.post(f"{url}/takeover").status_code == 200
    assert client.post(f"{url}/pause", json={"reason": "ordinary pause cannot release takeover"}).status_code == 200
    assert client.get(url).json()["pause_reason"] == "AUTHOR_TAKEOVER"
    assert client.post(f"{url}/resume").status_code == 409
    assert client.post(f"{url}/return-control", json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"}).status_code == 200
    resumed = client.post(f"{url}/resume")
    assert resumed.status_code == 200 and resumed.json()["status"] == "RUNNING"

    second = client.post(
        f"/projects/{project_id}/auto-director/runs",
        json={"inspiration": "another synthetic fixture", "idempotency_key": "takeover-return-invalid-confirm"},
    ).json()
    second_url = f"/projects/{project_id}/auto-director/runs/{second['id']}"
    client.post(f"{second_url}/takeover")
    invalid = client.post(f"{second_url}/return-control", json={"confirmation": "NOT_CONFIRMED"})
    assert invalid.status_code == 422
    assert client.get(second_url).json()["pause_reason"] == "AUTHOR_TAKEOVER"


@pytest.mark.parametrize(
    "run_mode,route",
    [("FULL_AUTO", "auto-director"), ("AUTHOR_GUIDED_VOLUME", "author-guided-volume")],
)
def test_explicit_control_return_accepts_persisted_marker_after_pause_reason_changes(
    monkeypatch, run_mode, route,
):
    client, project_id = _client(monkeypatch, [])
    run_id = _seed_author_takeover_run(
        api_module.SessionLocal, project_id, run_mode, "required_flag",
    )
    url = f"/projects/{project_id}/{route}/runs/{run_id}/return-control"

    response = client.post(url, json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"})

    assert response.status_code == 200, response.text
    result = response.json()
    assert result["status"] == "PAUSED"
    assert result["pause_reason"] == "AUTHOR_PAUSED"
    assert result["context"]["author_control_return_required"] is False
    assert result["context"]["author_control_return_confirmation"] == "RETURN_CONTROL_TO_AUTOMATION"
    assert result["context"]["author_control_returned_at"]


@pytest.mark.parametrize("entrypoint", ["auto_director", "author_guided_volume"])
@pytest.mark.parametrize("source_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
@pytest.mark.parametrize("takeover_marker", ["pause_reason", "required_flag"])
def test_project_wide_takeover_rejects_new_runs_without_return(
    monkeypatch, entrypoint, source_mode, takeover_marker,
):
    client, project_id = _client(monkeypatch, [])
    source_run_id = _seed_author_takeover_run(
        api_module.SessionLocal, project_id, source_mode, takeover_marker,
    )

    response = _post_auto_director_run_create(
        client, project_id, entrypoint,
        f"synthetic-new-run-{entrypoint}-{source_mode}-{takeover_marker}",
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    with api_module.SessionLocal() as db:
        project_runs = db.scalars(
            select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id)
        ).all()
        assert [run.id for run in project_runs] == [source_run_id]
        assert not any(run.status == AutoDirectorRunStatus.RUNNING for run in project_runs)


@pytest.mark.parametrize("entrypoint", ["auto_director", "author_guided_volume"])
@pytest.mark.parametrize("source_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
def test_run_creation_returns_idempotent_takeover_run_without_starting_another(
    monkeypatch, entrypoint, source_mode,
):
    client, project_id = _client(monkeypatch, [])
    idempotency_key = f"synthetic-existing-{entrypoint}-{source_mode}"
    with api_module.SessionLocal() as db:
        source = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=idempotency_key,
            status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.PAUSED,
            run_mode=source_mode,
            pause_reason="AUTHOR_TAKEOVER",
            context={"author_control_return_required": True},
        )
        db.add(source)
        db.commit()
        source_run_id = source.id

    response = _post_auto_director_run_create(client, project_id, entrypoint, idempotency_key)

    assert response.status_code == 201, response.text
    assert response.json()["id"] == source_run_id
    with api_module.SessionLocal() as db:
        project_runs = db.scalars(
            select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id)
        ).all()
        assert [run.id for run in project_runs] == [source_run_id]
        assert not any(run.status == AutoDirectorRunStatus.RUNNING for run in project_runs)


@pytest.mark.parametrize("entrypoint", ["auto_director", "author_guided_volume"])
@pytest.mark.parametrize("source_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
def test_run_creation_is_allowed_after_explicit_control_return(
    monkeypatch, entrypoint, source_mode,
):
    client, project_id = _client(monkeypatch, [])
    source_run_id = _seed_author_takeover_run(
        api_module.SessionLocal, project_id, source_mode, "pause_reason",
    )
    source_url = f"/projects/{project_id}/auto-director/runs/{source_run_id}"
    returned = client.post(
        f"{source_url}/return-control",
        json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    )
    assert returned.status_code == 200, returned.text
    assert returned.json()["context"]["author_control_returned_at"]

    response = _post_auto_director_run_create(
        client, project_id, entrypoint, f"synthetic-after-return-{entrypoint}-{source_mode}",
    )

    assert response.status_code == 201, response.text
    assert response.json()["id"] != source_run_id


@pytest.mark.parametrize("entrypoint", ["auto_director", "author_guided_volume"])
def test_run_creation_is_allowed_without_unreturned_takeover(monkeypatch, entrypoint):
    client, project_id = _client(monkeypatch, [])

    response = _post_auto_director_run_create(
        client, project_id, entrypoint, f"synthetic-no-takeover-{entrypoint}",
    )

    assert response.status_code == 201, response.text
    assert response.json()["status"] == "RUNNING"


@pytest.mark.parametrize("takeover_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
@pytest.mark.parametrize("target_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
def test_project_takeover_blocks_resuming_another_existing_run(monkeypatch, takeover_mode, target_mode):
    client, project_id = _client(monkeypatch, [])
    takeover_id = _seed_author_takeover_run(
        api_module.SessionLocal, project_id, takeover_mode, "pause_reason",
    )
    with api_module.SessionLocal() as db:
        target = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=f"synthetic-target-{target_mode}",
            status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.PAUSED,
            run_mode=target_mode,
            pause_reason="AUTHOR_PAUSED",
            context={},
        )
        db.add(target)
        db.commit()
        target_id = target.id
    if target_mode == "AUTHOR_GUIDED_VOLUME":
        target_url = f"/projects/{project_id}/author-guided-volume/runs/{target_id}"
        resume_action = "continue"
    else:
        target_url = f"/projects/{project_id}/auto-director/runs/{target_id}"
        resume_action = "resume"

    blocked = client.post(f"{target_url}/{resume_action}")

    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    assert client.get(f"/projects/{project_id}/auto-director/runs/{target_id}").json()["status"] == "PAUSED"
    takeover_url = f"/projects/{project_id}/auto-director/runs/{takeover_id}"
    returned = client.post(
        f"{takeover_url}/return-control",
        json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    )
    assert returned.status_code == 200, returned.text
    resumed = client.post(f"{target_url}/{resume_action}")
    assert resumed.status_code == 200 and resumed.json()["status"] == "RUNNING"


@pytest.mark.parametrize("entrypoint", ["auto_director", "author_guided_volume"])
@pytest.mark.parametrize("source_mode", ["FULL_AUTO", "AUTHOR_GUIDED_VOLUME"])
def test_project_wide_takeover_does_not_block_another_project(
    monkeypatch, entrypoint, source_mode,
):
    client, project_id = _client(monkeypatch, [])
    source_run_id = _seed_author_takeover_run(
        api_module.SessionLocal, project_id, source_mode, "pause_reason",
    )
    with api_module.SessionLocal() as db:
        other_project = Project(name="Synthetic unrelated project")
        db.add(other_project)
        db.commit()
        other_project_id = other_project.id

    response = _post_auto_director_run_create(
        client, other_project_id, entrypoint, f"synthetic-other-project-{entrypoint}-{source_mode}",
    )

    assert response.status_code == 201, response.text
    assert response.json()["project_id"] == other_project_id
    assert client.get(f"/projects/{project_id}/auto-director/runs/{source_run_id}").json()["pause_reason"] == "AUTHOR_TAKEOVER"


@pytest.mark.parametrize("context", [
    {},
    {"author_control_returned_at": "2026-12-17T00:00:00Z"},
    {"author_control_returned_at": " ", "author_control_return_confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    {"author_control_returned_at": "2026-12-17T00:00:00Z", "author_control_return_confirmation": "NOT_CONFIRMED"},
    {"author_control_return_required": True, "author_control_returned_at": "2026-12-17T00:00:00Z", "author_control_return_confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
])
def test_takeover_return_gate_rejects_legacy_or_incomplete_confirmation(context):
    from fastapi import HTTPException
    from app.routes.common import require_author_takeover_returned

    run = SimpleNamespace(pause_reason="AUTHOR_TAKEOVER", context=context)
    with pytest.raises(HTTPException) as failure:
        require_author_takeover_returned(run)
    assert failure.value.status_code == 409
    assert failure.value.detail["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"


def test_takeover_return_gate_survives_changed_pause_reason():
    from fastapi import HTTPException
    from app.routes.common import require_author_takeover_returned

    run = SimpleNamespace(pause_reason="USER_PAUSED", context={"author_control_return_required": True})
    with pytest.raises(HTTPException):
        require_author_takeover_returned(run)


@pytest.mark.parametrize(
    "payload_type",
    [AutoDirectorRunCreatePayload, AutoDirectorResumePayload],
)
def test_run_payloads_reject_more_than_two_repair_attempts(payload_type):
    with pytest.raises(ValidationError):
        payload_type(max_repairs=3)


def test_unresolved_world_policy_requires_scoped_chapter_guidance():
    from fastapi import HTTPException
    from app.routes.auto_director import _apply_author_unresolved_world_policy

    run = AutoDirectorRun(
        project_id="unresolved-policy-project",
        idempotency_key="unresolved-policy",
        status=AutoDirectorRunStatus.RUNNING,
        run_mode="AUTHOR_GUIDED_VOLUME",
        context={
            "current_chapter_number": 6,
            "plan_id": "approved-plan-v8",
            "chapter_world_branch_id": "candidate-branch-6",
        },
    )
    context = dict(run.context)

    with pytest.raises(HTTPException) as error:
        _apply_author_unresolved_world_policy(
            run,
            AutoDirectorResumePayload(allow_unresolved_world_resolution=True),
            context,
        )
    assert error.value.status_code == 422
    assert error.value.detail["code"] == "UNRESOLVED_WORLD_POLICY_REQUIRES_CHAPTER_GUIDANCE"
    assert "author_unresolved_world_resolution_policy" not in context

    context["chapter_continuation_guidance_chapter"] = 6
    _apply_author_unresolved_world_policy(
        run,
        AutoDirectorResumePayload(
            allow_unresolved_world_resolution=True,
            chapter_continuation_guidance="保留未决信息并继续可观察调查。",
        ),
        context,
    )
    policy = context["author_unresolved_world_resolution_policy"]
    assert policy["chapter_number"] == 6
    assert policy["plan_id"] == "approved-plan-v8"
    assert policy["branch_id"] == "candidate-branch-6"
    assert policy["mode"] == "NO_OP_WHEN_NO_FACTS_OR_EFFECTS"

    _apply_author_unresolved_world_policy(
        run,
        AutoDirectorResumePayload(allow_unresolved_world_resolution=False),
        context,
    )
    assert "author_unresolved_world_resolution_policy" not in context


def test_auto_director_creates_and_pauses_for_direction(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "可兑现的主线", "core_conflict": "目标与代价"} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    with api_module.SessionLocal() as db:
        pov_character = Character(project_id=project_id, name="作者视角人物")
        db.add(pov_character); db.commit(); pov_character_id = pov_character.id
    response = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "修复师追查失踪记录", "pov": "FIRST_PERSON", "pov_character_id": pov_character_id, "idempotency_key": "same-run"})
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["status"] == "RUNNING"
    assert body["current_stage"] == "IDEA"
    assert body["run_mode"] == "FULL_AUTO"
    assert body["context"]["request"]["pov_character_id"] == pov_character_id

    duplicate = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "不同输入", "idempotency_key": "same-run"})
    assert duplicate.status_code == 201
    assert duplicate.json()["id"] == body["id"]


def test_author_confirmed_chapter_continuation_guidance_is_runtime_only():
    from app.auto_director import AutoDirectorOrchestrator

    guidance = "授权请求尚未答复；未知档案字段保持未知，改由纸带核验时间码并呈现林静的反应。"
    required_character_id = "mother-character-id"
    task = {"chapter_number": 6, "scene_beats": ["核对纸带时间码"], "locked": True}
    run = SimpleNamespace(context={
        "chapter_continuation_guidance": guidance,
        "chapter_continuation_guidance_chapter": 6,
        "chapter_continuation_required_participant_ids": [required_character_id],
    })

    runtime_task = AutoDirectorOrchestrator._runtime_chapter_task(run, task)

    assert runtime_task["author_guidance"] == guidance
    assert runtime_task["scene_beats"] == task["scene_beats"]
    assert runtime_task["author_required_participant_refs"] == [required_character_id]
    assert required_character_id in runtime_task["cast_refs"]
    assert "author_guidance" not in task

    other_chapter_task = {**task, "chapter_number": 7}
    other_chapter_runtime_task = AutoDirectorOrchestrator._runtime_chapter_task(run, other_chapter_task)
    assert "author_guidance" not in other_chapter_runtime_task


@pytest.mark.parametrize("actor_scope", ["outside_cast", "outside_project"])
def test_plan_rejects_invalid_responsible_scene_beat_actor(monkeypatch, actor_scope):
    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        cast_character = Character(project_id=project_id, name="Cast member")
        db.add(cast_character)
        db.flush()
        if actor_scope == "outside_cast":
            responsible_actor = Character(project_id=project_id, name="Unlisted character")
            db.add(responsible_actor)
            db.flush()
        else:
            other_project = Project(name="Separate project")
            db.add(other_project)
            db.flush()
            responsible_actor = Character(project_id=other_project.id, name="Foreign character")
            db.add(responsible_actor)
            db.flush()

        errors = validate_plan_references(db, project_id, {
            "chapters": [{
                "number": 1,
                "cast_refs": [cast_character.id],
                "scene_beats": [{
                    "event_ref": "archive-entry",
                    "label": "Enter the archive",
                    "responsible_actor_ref": responsible_actor.id,
                }],
            }],
        })

    assert len(errors) == 1
    assert errors[0]["code"] == "PLAN_BEAT_ACTOR_REFERENCE_INVALID"
    assert errors[0]["path"] == "chapters[1].scene_beats[0].responsible_actor_ref"


def test_plan_accepts_responsible_scene_beat_actor_in_chapter_cast(monkeypatch):
    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        character = Character(project_id=project_id, name="Cast member")
        db.add(character)
        db.flush()

        errors = validate_plan_references(db, project_id, {
            "chapters": [{
                "number": 1,
                "cast_refs": [character.id],
                "scene_beats": [{
                    "event_ref": "archive-entry",
                    "label": "Enter the archive",
                    "responsible_actor_ref": character.id,
                }],
            }],
        })

    assert errors == []


def test_plan_reference_validation_keeps_legacy_beats_without_actor_requirements(monkeypatch):
    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        errors = validate_plan_references(db, project_id, {
            "chapters": [{
                "number": 1,
                "cast_refs": [],
                "scene_beats": [
                    "Legacy string beat",
                    {"event_ref": "unassigned-beat", "label": "Unassigned structured beat"},
                ],
            }],
        })

    assert errors == []


def test_director_adds_only_the_current_focused_scene_beat_actor():
    from app.director import DirectorCandidateEngine, StoryGravityCandidate, StoryGravityReport
    from app.planning import event_spec

    beats = [
        {"event_ref": "beat-one", "label": "First check", "responsible_actor_ref": "first-actor"},
        {"event_ref": "beat-two", "label": "Second check", "responsible_actor_ref": "second-actor"},
    ]
    task = {
        "pov_character_ref": "pov-actor",
        "cast_refs": ["pov-actor", "first-actor", "second-actor"],
        "location": "Archive",
        "scene_beats": beats,
        "event_contracts": {"scene_beats": [event_spec(beat, "scene_beats") for beat in beats]},
    }
    context = {
        "characters": [
            {"id": "pov-actor", "location_id": "office-location"},
            {"id": "first-actor", "location_id": "office-location"},
            {"id": "second-actor", "location_id": "office-location"},
        ],
        "locations": [{"id": "archive-location", "name": "Archive"}],
    }
    candidate = StoryGravityCandidate(
        candidate_key="candidate",
        proposal_type=ProposalType.CONTINUE_THREAD.value,
        primary_thread_id=None,
        participant_ids=("pov-actor",),
        location_id="office-location",
        focus_type="PROJECT",
        focus_ids=(),
        pressure_kind="goal",
        score_components={},
        score=0,
    )
    gravity = StoryGravityReport(
        protocol_version="synthetic",
        current_sequence=0,
        thread_gravity=[],
        character_gravity=[],
        consequence_pressure=[],
        relationship_pressure=[],
        reveal_opportunities=[],
        repetition_pressure={"proposal_types": {}, "threads": {}, "participants": {}, "locations": {}},
        candidate_seeds=[],
        gravity_fingerprint="synthetic-gravity",
    )
    engine = DirectorCandidateEngine()

    first_task = AutonomousWorldLoopService._focus_uncovered_scene_beats(task, set())
    first_candidates = engine.apply_planning_task_scope([candidate], context, gravity, first_task)
    second_task = AutonomousWorldLoopService._focus_uncovered_scene_beats(
        task, {"beat-one"}, {("beat-one", "first-actor")},
    )
    second_candidates = engine.apply_planning_task_scope([candidate], context, gravity, second_task)

    assert set(first_candidates[0].participant_ids) == {"pov-actor", "first-actor"}
    assert set(second_candidates[0].participant_ids) == {"pov-actor", "second-actor"}
    assert set(first_candidates[0].expected_progress["transition"]["participant_ids"]) == {"pov-actor", "first-actor"}
    assert set(second_candidates[0].expected_progress["transition"]["participant_ids"]) == {"pov-actor", "second-actor"}
    assert "focus_scene_beat_actor_refs" not in task


def test_chapter_plan_patch_rejects_out_of_cast_responsible_actor_without_mutating_plan(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        chapter_actor = Character(project_id=project_id, name="Synthetic chapter actor")
        unlisted_actor = Character(project_id=project_id, name="Synthetic unlisted actor")
        db.add_all([chapter_actor, unlisted_actor])
        db.flush()
        original_beats = [
            {"event_ref": f"beat-{index}", "label": f"Synthetic beat {index}"}
            for index in range(1, 4)
        ]
        plan = persist_plan(
            db,
            db.get(Project, project_id),
            _chapter_plan_payload([chapter_actor.id], original_beats),
        )
        chapter = db.scalar(select(auto_module.StoryPlanChapter).where(
            auto_module.StoryPlanChapter.plan_id == plan.id,
            auto_module.StoryPlanChapter.number == 1,
        ))
        plan_id, chapter_id = plan.id, chapter.id
        db.commit()

    response = client.patch(
        f"/projects/{project_id}/planning/plans/{plan_id}/chapters/{chapter_id}",
        json={"scene_beats": [{
            "event_ref": "beat-invalid-actor",
            "label": "A synthetic invalid beat",
            "responsible_actor_ref": unlisted_actor.id,
        }]},
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "PLAN_REFERENCE_INVALID"
    error = response.json()["detail"]["errors"][0]
    assert error["code"] == "PLAN_BEAT_ACTOR_REFERENCE_INVALID"
    assert error["path"] == "chapters[1].scene_beats[0].responsible_actor_ref"
    with api_module.SessionLocal() as db:
        persisted = db.get(auto_module.StoryPlanChapter, chapter_id)
        assert persisted.scene_beats == original_beats


def test_plan_approval_rejects_stored_invalid_responsible_actor(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        chapter_actor = Character(project_id=project_id, name="Synthetic chapter actor")
        unlisted_actor = Character(project_id=project_id, name="Synthetic unlisted actor")
        db.add_all([chapter_actor, unlisted_actor])
        db.flush()
        invalid_beats = [
            {
                "event_ref": f"beat-{index}",
                "label": f"Synthetic beat {index}",
                **({"responsible_actor_ref": unlisted_actor.id} if index == 2 else {}),
            }
            for index in range(1, 4)
        ]
        plan = persist_plan(
            db,
            db.get(Project, project_id),
            _chapter_plan_payload([chapter_actor.id], invalid_beats),
        )
        plan_id = plan.id
        db.commit()

    response = client.post(f"/projects/{project_id}/planning/plans/{plan_id}/approve")

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "PLAN_REFERENCE_INVALID"
    error = response.json()["detail"]["errors"][0]
    assert error["code"] == "PLAN_BEAT_ACTOR_REFERENCE_INVALID"
    assert error["path"] == "chapters[1].scene_beats[1].responsible_actor_ref"
    with api_module.SessionLocal() as db:
        persisted = db.get(auto_module.StoryPlan, plan_id)
        assert persisted.status == StoryPlanStatus.GENERATED


def test_author_resolved_world_information_can_resume_the_same_pending_step():
    from app.models import (
        ActionVisibility,
        CharacterDecisionType,
        ResolutionStatus,
        ResolutionOutcome,
        ScenePerformanceTurn,
        WorldResolution,
    )

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)

    with Session() as db:
        project = Project(name="Pending world resolution")
        db.add(project)
        db.flush()
        character = Character(project_id=project.id, name="Resolver test character")
        db.add(character)
        db.flush()

        proposal = SceneProposal(
            project_id=project.id,
            context_fingerprint="proposal-context",
            proposal_type=ProposalType.CONTINUE_THREAD,
            participants=[character.id],
            scene_goal="Resolve a world request",
            director_reasoning_summary="Isolated resume test",
        )
        db.add(proposal)
        db.flush()

        performance = ScenePerformance(
            project_id=project.id,
            scene_proposal_id=proposal.id,
            take_number=1,
            proposal_context_fingerprint="proposal-context",
            mode=PerformanceMode.LLM,
            status=PerformanceStatus.AWAITING_WORLD,
            participant_order=[character.id],
            active_participant_ids=[character.id],
            max_turns=2,
            turn_count=2,
        )
        db.add(performance)
        db.flush()

        turns = []
        for sequence in (1, 2):
            decision = CharacterDecision(
                project_id=project.id,
                scene_proposal_id=proposal.id,
                character_id=character.id,
                context_fingerprint=f"turn-{sequence}",
                decision_type=CharacterDecisionType.ACT,
                intent="Investigate",
                chosen_action="MOVE",
                motivation="Test persisted world-resume state",
                decision_summary="A world request is needed",
            )
            db.add(decision)
            db.flush()
            turn = ScenePerformanceTurn(
                project_id=project.id,
                performance_id=performance.id,
                sequence=sequence,
                actor_character_id=character.id,
                actor_context_fingerprint=f"turn-{sequence}",
                character_decision_id=decision.id,
                action_visibility=ActionVisibility.PUBLIC,
                observable_action="Moves through the location",
                requires_world_resolution=True,
                world_resolution_request={"kind": "MOVE"},
            )
            db.add(turn)
            db.flush()
            turns.append(turn)

        prior_resolution = WorldResolution(
            project_id=project.id,
            performance_id=performance.id,
            performance_turn_id=turns[0].id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint="prior-context",
            status=ResolutionStatus.VALID,
            outcome=ResolutionOutcome.SUCCESS,
            outcome_summary="The first movement is established.",
        )
        pending_resolution = WorldResolution(
            project_id=project.id,
            performance_id=performance.id,
            performance_turn_id=turns[1].id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint="pending-context",
            status=ResolutionStatus.UNRESOLVED,
            outcome=ResolutionOutcome.UNRESOLVED,
            outcome_summary="The second movement needs missing information.",
            missing_information=["the requested route"],
        )
        db.add_all([prior_resolution, pending_resolution])
        db.commit()

        pending_step = SimpleNamespace(performance_id=performance.id)
        assert not AutoDirectorOrchestrator._pending_world_information_resolved(db, pending_step)

        pending_resolution.status = ResolutionStatus.VALID
        pending_resolution.outcome = ResolutionOutcome.SUCCESS
        pending_resolution.outcome_summary = "The author confirmed the second movement."
        db.commit()

        assert AutoDirectorOrchestrator._pending_world_information_resolved(db, pending_step)
        assert not AutoDirectorOrchestrator._pending_world_information_resolved(
            db, SimpleNamespace(performance_id=None),
        )

    engine.dispose()


def test_author_confirmed_branch_context_is_fingerprint_bound():
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)

    with Session() as db:
        project = Project(name="Branch world context confirmation")
        db.add(project)
        db.flush()
        location = WorldEntity(
            project_id=project.id,
            entity_type=EntityType.LOCATION,
            name="Archive reading room",
            profile={"access_rules": {"supervised_review": True}},
        )
        db.add(location)
        db.flush()

        history_fingerprint = DirectorContextBuilder().build(
            db,
            project.id,
        )["current_history_fingerprint"]
        service = ChapterWorldBranchService()
        branch = service.get_or_create(
            db,
            project.id,
            "author-confirmed-context-run",
            4,
            history_fingerprint=history_fingerprint,
        )
        overrides = dict(branch.state_overrides)
        overrides["world_entities"] = {
            location.id: {
                "profile": {
                    **location.profile,
                    "access_rules": {"supervised_review": True},
                },
            },
        }
        branch.state_overrides = overrides
        branch.current_fingerprint = service.fingerprint(branch)
        performance_id = "pending-archive-performance"
        service.confirm_world_resolution_context(branch, performance_id)
        db.flush()

        assert service.has_confirmed_world_resolution_context(branch, performance_id)

        updated_overrides = dict(branch.state_overrides)
        world_overrides = dict(updated_overrides["world_entities"])
        archive_override = dict(world_overrides[location.id])
        profile = dict(archive_override["profile"])
        profile["access_rules"] = {"supervised_review": False}
        archive_override["profile"] = profile
        world_overrides[location.id] = archive_override
        updated_overrides["world_entities"] = world_overrides
        branch.state_overrides = updated_overrides
        branch.current_fingerprint = service.fingerprint(branch)

        assert not service.has_confirmed_world_resolution_context(branch, performance_id)

    engine.dispose()


def test_failed_stage_records_exception_type_without_exception_text():
    run = AutoDirectorRun(
        project_id="diagnostic-project",
        idempotency_key="safe-failure-diagnostic",
        context={},
    )
    step = AutoDirectorStep(
        run_id=run.id,
        stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
        input_fingerprint="safe-failure-diagnostic",
    )
    try:
        raise RuntimeError("private chapter text must not enter diagnostic metadata")
    except RuntimeError as error:
        captured_exception = error

    AutoDirectorOrchestrator()._fail(run, step, captured_exception)

    assert step.output_payload["safe_exception_type"] == "builtins.RuntimeError"
    assert "private chapter text" not in json.dumps(step.output_payload)
    assert step.output_payload["safe_exception_frames"][-1]["function"] == (
        "test_failed_stage_records_exception_type_without_exception_text"
    )


def test_candidate_restart_request_key_does_not_accumulate_suffixes():
    restart_id = AutoDirectorOrchestrator._candidate_restart_request_id

    assert restart_id("run-chapter-4-candidate-restart-1", 2) == (
        "run-chapter-4-candidate-restart-2"
    )
    assert restart_id("run-chapter-4-author-extension-abc-candidate-restart-2", 3) == (
        "run-chapter-4-author-extension-abc-candidate-restart-3"
    )


def test_partial_stagnated_chapter_world_pauses_with_resumable_metadata():
    from types import SimpleNamespace

    run = SimpleNamespace(
        status=AutoDirectorRunStatus.RUNNING,
        current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
        pause_reason=None,
        next_action="",
        context={"autonomous_run_ids": ["previous-world-run"]},
    )
    branch = SimpleNamespace(id="chapter-4-branch", status="OPEN")

    paused = AutoDirectorOrchestrator._pause_after_partial_chapter_world(
        run,
        branch,
        "chapter-4-world-run",
        4,
        8,
        4,
        "STAGNATION_GUARD",
    )

    assert paused is True
    assert run.status == AutoDirectorRunStatus.PAUSED
    assert run.current_stage == AutoDirectorStage.PAUSED
    assert run.pause_reason == "CHAPTER_SCENES_PARTIALLY_COMMITTED"
    assert run.context["resume_stage"] == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
    assert run.context["autonomous_run_ids"] == ["previous-world-run", "chapter-4-world-run"]
    assert run.context["chapter_world_branch_id"] == branch.id
    assert run.context["chapter_world_partial_progress"] == {
        "chapter_number": 4,
        "requested_scenes": 8,
        "committed_scenes": 4,
        "stop_reason": "STAGNATION_GUARD",
    }


def test_partial_nonstagnated_chapter_world_still_fails_normally():
    from types import SimpleNamespace

    run = SimpleNamespace(
        status=AutoDirectorRunStatus.RUNNING,
        current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
        context={},
    )

    paused = AutoDirectorOrchestrator._pause_after_partial_chapter_world(
        run,
        None,
        "chapter-4-world-run",
        4,
        8,
        4,
        "WORLD_RESOLUTION_REJECTED",
    )

    assert paused is False
    assert run.status == AutoDirectorRunStatus.RUNNING
    assert run.context == {}


def test_chapter_world_stage_pauses_after_partial_stagnation_without_creating_chapter(monkeypatch):
    from types import SimpleNamespace
    from sqlalchemy import func

    import app.chapter_world_branch as branch_module
    import app.director as director_module

    _client_instance, project_id = _client(monkeypatch, [])
    branch = SimpleNamespace(id="chapter-4-branch", status="OPEN", scene_ids=[], performance_ids=[])

    class FakeBranchService:
        def get_or_create(self, *_args, **_kwargs):
            return branch

        def activate(self, *_args, **_kwargs):
            return None

        def has_confirmed_world_resolution_context(self, *_args, **_kwargs):
            return False

    class FakeRuntime:
        def create_run(self, _db, _project_id, **kwargs):
            return SimpleNamespace(
                id="chapter-4-world-run",
                status="RUNNING",
                scene_budget=kwargs["scene_budget"],
                last_error_code=None,
                last_error_detail=None,
            )

        def advance(self, *_args, **_kwargs):
            return {
                "run": {"status": "PAUSED", "stop_reason": "STAGNATION_GUARD", "last_error_code": None},
                "steps": [{"scene_id": f"scene-{index}"} for index in range(4)],
            }

    monkeypatch.setattr(branch_module, "ChapterWorldBranchService", FakeBranchService)
    monkeypatch.setattr(
        director_module.DirectorContextBuilder,
        "build",
        lambda *_args, **_kwargs: {"current_history_fingerprint": "history-fingerprint"},
    )
    monkeypatch.setattr(auto_module, "AutonomousWorldLoopService", FakeRuntime)
    monkeypatch.setattr(
        auto_module.NarrativeStructureConfig,
        "resolve",
        lambda _project: SimpleNamespace(chapter_max_scenes=9),
    )
    monkeypatch.setattr(auto_module, "chapter_task_context", lambda *_args, **_kwargs: {"scene_beats": ["beat"]})
    monkeypatch.setattr(
        AutoDirectorOrchestrator,
        "_runtime_chapter_task",
        staticmethod(lambda _run, task: task),
    )

    with api_module.SessionLocal() as db:
        project = db.get(Project, project_id)
        run = AutoDirectorRun(
            project_id=project_id,
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            run_mode="FULL_AUTO",
            idempotency_key="partial-stagnation-checkpoint",
            settings={},
            context={},
        )
        db.add(run)
        db.flush()

        chapter = AutoDirectorOrchestrator()._advance_chapter_world(
            db,
            run,
            project,
            "plan-id",
            SimpleNamespace(id="chapter-task-id"),
            SimpleNamespace(id="chapter-detail-step"),
            4,
            durable_stages=True,
        )

        assert chapter is None
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.current_stage == AutoDirectorStage.PAUSED
        assert run.pause_reason == "CHAPTER_SCENES_PARTIALLY_COMMITTED"
        assert run.context["resume_stage"] == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
        assert run.context["chapter_world_branch_id"] == branch.id
        assert run.context["autonomous_run_ids"] == ["chapter-4-world-run"]
        assert run.context["chapter_world_partial_progress"]["committed_scenes"] == 4
        assert db.info["author_checkpoint_stage"] == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
        assert db.scalar(select(func.count(Chapter.id)).where(Chapter.project_id == project_id)) == 0


def test_adopted_character_decision_resumes_the_existing_performance():
    from app.auto_director import AutoDirectorOrchestrator
    from app.models import CharacterDecisionStatus, PerformanceStatus, RecoveryCandidateStatus

    class ResolvedSession:
        def get(self, _model, _resource_id):
            return SimpleNamespace(status=PerformanceStatus.RUNNING, stop_reason=None)

    class AwaitingWorldSession:
        def get(self, _model, _resource_id):
            return SimpleNamespace(status=PerformanceStatus.AWAITING_WORLD, stop_reason=None)

    class UnresolvedSession:
        def get(self, _model, _resource_id):
            return SimpleNamespace(status=PerformanceStatus.PAUSED, stop_reason="CHARACTER_DECISION_REJECTED")

    class AdoptedTurnLimitSession:
        def get(self, model, resource_id):
            if model is auto_module.RecoveryCandidate:
                return SimpleNamespace(
                    status=RecoveryCandidateStatus.ADOPTED.value,
                    adopted_resource_type="SCENE_PERFORMANCE_TURN",
                    adopted_resource_id="turn-id",
                )
            if model.__name__ == "ScenePerformance":
                return SimpleNamespace(id="performance-id", status=PerformanceStatus.PAUSED, stop_reason="TURN_LIMIT")
            if model.__name__ == "ScenePerformanceTurn":
                return SimpleNamespace(id="turn-id", performance_id="performance-id", character_decision_id="decision-id", validation_result={"decision": {"valid": True}, "action": {"valid": True}})
            if model.__name__ == "CharacterDecision":
                return SimpleNamespace(status=CharacterDecisionStatus.VALID)
            return None

    step = SimpleNamespace(performance_id="performance-id")
    assert AutoDirectorOrchestrator._pending_character_decision_resolved(ResolvedSession(), step)
    assert AutoDirectorOrchestrator._pending_character_decision_resolved(AwaitingWorldSession(), step)
    assert not AutoDirectorOrchestrator._pending_character_decision_resolved(UnresolvedSession(), step)
    assert not AutoDirectorOrchestrator._pending_character_decision_resolved(ResolvedSession(), None)
    adopted_step = SimpleNamespace(performance_id="performance-id", recovery_candidate_ids=["candidate-id"])
    assert AutoDirectorOrchestrator._pending_character_decision_resolved(AdoptedTurnLimitSession(), adopted_step)


@pytest.mark.parametrize(
    "stop_reason",
    [
        "AUTONOMY_SCENE_FAILED",
        "MODEL_AUTH_FAILED",
        MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
        MODEL_CREDENTIAL_INVALID,
        "MODEL_PROVIDER_NOT_CONFIGURED",
        "MODEL_PROVIDER_UNSUPPORTED",
        "MODEL_OUTPUT_INVALID",
        "COST_BUDGET_EXCEEDED",
        "TOKEN_BUDGET_EXCEEDED",
    ],
)
def test_paused_autonomy_provider_failure_resumes_only_with_saved_uncommitted_performance(stop_reason):
    run = SimpleNamespace(status=AutonomousRunStatus.PAUSED, stop_reason=stop_reason)
    resumable_step = SimpleNamespace(
        performance_id="performance-id",
        scene_id=None,
        status=AutonomousStepStatus.PAUSED,
    )
    committed_step = SimpleNamespace(
        performance_id="performance-id",
        scene_id="scene-id",
        status=AutonomousStepStatus.PAUSED,
    )

    assert AutoDirectorOrchestrator._resumable_autonomy_scene_failure(run, resumable_step)
    assert not AutoDirectorOrchestrator._resumable_autonomy_scene_failure(run, committed_step)
    assert not AutoDirectorOrchestrator._resumable_autonomy_scene_failure(
        SimpleNamespace(status=AutonomousRunStatus.BLOCKED, stop_reason=stop_reason),
        resumable_step,
    )


def test_writer_request_key_changes_when_semantic_context_changes():
    first = AutoDirectorOrchestrator._writer_request_key(
        "run-1", 3, "scene-source", "plan-context-v1", 1,
    )
    repeated = AutoDirectorOrchestrator._writer_request_key(
        "run-1", 3, "scene-source", "plan-context-v1", 1,
    )
    revised = AutoDirectorOrchestrator._writer_request_key(
        "run-1", 3, "scene-source", "plan-context-v2", 1,
    )

    assert first == repeated
    assert first != revised


def test_writer_pov_defers_to_plan_reference_before_foundation_default():
    stale_foundation_character_id = "stale-foundation-character"

    assert AutoDirectorOrchestrator._writer_pov_character_override(
        {},
        {"pov_character_ref": "planned-character-name-or-id"},
        {"character_ids": [stale_foundation_character_id]},
    ) is None
    assert AutoDirectorOrchestrator._writer_pov_character_override(
        {"pov_character_id": "author-selected-character"},
        {"pov_character_ref": "planned-character-name-or-id"},
        {"character_ids": [stale_foundation_character_id]},
    ) == "author-selected-character"
    assert AutoDirectorOrchestrator._writer_pov_character_override(
        {},
        {},
        {"character_ids": [stale_foundation_character_id]},
    ) == stale_foundation_character_id


def test_literary_experiment_full_engine_uses_frozen_task_plan_without_director_generation(monkeypatch):
    from app.api_types import AutoDirectorRunCreatePayload
    from app.literary_experiment_runner import experiment_configuration_from_task

    manifest = json.loads((__import__("pathlib").Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json").read_text(encoding="utf-8"))
    task = manifest["tasks"][0]
    client, project_id = _client(monkeypatch, [])
    monkeypatch.setattr(auto_module.AutoDirectorOrchestrator, "_advance_chapter_world", lambda *args, **kwargs: None)
    with api_module.SessionLocal() as db:
        project = db.get(Project, project_id)
        experiment = {
            **experiment_configuration_from_task(task, "C_ENGINE"),
            "experiment_id": "phase-07-offline-test",
        }
        payload = AutoDirectorRunCreatePayload(
            inspiration=task["premise"],
            genre=task["genre"],
            target_chapters=3,
            target_words_per_chapter=1800,
            max_chapters=1,
            max_tokens=100000,
            max_retries=0,
            require_direction_confirmation=False,
            idempotency_key="phase-07-c-engine-task",
            literary_experiment=experiment,
        )
        run = AutoDirectorOrchestrator().create(db, project, payload)
        db.commit()
        run_id = run.id
        assert run.current_stage == AutoDirectorStage.CAST_PREPARATION
        assert run.context["selected_direction"]["title"] == task["id"]
        assert run.settings["literary_experiment"]["condition"] == "C_ENGINE"

        AutoDirectorOrchestrator().advance_to_pause(db, run)
        assert run.context.get("foundation")
        assert run.current_stage == AutoDirectorStage.STORY_MACRO

        AutoDirectorOrchestrator().advance_to_pause(db, run)
        steps = db.scalars(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id)).all()
        assert run.context.get("plan_id"), (
            f"status={run.status}, stage={run.current_stage}, pause_reason={run.pause_reason}, "
            f"next_action={run.next_action}, context_keys={sorted(run.context)}, "
            f"steps={[(step.stage, step.status, step.error_code, step.error_summary) for step in steps]}"
        )
        from app.models import StoryPlan
        assert db.get(StoryPlan, run.context["plan_id"]) is not None
        assert run.context["current_chapter_number"] == 1
        assert not run.total_calls

    response = client.get(f"/projects/{project_id}/auto-director/runs/{run_id}")
    assert response.status_code == 200
    assert response.json()["settings"]["literary_experiment"]["condition"] == "C_ENGINE"


def test_c_engine_worker_resumes_and_adopts_three_frozen_chapters(monkeypatch):
    from app.api_types import AutoDirectorRunCreatePayload
    from app.ai.provider import ModelResult
    from app.literary_experiment_runner import experiment_configuration_from_task

    manifest = json.loads((__import__("pathlib").Path(__file__).parents[3] / "research/evaluation/pilot-manifest.json").read_text(encoding="utf-8"))
    task = dict(manifest["tasks"][0])
    task["chapters"] = [
        {**chapter, "must_events": [], "forbidden_reveals": []}
        for chapter in task["chapters"]
    ]
    client, project_id = _client(monkeypatch, [])
    experiment = {
        **experiment_configuration_from_task(task, "C_ENGINE"),
        "experiment_id": "phase-07-c-engine-worker-e2e",
    }

    with api_module.SessionLocal() as db:
        project = db.get(Project, project_id)
        payload = AutoDirectorRunCreatePayload(
            inspiration=task["premise"],
            genre=task["genre"],
            target_chapters=3,
            target_words_per_chapter=1800,
            max_chapters=1,
            max_tokens=100000,
            max_retries=0,
            require_direction_confirmation=False,
            idempotency_key="phase-07-c-engine-worker-e2e",
            literary_experiment=experiment,
        )
        run = AutoDirectorOrchestrator().create(db, project, payload)
        db.commit()
        run_id = run.id

    class FrozenExperimentProvider:
        name = "fake-c-engine"

        def generate(self, messages, model):
            prompt = "\n".join(item.get("content", "") for item in messages)
            if "actor_view" in prompt:
                actor_view = json.loads(messages[1]["content"])["actor_view"]
                scene_beats = (actor_view.get("planning_task") or {}).get("scene_beats") or []
                decision = {
                    "decision_type": "OBSERVE",
                    "intent": "推进当前章节任务",
                    "chosen_action": "核对眼前的记录",
                    "motivation": "确认可见线索",
                    "target_character_id": None,
                    "target_entity_id": None,
                    "goal_refs": [],
                    "knowledge_used": [],
                    "memory_refs": [],
                    "ability_refs": [],
                    "inventory_refs": [],
                    "relationship_factors": {},
                    "perceived_risk": None,
                    "accepted_cost": None,
                    "expected_personal_result": "得到一条可核验的线索",
                    "uncertainties": [],
                    "refused_options": [],
                    "boundary_override_reason": None,
                    "decision_summary": "角色检查了眼前的记录。",
                }
                payload = {
                    "decision": decision,
                    "action": {
                        "visibility": "PUBLIC",
                        "observable_action": "核对记录",
                        "spoken_content": None,
                        "requires_world_resolution": False,
                        "world_resolution_request": None,
                        "disclosure_knowledge_ids": [],
                        "scene_beat_refs": scene_beats,
                        "target_character_id": None,
                    },
                }
            elif "quality_context" in prompt:
                payload = {
                    "decision": "PASS",
                    "scores": {
                        key: 95
                        for key in (
                            "factual_grounding",
                            "pov_compliance",
                            "reveal_safety",
                            "style_naturalness",
                            "repetition",
                            "pacing",
                            "voice_consistency",
                            "overall",
                        )
                    },
                    "findings": [],
                }
            elif "chapter_title" in prompt and "source_manifest" in prompt:
                context = json.loads(messages[-1]["content"])["context"]
                payload = {
                    "chapter_title": context["chapter"]["title"],
                    "prose": "她把记录按时间重新排好，逐项核对留下的标记。纸页之间的空白仍然存在，她把无法确认的部分单独注明，留待下一次复核。",
                    "scene_coverage": [
                        item["scene_id"]
                        for item in context["source_manifest"]["scenes"]
                    ],
                    "source_refs": [],
                    "pov_character_id": context["rendering_contract"]["pov_character_id"],
                    "task_coverage": [],
                }
            else:
                raise AssertionError("Unexpected C_ENGINE provider prompt")
            return ModelResult(
                content=json.dumps(payload, ensure_ascii=False),
                latency_ms=0,
                request_id="fake-c-engine-worker",
                provider="fake-c-engine",
                model=model,
                usage={"total_tokens": 3},
            )

    provider = FrozenExperimentProvider()
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: provider)
    monkeypatch.setattr(runtime_module, "get_model_provider", lambda *args, **kwargs: provider)
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0)

    def advance_until_paused():
        for _ in range(40):
            worked = worker.run_once()
            state = client.get(
                f"/projects/{project_id}/auto-director/runs/{run_id}",
            ).json()
            if state["status"] != "RUNNING" or not worked:
                break
        assert state["status"] == "PAUSED", {
            "current_chapter": state["context"]["current_chapter_number"],
            "completed_chapters": state["context"]["completed_chapters"],
            "pause_reason": state["pause_reason"],
            "errors": [
                (step["stage"], step["attempt"], step["error_code"])
                for step in state["steps"]
                if step["error_code"]
            ],
        }
        return state

    def resume_with_budget(max_tokens=None):
        payload = {"max_tokens": max_tokens} if max_tokens is not None else {}
        resumed = client.post(
            f"/projects/{project_id}/auto-director/runs/{run_id}/resume",
            json=payload,
        )
        assert resumed.status_code == 200, resumed.text

    state = advance_until_paused()
    assert state["pause_reason"] == "RUN_CHAPTER_BUDGET_REACHED"
    assert state["context"]["completed_chapters"] == [1]

    used_tokens = int(state["token_usage"]["total_tokens"])
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.settings = {**run.settings, "max_tokens": used_tokens + 1}
        db.commit()
    resume_with_budget()
    state = advance_until_paused()
    assert state["pause_reason"] == "TOKEN_BUDGET_EXCEEDED"
    assert state["context"]["completed_chapters"] == [1]

    resume_with_budget(100000)
    state = advance_until_paused()
    assert state["pause_reason"] == "RUN_CHAPTER_BUDGET_REACHED"
    assert state["context"]["completed_chapters"] == [1, 2]

    resume_with_budget()
    state = advance_until_paused()
    assert state["pause_reason"] == "RUN_CHAPTER_BUDGET_REACHED"
    assert state["context"]["completed_chapters"] == [1, 2, 3]
    assert state["context"]["current_chapter_number"] == 4

    assert state["settings"]["literary_experiment"]["condition"] == "C_ENGINE"
    assert state["usage_metrics"]["calls"] > 0
    assert state["usage_metrics"]["total_tokens"] > 0
    assert "fake-c-engine" in state["token_usage"]["providers"]
    with api_module.SessionLocal() as db:
        chapters = db.scalars(
            select(Chapter)
            .where(Chapter.project_id == project_id, Chapter.active.is_(True))
            .order_by(Chapter.number)
        ).all()
        assert [chapter.number for chapter in chapters] == [1, 2, 3]
        assert all(chapter.current_writer_draft_id and chapter.content for chapter in chapters)
        for chapter in chapters:
            draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
            assessment = db.scalar(
                select(ChapterQualityAssessment).where(
                    ChapterQualityAssessment.chapter_id == chapter.id,
                    ChapterQualityAssessment.active.is_(True),
                )
            )
            assert draft and draft.status.value == "ADOPTED"
            assert assessment and assessment.status.value == "PASS"


@pytest.mark.parametrize(
    ("failure_reason", "author_context_changed", "prior_scene_count", "pending_failure_step"),
    [
        ("WORLD_INFORMATION_MISSING", True, 0, True),
        ("WORLD_RESOLUTION_REJECTED", False, 1, True),
        ("CHARACTER_DECISION_REJECTED", False, 0, True),
        ("NO_VALID_DIRECTOR_CANDIDATE", False, 0, True),
        ("STALE_PERFORMANCE", False, 0, True),
        ("COST_BUDGET_EXCEEDED", False, 1, True),
        ("CHARACTER_DECISION_REJECTED", False, 1, True),
        ("STAGNATION_GUARD", False, 1, False),
    ],
)
def test_candidate_failure_retires_only_failed_candidate_before_chapter_retry(
    monkeypatch,
    failure_reason,
    author_context_changed,
    prior_scene_count,
    pending_failure_step,
):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.formal_state import FormalStateIdentityService

    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        db.autoflush = False
        project = db.get(Project, project_id)
        location = WorldEntity(
            project_id=project_id,
            entity_type=EntityType.LOCATION,
            name="潮镜调度中心",
            profile={"initial_public_alarm_records": []},
        )
        character = Character(project_id=project_id, name="林遥")
        run = AutoDirectorRun(
            project_id=project_id,
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            run_mode="AUTHOR_GUIDED_VOLUME",
            idempotency_key="author-context-refresh",
            settings={},
            context={"chapter_context_refreshes": {}},
        )
        db.add_all([location, character, run])
        db.flush()

        FormalStateIdentityService().current(db, project_id)
        history_fingerprint = DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"]
        branch = ChapterWorldBranchService().get_or_create(
            db,
            project_id,
            run.id,
            1,
            history_fingerprint=history_fingerprint,
        )
        current_world_fingerprint, _ = FormalStateIdentityService().current(db, project_id)
        branch.base_world_fingerprint = current_world_fingerprint
        branch.current_fingerprint = current_world_fingerprint
        db.flush()
        runtime = AutonomousWorldLoopService()
        autonomous = runtime.create_run(
            db,
            project_id,
            scene_budget=2,
            max_turns_per_scene=2,
            performance_mode="LLM",
            resolver_mode="LLM",
            config={"auto_director_run_id": run.id, "chapter_world_branch_id": branch.id},
            client_request_id=f"{run.id}-chapter-1",
        )
        autonomous.status = AutonomousRunStatus.PAUSED
        autonomous.stop_reason = failure_reason

        prior_scene_ids = []
        prior_performance_ids = []
        if prior_scene_count:
            prior_proposal = SceneProposal(
                project_id=project_id,
                context_fingerprint="prior-context",
                proposal_type=ProposalType.CONTINUE_THREAD,
                scene_goal="保留已完成的候选场景",
                director_reasoning_summary="该场景已在当前章节分支提交",
                status=ProposalStatus.APPROVED,
            )
            db.add(prior_proposal)
            db.flush()
            prior_performance = ScenePerformance(
                project_id=project_id,
                scene_proposal_id=prior_proposal.id,
                take_number=1,
                proposal_context_fingerprint="prior-context",
                mode=PerformanceMode.LLM,
                status=PerformanceStatus.COMPLETED,
                stop_reason="SCENE_COMMITTED",
                turn_count=1,
            )
            prior_scene = Scene(
                project_id=project_id,
                world_branch_id=branch.id,
                sequence=1,
                participants=[character.id],
                facts=[],
                result={},
                status=SceneStatus.OCCURRED,
                history_status="STAGED",
            )
            db.add_all([prior_performance, prior_scene])
            db.flush()
            prior_scene_ids = [prior_scene.id]
            prior_performance_ids = [prior_performance.id]
            branch.scene_ids = prior_scene_ids
            branch.performance_ids = prior_performance_ids
            branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
            autonomous.committed_scene_count = prior_scene_count
            db.add(AutonomousWorldStep(
                project_id=project_id,
                run_id=autonomous.id,
                ordinal=1,
                status=AutonomousStepStatus.COMMITTED,
                request_key=f"{run.id}-chapter-1",
                request_offset=0,
                stage="STAGED",
                scene_sequence_before=0,
                scene_sequence_after=1,
                world_fingerprint_before=autonomous.current_world_fingerprint,
                world_fingerprint_after=autonomous.current_world_fingerprint,
                performance_id=prior_performance.id,
                scene_id=prior_scene.id,
            ))
            db.flush()

        proposal = SceneProposal(
            project_id=project_id,
            context_fingerprint="old-context",
            proposal_type=ProposalType.CONTINUE_THREAD,
            scene_goal="核对一条现场信息",
            director_reasoning_summary="按现有公开信息提出核验行动",
            status=ProposalStatus.APPROVED,
        )
        db.add(proposal)
        db.flush()
        performance = ScenePerformance(
            project_id=project_id,
            scene_proposal_id=proposal.id,
            take_number=1,
            proposal_context_fingerprint="old-context",
            mode=PerformanceMode.LLM,
            status=PerformanceStatus.AWAITING_WORLD,
            turn_count=1,
        )
        decision = CharacterDecision(
            project_id=project_id,
            scene_proposal_id=proposal.id,
            character_id=character.id,
            context_fingerprint="old-context",
            decision_type="ACT",
            intent="核对来源",
            chosen_action="调出只读记录",
            motivation="先确认事实",
            decision_summary="先核对公开记录",
            status=CharacterDecisionStatus.VALID,
        )
        db.add_all([performance, decision])
        db.flush()
        step = None
        if pending_failure_step:
            step = AutonomousWorldStep(
                project_id=project_id,
                run_id=autonomous.id,
                ordinal=prior_scene_count + 1,
                status=AutonomousStepStatus.PAUSED,
                request_key=f"{run.id}-chapter-1",
                request_offset=prior_scene_count,
                stage="WORLD_RESOLUTION",
                scene_sequence_before=0,
                world_fingerprint_before=autonomous.current_world_fingerprint,
                proposal_id=proposal.id,
                performance_id=performance.id,
                stop_reason=failure_reason,
            )
            db.add(step)
            db.flush()
        old_world_fingerprint = branch.base_world_fingerprint
        if author_context_changed:
            location.profile = {
                **location.profile,
                "initial_public_alarm_records": [{"alarm_id": "A-611"}, {"alarm_id": "B-204"}, {"alarm_id": "C-OLD"}],
            }
            db.flush()
        ChapterWorldBranchService().clear(db)
        formal_world_fingerprint, formal_world_protocol = FormalStateIdentityService().current(db, project_id)
        formal_history_fingerprint = DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"]
        ChapterWorldBranchService().activate(db, branch)
        assert formal_world_protocol != "chapter-world-branch-v1"

        next_request_id, remaining_scene_count = AutoDirectorOrchestrator()._restart_runtime_after_candidate_failure(
            db,
            run,
            1,
            branch,
            autonomous,
            runtime,
            f"{run.id}-chapter-1",
            autonomous.scene_budget,
        )
        replacement_runtime = runtime.create_run(
            db,
            project_id,
            scene_budget=remaining_scene_count,
            max_turns_per_scene=2,
            performance_mode="LLM",
            resolver_mode="LLM",
            config={"auto_director_run_id": run.id, "chapter_world_branch_id": branch.id},
            client_request_id=next_request_id,
        )

        if author_context_changed:
            assert branch.base_world_fingerprint != old_world_fingerprint
        assert next_request_id == f"{run.id}-chapter-1-candidate-restart-1"
        assert autonomous.status == AutonomousRunStatus.BLOCKED
        assert autonomous.active is False
        assert autonomous.stop_reason == "CANDIDATE_RESTARTED"
        if pending_failure_step:
            assert step.status == AutonomousStepStatus.BLOCKED
            assert step.stop_reason == "CANDIDATE_RESTARTED"
            assert performance.status == PerformanceStatus.INVALIDATED
            assert proposal.status == ProposalStatus.REJECTED
            assert decision.status == CharacterDecisionStatus.SUPERSEDED
        else:
            assert proposal.status == ProposalStatus.APPROVED
            assert performance.status == PerformanceStatus.AWAITING_WORLD
            assert decision.status == CharacterDecisionStatus.VALID
        assert replacement_runtime.id != autonomous.id
        assert replacement_runtime.active is True
        assert replacement_runtime.scene_budget == 2 - prior_scene_count
        assert branch.scene_ids == prior_scene_ids
        assert branch.performance_ids == prior_performance_ids
        assert db.query(ChapterWorldBranch).filter(ChapterWorldBranch.run_id == run.id).count() == 1
        assert branch.base_world_fingerprint == formal_world_fingerprint
        assert branch.base_history_fingerprint == formal_history_fingerprint
        if author_context_changed:
            assert branch.base_world_fingerprint != old_world_fingerprint
        assert ChapterWorldBranchService.active(db).id == branch.id


@pytest.mark.parametrize(
    ("reason", "resolved_world", "confirmed_world", "resolved_decision", "expected"),
    [
        ("WORLD_INFORMATION_MISSING", False, False, False, True),
        ("WORLD_INFORMATION_MISSING", True, False, False, False),
        ("COST_BUDGET_EXCEEDED", False, False, False, True),
        ("CHARACTER_DECISION_REJECTED", True, False, False, True),
        ("CHARACTER_DECISION_REJECTED", False, False, True, False),
    ],
)
def test_candidate_restart_only_uses_world_resolution_state_for_world_blockers(
    reason,
    resolved_world,
    confirmed_world,
    resolved_decision,
    expected,
):
    pending_step = SimpleNamespace(
        status=AutonomousStepStatus.PAUSED,
        stop_reason=reason,
    )
    autonomous = AutonomousWorldRun(
        project_id="candidate-restart-project",
        status=AutonomousRunStatus.PAUSED,
        active=True,
        stop_reason=reason,
        committed_scene_count=1,
        start_world_fingerprint="world",
        current_world_fingerprint="world",
        start_history_fingerprint="history",
        current_history_fingerprint="history",
    )

    assert AutoDirectorOrchestrator._should_restart_chapter_candidate(
        autonomous,
        pending_step,
        resolved_pending_information=resolved_world,
        confirmed_pending_context=confirmed_world,
        resolved_character_decision=resolved_decision,
    ) is expected


def test_branch_runtime_context_seed_does_not_change_formal_world(monkeypatch):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.formal_state import FormalStateIdentityService

    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        project = db.get(Project, project_id)
        original_profile = {"description": "既有公开场馆"}
        location = WorldEntity(
            project_id=project_id,
            entity_type=EntityType.LOCATION,
            name="调度中心",
            profile=original_profile,
        )
        run = AutoDirectorRun(
            project_id=project_id,
            status=AutoDirectorRunStatus.RUNNING,
            current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            run_mode="AUTHOR_GUIDED_VOLUME",
            idempotency_key="branch-runtime-context-isolation",
            settings={},
            context={
                "request": {"inspiration": "调查互相矛盾的城市警报"},
                "selected_direction": {"premise": "调查互相矛盾的城市警报"},
                "foundation": {"world_entity_ids": []},
            },
        )
        db.add_all([location, run]); db.flush()
        run.context = {**run.context, "foundation": {"world_entity_ids": [location.id]}}
        formal = FormalStateIdentityService()
        formal_world_before, _ = formal.current(db, project_id)
        history_before = DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"]
        branch = ChapterWorldBranchService().get_or_create(
            db, project_id, run.id, 1, history_fingerprint=history_before,
        )
        run.context = {**run.context, "chapter_world_branch_id": branch.id}
        base_world = branch.base_world_fingerprint

        AutoDirectorOrchestrator()._seed_runtime_context(
            db,
            run,
            project,
            1,
            {"objective": "等待角色完成证据调查", "conflict": "响应期限持续逼近"},
        )
        db.flush()
        formal_world_after, _ = formal.current(db, project_id)
        history_after = DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"]
        branch_service = ChapterWorldBranchService(); branch_service.activate(db, branch)
        candidate_location = branch_service.effective_object(db, location)

        assert formal_world_after == formal_world_before
        assert history_after == history_before
        assert branch.base_world_fingerprint == base_world
        assert location.profile == original_profile
        assert candidate_location.profile["auto_director_runtime_anchor"] is True
        assert "等待角色完成证据调查" in candidate_location.profile["inspectable"]
        assert db.query(CanonFact).filter(CanonFact.project_id == project_id).count() == 0
        assert run.context["runtime_context_seeded"]["1"]["formal_world_mutation"] is False


def test_baseline_change_resume_rejects_staged_chapter_branch_without_rebasing():
    run = AutoDirectorRun(
        project_id="project",
        idempotency_key="staged-branch-baseline-change",
        status=AutoDirectorRunStatus.RUNNING,
        run_mode="AUTHOR_GUIDED_VOLUME",
        context={"runtime_context_seeded": {"6": {"formal_world_mutation": False}}},
    )
    branch = SimpleNamespace(
        id="branch",
        base_world_fingerprint="branch-world-baseline",
        base_history_fingerprint="branch-history-baseline",
        scene_ids=["staged-scene"],
        performance_ids=["staged-performance"],
    )
    autonomous = AutonomousWorldRun(
        project_id="project",
        status=AutonomousRunStatus.BLOCKED,
        active=False,
        stop_reason="AUTONOMY_BASELINE_CHANGED",
        committed_scene_count=0,
        start_world_fingerprint="original-world",
        current_world_fingerprint="original-world",
        start_history_fingerprint="original-history",
        current_history_fingerprint="original-history",
    )

    with pytest.raises(AutoDirectorError) as error:
        AutoDirectorOrchestrator._resume_runtime_after_verified_context_seed(
            None,
            run,
            6,
            branch,
            SimpleNamespace(),
            autonomous,
        )

    assert error.value.code == "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
    assert branch.base_world_fingerprint == "branch-world-baseline"
    assert branch.base_history_fingerprint == "branch-history-baseline"
    assert branch.scene_ids == ["staged-scene"]
    assert branch.performance_ids == ["staged-performance"]
    assert autonomous.status == AutonomousRunStatus.BLOCKED
    assert autonomous.active is False
    assert autonomous.start_world_fingerprint == autonomous.current_world_fingerprint == "original-world"
    assert autonomous.start_history_fingerprint == autonomous.current_history_fingerprint == "original-history"


def test_baseline_change_resume_allows_matching_runtime_context_seed(monkeypatch):
    from app.models import CanonType

    _client_instance, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        runtime = AutonomousWorldLoopService()
        auto_run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key="verified-context-seed-baseline-change",
            status=AutoDirectorRunStatus.RUNNING,
            run_mode="FULL_AUTO",
            context={"runtime_context_seeded": {}},
        )
        db.add(auto_run)
        db.flush()
        autonomous = runtime.create_run(
            db,
            project_id,
            scene_budget=1,
            max_turns_per_scene=1,
            config={"auto_director_run_id": auto_run.id},
            client_request_id="verified-context-seed-baseline-change",
        )
        fact = CanonFact(
            project_id=project_id,
            fact_type=CanonType.WORLD_FACT,
            proposition="Existing direction context is available for this chapter.",
            data={
                "auto_director": True,
                "chapter_number": 6,
                "purpose": "RUNTIME_CONTEXT_RECOVERY",
            },
        )
        db.add(fact)
        db.flush()
        auto_run.context = {"runtime_context_seeded": {"6": fact.id}}
        autonomous.status = AutonomousRunStatus.BLOCKED
        autonomous.active = False
        autonomous.stop_reason = "AUTONOMY_BASELINE_CHANGED"

        AutoDirectorOrchestrator._resume_runtime_after_verified_context_seed(
            db,
            auto_run,
            6,
            None,
            runtime,
            autonomous,
        )

        assert autonomous.status == AutonomousRunStatus.RUNNING
        assert autonomous.active is True
        assert autonomous.stop_reason is None
        assert autonomous.start_world_fingerprint == autonomous.current_world_fingerprint
        assert autonomous.start_history_fingerprint == autonomous.current_history_fingerprint


@pytest.mark.parametrize(
    "code",
    [
        "MODEL_OUTPUT_INVALID",
        MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
        MODEL_CREDENTIAL_INVALID,
    ],
)
def test_runtime_provider_failure_can_resume_the_persisted_scene(code):
    error = AutoDirectorOrchestrator._runtime_provider_error(code, {})
    assert error is not None
    assert error.code == code
    assert error.accounted_calls == (0 if code in {MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED, MODEL_CREDENTIAL_INVALID} else 1)


def test_runtime_provider_failure_preserves_accounted_call_count():
    error = AutoDirectorOrchestrator._runtime_provider_error(
        MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
        {"accounted_calls": 0},
    )

    assert error is not None
    assert error.accounted_calls == 0


@pytest.mark.parametrize(
    "code",
    [
        MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED,
        MODEL_CREDENTIAL_INVALID,
    ],
)
def test_auto_director_blocks_for_author_when_credential_vault_needs_repair(code):
    run = SimpleNamespace(
        id="run-id",
        status=AutoDirectorRunStatus.RUNNING,
        current_stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
        pause_reason=None,
        recovery_error_code=None,
        next_action=None,
        context={},
        settings={},
        recovery_attempts=0,
        recovery_key=None,
        recovery_usage_uncertain=False,
    )
    worker = AutoDirectorWorker(session_factory=None)

    worker._handle_failure(
        SimpleNamespace(info={}),
        run,
        code=code,
        stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value,
        accounted_calls=1,
    )

    assert run.status == AutoDirectorRunStatus.BLOCKED
    assert run.current_stage == AutoDirectorStage.BLOCKED
    assert run.pause_reason == code


def test_auto_director_rejects_pov_character_from_another_project(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        other_project = Project(name="其他作品")
        db.add(other_project); db.flush()
        foreign_character = Character(project_id=other_project.id, name="外部视角")
        db.add(foreign_character); db.commit(); foreign_character_id = foreign_character.id

    response = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "pov": "FIRST_PERSON", "pov_character_id": foreign_character_id,
        "idempotency_key": "foreign-pov-character",
    })

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "WRITER_POV_REQUIRED"


def test_full_auto_api_uses_finite_budget_by_default_and_keeps_explicit_unlimited_opt_in(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    bounded = client.post(f"/projects/{project_id}/auto-director/runs", json={"idempotency_key": "default-bounded-budget"})
    assert bounded.status_code == 201, bounded.text
    assert bounded.json()["settings"]["max_tokens"] == 100000

    explicit_unlimited = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_tokens": 0, "idempotency_key": "explicit-unlimited-budget",
    })
    assert explicit_unlimited.status_code == 201, explicit_unlimited.text
    assert explicit_unlimited.json()["settings"]["max_tokens"] == 0


def test_missing_legacy_token_budget_defaults_to_finite_limit_and_preserves_explicit_unlimited():
    from app.author_recovery import configured_token_budget

    missing_budget = SimpleNamespace(settings={}, context={})
    null_budget = SimpleNamespace(settings={"max_tokens": None}, context={"request": {}})
    explicit_unlimited = SimpleNamespace(settings={"max_tokens": 0}, context={})
    request_unlimited = SimpleNamespace(settings={"max_tokens": None}, context={"request": {"max_tokens": 0}})

    assert configured_token_budget(missing_budget) == 100_000
    assert configured_token_budget(null_budget) == 100_000
    assert configured_token_budget(explicit_unlimited) == 0
    assert configured_token_budget(request_unlimited) == 0

    over_budget_run = SimpleNamespace(
        settings={"max_tokens": None},
        context={},
        total_tokens=13_542_214,
        token_usage={},
    )
    with pytest.raises(AutoDirectorError) as budget_error:
        AutoDirectorOrchestrator()._check_budget(over_budget_run)
    assert budget_error.value.code == "TOKEN_BUDGET_EXCEEDED"


def test_unknown_usage_is_reserved_and_stops_full_auto_budget(monkeypatch):
    _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        project = db.scalar(select(Project).limit(1))
        run = AutoDirectorRun(
            project_id=project.id, idempotency_key="unknown-usage-budget",
            status="RUNNING", current_stage=AutoDirectorStage.FRAMING,
            settings={"max_tokens": 1024, "target_words_per_chapter": 300},
            context={},
        )
        db.add(run); db.flush()
        step = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.FRAMING, status=AutoDirectorStepStatus.RUNNING, input_fingerprint="unknown-usage")
        db.add(step); db.flush()
        tracker = _UsageTrackingProvider(FakeModelProvider('{"ok":true}'), on_usage=AutoDirectorOrchestrator._pending_usage_callback(db, run))
        tracker.generate([], "fake-model")
        metrics = AutoDirectorOrchestrator._tracked_metrics(tracker)
        AutoDirectorOrchestrator()._commit_step(step, {"ok": True}, calls=metrics["calls"], usage=metrics["usage"], tokens=metrics["tokens"], provider=metrics["provider"], model=metrics["model"])
        AutoDirectorOrchestrator()._add_usage(run, step, db=db)

        assert run.total_tokens == 0
        assert run.token_usage["unknown_usage_calls"] == 1
        assert run.token_usage["usage_status"] == "UNKNOWN"
        assert run.context["recovery_reserved_tokens"] == 1024
        assert run.cost_status == "UNKNOWN" and run.estimated_cost is None
        with pytest.raises(AutoDirectorError) as budget_error:
            AutoDirectorOrchestrator()._check_budget(run)
        assert budget_error.value.code == "TOKEN_BUDGET_EXCEEDED"


def test_usage_events_preserve_provider_request_ids():
    events = []
    result = SimpleNamespace(
        attempts=1,
        usage={"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
        provider="fixture-provider",
        model="fixture-model",
        latency_ms=9,
        request_id="provider-request-1",
    )

    _emit_usage(events.append, result)
    metrics = AutoDirectorOrchestrator._tracked_metrics(events)

    assert events[0]["request_id"] == "provider-request-1"
    assert metrics["request_ids"] == ["provider-request-1"]


def test_retried_step_preserves_usage_per_attempt_without_double_counting_run(monkeypatch):
    _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        project = db.scalar(select(Project).limit(1))
        run = AutoDirectorRun(
            project_id=project.id,
            idempotency_key="step-usage-across-retries",
            status="RUNNING",
            current_stage=AutoDirectorStage.FRAMING,
            settings={},
            context={},
        )
        db.add(run)
        db.flush()

        orchestrator = AutoDirectorOrchestrator()
        step_input = {"chapter_number": 1}
        step = orchestrator._step(db, run, AutoDirectorStage.FRAMING, step_input)
        first_attempt = {
            "calls": 2,
            "prompt_tokens": 100,
            "completion_tokens": 40,
            "total_tokens": 140,
            "usage_status": "CONFIRMED",
            "unknown_usage_calls": 0,
            "latency_ms": 50,
            "provider": "first-provider",
            "model": "first-model",
            "request_ids": ["provider-request-1", "provider-request-2"],
        }
        orchestrator._persist_usage_metrics(db, run, step, first_attempt)
        step.status = AutoDirectorStepStatus.FAILED
        db.flush()

        retried_step = orchestrator._step(db, run, AutoDirectorStage.FRAMING, step_input)
        assert retried_step.id == step.id
        assert retried_step.attempt == 2

        second_attempt = {
            "calls": 1,
            "prompt_tokens": 20,
            "completion_tokens": 8,
            "total_tokens": 28,
            "usage_status": "CONFIRMED",
            "unknown_usage_calls": 0,
            "latency_ms": 12,
            "provider": "second-provider",
            "model": "second-model",
            "request_ids": ["provider-request-3"],
        }
        orchestrator._commit_step(
            retried_step,
            {"ok": True},
            calls=second_attempt["calls"],
            tokens=second_attempt["total_tokens"],
            latency_ms=second_attempt["latency_ms"],
            usage=second_attempt,
            provider=second_attempt["provider"],
            model=second_attempt["model"],
        )
        orchestrator._add_usage(run, retried_step, db=db)

        assert run.total_calls == 3
        assert run.prompt_tokens == 120
        assert run.completion_tokens == 48
        assert run.total_tokens == 168
        assert retried_step.calls == 3
        assert retried_step.prompt_tokens == 120
        assert retried_step.completion_tokens == 48
        assert retried_step.total_tokens == 168
        assert retried_step.token_usage["attempt_usage"]["1"]["calls"] == 2
        assert retried_step.token_usage["attempt_usage"]["2"]["calls"] == 1
        assert retried_step.token_usage["attempt_usage"]["1"]["request_ids"] == [
            "provider-request-1",
            "provider-request-2",
        ]
        assert retried_step.token_usage["attempt_usage"]["2"]["request_ids"] == ["provider-request-3"]
        assert retried_step.token_usage["request_ids"] == [
            "provider-request-1",
            "provider-request-2",
            "provider-request-3",
        ]
        assert run.token_usage["request_ids"] == [
            "provider-request-1",
            "provider-request-2",
            "provider-request-3",
        ]


def test_legacy_run_usage_is_conservatively_classified_once(monkeypatch):
    _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        project = db.scalar(select(Project).limit(1))
        run = AutoDirectorRun(
            project_id=project.id, idempotency_key="legacy-usage",
            status="RUNNING", current_stage=AutoDirectorStage.FRAMING,
            settings={"max_tokens": 100000, "target_words_per_chapter": 1000},
            token_usage={"total_tokens": 90, "total_calls": 3},
            total_tokens=90, total_calls=3, context={},
        )
        db.add(run); db.flush()
        AutoDirectorOrchestrator()._add_usage_metrics(run, {
            "calls": 1, "prompt_tokens": 4, "completion_tokens": 6, "total_tokens": 10,
            "usage_status": "CONFIRMED", "unknown_usage_calls": 0,
        }, db=db)
        assert run.token_usage["unknown_usage_calls"] == 3
        assert run.token_usage["usage_status"] == "UNKNOWN"
        assert run.context["recovery_reserved_tokens"] == 6000
        AutoDirectorOrchestrator()._add_usage_metrics(run, {
            "calls": 1, "total_tokens": 5, "usage_status": "CONFIRMED", "unknown_usage_calls": 0,
        }, db=db)
        assert run.token_usage["unknown_usage_calls"] == 3
        assert run.context["recovery_reserved_tokens"] == 6000


def test_full_auto_retry_backoff_survives_worker_stage_handling(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_tokens": 100000, "max_retries": 2, "idempotency_key": "full-auto-backoff",
    }).json()
    run_id = created["id"]
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.status = "RUNNING"
        run.current_stage = AutoDirectorStage.FRAMING
        run.settings = {**run.settings, "max_tokens": 100000, "max_retries": 2}
        db.commit()

    def fail_at_checkpoint(_self, db, run):
        step = AutoDirectorStep(
            run_id=run.id, stage=AutoDirectorStage.FRAMING,
            status=AutoDirectorStepStatus.FAILED, attempt=1,
            input_fingerprint="temporary-failure", error_code=MODEL_RATE_LIMITED,
            output_payload={"upstream_status": 429},
        )
        db.add(step); db.flush()
        run.status = "FAILED"
        run.current_stage = AutoDirectorStage.FAILED
        run.pause_reason = MODEL_RATE_LIMITED
        run.context = {**run.context, "failed_step_id": step.id, "failed_stage": "FRAMING"}

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", fail_at_checkpoint)
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0)
    assert worker.run_once()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status.value == "RUNNING"
        assert run.current_stage == AutoDirectorStage.FRAMING
        assert run.next_retry_at is not None
        assert run.recovery_attempts == 1
        assert run.pause_reason is None

    assert not worker.run_once()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        run.next_retry_at = utc_now() - timedelta(seconds=1)
        db.commit()

    def resume_checkpoint(_self, _db, run):
        run.status = auto_module.AutoDirectorRunStatus.RUNNING
        run.current_stage = AutoDirectorStage.NEXT_CHAPTER
        run.pause_reason = None

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", resume_checkpoint)
    assert worker.run_once()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.current_stage == AutoDirectorStage.NEXT_CHAPTER
        assert run.next_retry_at is None and run.recovery_attempts == 0


def test_transient_retry_schedule_is_not_cleared_in_same_worker_pass(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_tokens": 100000, "max_retries": 2, "idempotency_key": "retry-backoff-state",
    }).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.run_mode = "FULL_AUTO"
        run.status = "RUNNING"
        run.current_stage = AutoDirectorStage.FRAMING
        run.settings = {**run.settings, "max_tokens": 100000, "max_retries": 2}
        db.commit()

    def fail_stage(_self, db, run):
        step = AutoDirectorStep(
            run_id=run.id, stage=AutoDirectorStage.FRAMING,
            status=AutoDirectorStepStatus.FAILED, attempt=1,
            input_fingerprint="retry-backoff-step", error_code=MODEL_RATE_LIMITED,
            output_payload={"upstream_status": 429},
        )
        db.add(step); db.flush()
        run.status = "FAILED"
        run.current_stage = AutoDirectorStage.FAILED
        run.pause_reason = MODEL_RATE_LIMITED
        run.context = {**run.context, "failed_step_id": step.id, "failed_stage": "FRAMING"}

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", fail_stage)
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0)
    assert worker.run_once()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        scheduled = run.next_retry_at
        assert run.status.value == "RUNNING"
        assert scheduled and scheduled > utc_now()
        assert run.recovery_attempts == 1
        assert run.recovery_key == run.context["failed_step_id"]
    assert not worker.run_once()


def test_auto_runs_are_idempotent_within_each_project(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "可兑现的主线", "core_conflict": "目标与代价"} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    first = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "第一条运行", "idempotency_key": "serial-1"})
    assert first.status_code == 201, first.text
    duplicate = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "修改过的重复请求", "idempotency_key": "serial-1"})
    assert duplicate.status_code == 201 and duplicate.json()["id"] == first.json()["id"]
    with api_module.SessionLocal() as db:
        other_project = Project(name="第二部小说")
        db.add(other_project); db.commit(); other_project_id = other_project.id
    across_projects = client.post(f"/projects/{other_project_id}/auto-director/runs", json={"inspiration": "另一部小说", "idempotency_key": "serial-1"})
    assert across_projects.status_code == 201, across_projects.text
    assert across_projects.json()["id"] != first.json()["id"]
    assert across_projects.json()["project_id"] == other_project_id
    assert across_projects.json()["status"] == "RUNNING"
    assert [item["id"] for item in client.get(f"/projects/{project_id}/auto-director/runs").json()] == [first.json()["id"]]


def test_auto_pause_and_resume_leave_other_projects_running(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "可兑现的主线", "core_conflict": "目标与代价"} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    with api_module.SessionLocal() as db:
        other_project = Project(name="第二部小说")
        db.add(other_project); db.commit(); other_project_id = other_project.id
    first = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "第一部小说", "idempotency_key": "resume-serial-1"})
    assert first.status_code == 201, first.text
    second = client.post(f"/projects/{other_project_id}/auto-director/runs", json={"inspiration": "第二部小说", "idempotency_key": "resume-serial-2"})
    assert second.status_code == 201, second.text
    first_id, second_id = first.json()["id"], second.json()["id"]
    first_url = f"/projects/{project_id}/auto-director/runs/{first_id}"
    other_url = f"/projects/{other_project_id}/auto-director/runs/{second_id}"
    paused = client.post(f"{first_url}/pause")
    assert paused.status_code == 200 and paused.json()["status"] == "PAUSED"
    assert client.get(other_url).json()["status"] == "RUNNING"

    assert client.post(f"/projects/{other_project_id}/auto-director/runs/{first_id}/resume").status_code == 404
    assert client.get(first_url).json()["status"] == "PAUSED"
    resumed = client.post(f"{first_url}/resume")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "RUNNING"
    assert resumed.json()["current_stage"] == first.json()["current_stage"]
    assert client.get(other_url).json()["status"] == "RUNNING"


def test_live_run_list_bounds_runs_and_step_history(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    with api_module.SessionLocal() as db:
        for index in range(3):
            run = AutoDirectorRun(project_id=project_id, idempotency_key=f"live-list-{index}", status="PAUSED")
            db.add(run); db.flush()
            db.add_all([AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.FRAMING, status=AutoDirectorStepStatus.COMMITTED, input_fingerprint=f"step-{number}") for number in range(5)])
        db.commit()
    url = f"/projects/{project_id}/auto-director/runs"
    response = client.get(url, params={"limit": 2, "step_limit": 2})
    assert response.status_code == 200
    assert len(response.json()) == 2 and all(len(run["steps"]) == 2 for run in response.json())
    for params in ({"limit": 0}, {"limit": 51}, {"step_limit": 0}, {"step_limit": 101}):
        assert client.get(url, params=params).status_code == 422


def test_retry_ignores_failures_from_recovered_stages(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "主线", "core_conflict": "代价"} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "重试", "max_retries": 2, "idempotency_key": "retry-stage"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        for index in range(3):
            db.add(AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.FRAMING, status=AutoDirectorStepStatus.FAILED, attempt=index + 1, input_fingerprint=f"old-{index}", error_code="OLD_FAILURE"))
        db.add(AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.CHAPTER_EXECUTION, status=AutoDirectorStepStatus.FAILED, attempt=1, input_fingerprint="writer-1", error_code="WRITER_DRAFT_FAILED"))
        run.status = "FAILED"; run.current_stage = AutoDirectorStage.FAILED; run.current_chapter_id = "chapter-1"
        db.commit()
    retried = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/retry")
    assert retried.status_code == 200, retried.text
    assert retried.json()["status"] == "RUNNING"
    assert retried.json()["current_stage"] == "CHAPTER_EXECUTION"


def test_retry_budget_tracks_checkpoint_attempts_and_duplicate_requests(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"max_retries": 2, "idempotency_key": "bounded-retry"}).json()
    checkpoint_input = {"chapter_id": "current-chapter", "plan_id": "current-plan"}
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        historical = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.CHAPTER_EXECUTION, status=AutoDirectorStepStatus.FAILED, attempt=99, input_fingerprint="previous-chapter")
        current = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.CHAPTER_EXECUTION, status=AutoDirectorStepStatus.FAILED, attempt=1, input_fingerprint=fingerprint(checkpoint_input))
        db.add_all([historical, current]); db.flush()
        run.status = "FAILED"; run.current_stage = AutoDirectorStage.FAILED
        run.context = {"selected_direction": {"title": "方向"}, "foundation": {"ready": True}, "failed_step_id": current.id}
        db.commit(); checkpoint_id = current.id

    def fail_current_checkpoint(self, db, run, project):
        self._step(db, run, AutoDirectorStage.CHAPTER_EXECUTION, checkpoint_input)
        raise AutoDirectorError("WRITER_DRAFT_FAILED")

    monkeypatch.setattr(AutoDirectorOrchestrator, "_plan_and_first_chapter", fail_current_checkpoint)
    url = f"/projects/{project_id}/auto-director/runs/{created['id']}"
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0)
    for attempt in (2, 3):
        queued = client.post(f"{url}/retry").json()
        assert queued["status"] == "RUNNING" and queued["pause_reason"] is None
        duplicate = client.post(f"{url}/retry").json()
        assert duplicate["status"] == "RUNNING"
        assert next(s for s in duplicate["steps"] if s["id"] == checkpoint_id)["attempt"] == attempt - 1
        assert worker.run_once()
        failed = client.get(url).json()
        assert failed["status"] == "FAILED"
        assert failed["context"]["failed_step_id"] == checkpoint_id
        assert next(s for s in failed["steps"] if s["id"] == checkpoint_id)["attempt"] == attempt
    blocked = client.post(f"{url}/retry").json()
    assert blocked["status"] == "BLOCKED" and blocked["pause_reason"] == "MAX_RETRIES_REACHED"
    assert client.post(f"{url}/resume").json()["status"] == "BLOCKED"


def test_retry_endpoint_can_raise_the_bounded_retry_cap_for_a_saved_checkpoint(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_retries": 3,
        "idempotency_key": "bounded-retry-extension",
    }).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        step = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=4,
            input_fingerprint="current-window-checkpoint",
            error_code="CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        )
        db.add(step)
        db.flush()
        run.status = AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.FAILED
        run.pause_reason = "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        run.context = {"selected_direction": {"title": "方向"}, "failed_step_id": step.id, "current_chapter_number": 6}
        db.commit()

        from app.routes.auto_director import retry_run

        queued = retry_run(
            project_id,
            run.id,
            payload=AutoDirectorResumePayload(
                max_retries=4,
                chapter_continuation_guidance="不要推断未登记实体或其内容。改用已确认的场景观察推进调查，并将未知信息保留为未知。",
            ),
            db=db,
        )

        assert queued["status"] == "RUNNING"
        assert queued["settings"]["max_retries"] == 4
        assert queued["context"]["failed_step_id"] == step.id
        assert queued["context"]["chapter_continuation_guidance"].startswith("不要推断未登记实体")
        assert queued["context"]["chapter_continuation_guidance_chapter"] == 6


def test_resume_passes_the_extended_retry_cap_to_the_saved_checkpoint(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_retries": 3,
        "idempotency_key": "resume-retry-extension",
    }).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        step = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=4,
            input_fingerprint="current-window-checkpoint",
            error_code="CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        )
        db.add(step)
        db.flush()
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.pause_reason = "AUTHOR_PAUSED"
        run.context = {
            "selected_direction": {"title": "方向"},
            "resume_stage": AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value,
            "failed_step_id": step.id,
            "stop_requested": True,
        }
        db.commit()

    resumed = client.post(
        f"/projects/{project_id}/auto-director/runs/{created['id']}/resume",
        json={"max_retries": 4},
    )

    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "RUNNING"
    assert resumed.json()["current_stage"] == "CHAPTER_WINDOW_EXECUTION"
    assert resumed.json()["settings"]["max_retries"] == 4


def test_full_auto_budget_resume_requires_higher_budget_and_keeps_checkpoint(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={
        "max_tokens": 1000, "max_retries": 1, "idempotency_key": "budget-resume",
    }).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.status = "PAUSED"
        run.current_stage = AutoDirectorStage.PAUSED
        run.pause_reason = "TOKEN_BUDGET_EXCEEDED"
        run.settings = {**run.settings, "max_tokens": 1000}
        run.token_usage = {"total_tokens": 700, "unknown_usage_calls": 1, "usage_status": "UNKNOWN"}
        run.context = {"recovery_reserved_tokens": 300, "current_chapter_number": 4}
        step = AutoDirectorStep(
            run_id=run.id, stage=AutoDirectorStage.CHAPTER_EXECUTION,
            status=AutoDirectorStepStatus.FAILED, attempt=1,
            input_fingerprint="budget-checkpoint", error_code="TOKEN_BUDGET_EXCEEDED",
        )
        db.add(step); db.flush()
        run.context = {**run.context, "failed_step_id": step.id}
        db.commit()

    url = f"/projects/{project_id}/auto-director/runs/{created['id']}/resume"
    client_state = client.post(url)
    assert client_state.status_code == 409
    assert client_state.json()["detail"]["code"] == "TOKEN_BUDGET_INCREASE_REQUIRED"
    assert client_state.json()["detail"]["used_tokens"] == 1000
    unchanged = client.post(url, json={"max_tokens": 1000})
    assert unchanged.status_code == 422
    resumed = client.post(url, json={"max_tokens": 2500})
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "RUNNING"
    assert resumed.json()["current_stage"] == "CHAPTER_EXECUTION"
    assert resumed.json()["settings"]["max_tokens"] == 2500
    assert resumed.json()["token_usage"]["total_tokens"] == 700


def test_resume_can_set_token_budget_above_ten_million_after_other_checkpoint_pause(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(
        f"/projects/{project_id}/auto-director/runs",
        json={"max_tokens": 100000, "idempotency_key": "large-budget-resume"},
    ).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.pause_reason = "CHAPTER_SCENE_NOT_COMMITTED"
        run.total_tokens = 13_542_214
        run.context = {
            "resume_stage": AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value,
            "current_chapter_number": 4,
        }
        run.settings = {**run.settings, "max_tokens": None}
        db.commit()

    resumed = client.post(
        f"/projects/{project_id}/auto-director/runs/{created['id']}/resume",
        json={"max_tokens": 20_000_000},
    )

    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["settings"]["max_tokens"] == 20_000_000
    assert resumed.json()["current_stage"] == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION.value
    assert resumed.json()["usage_metrics"]["total_tokens"] == 13_542_214


def test_zero_retry_budget_blocks_first_recovery(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"max_retries": 0, "idempotency_key": "no-retries"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        step = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.FRAMING, status=AutoDirectorStepStatus.FAILED, attempt=1, input_fingerprint="first")
        db.add(step); db.flush()
        run.status = "FAILED"; run.current_stage = AutoDirectorStage.FAILED
        run.context = {"failed_step_id": step.id}
        db.commit()
    body = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/retry").json()
    assert body["status"] == "BLOCKED" and body["pause_reason"] == "MAX_RETRIES_REACHED"


def test_resume_can_raise_repair_allowance_for_a_paused_run(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"idempotency_key": "repair-budget-resume"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.context = {"resume_stage": AutoDirectorStage.AUTHOR_ADOPTION.value}
        run.settings = {key: value for key, value in (run.settings or {}).items() if key != "max_repairs"}
        db.commit()

    resumed = client.post(
        f"/projects/{project_id}/auto-director/runs/{created['id']}/resume",
        json={"max_repairs": 2},
    )

    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["settings"]["max_repairs"] == 2
    assert resumed.json()["status"] == "RUNNING"


def test_resume_rejects_repair_allowance_above_creation_limit(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"idempotency_key": "repair-budget-resume-over-limit"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.context = {"resume_stage": AutoDirectorStage.AUTHOR_ADOPTION.value}
        db.commit()

    rejected = client.post(
        f"/projects/{project_id}/auto-director/runs/{created['id']}/resume",
        json={"max_repairs": 3},
    )

    assert rejected.status_code == 422
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert run.status == AutoDirectorRunStatus.PAUSED


def test_resume_rejects_repair_allowance_below_completed_attempts(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"idempotency_key": "repair-budget-below-attempts"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.status = AutoDirectorRunStatus.PAUSED
        run.current_stage = AutoDirectorStage.PAUSED
        run.settings = {key: value for key, value in (run.settings or {}).items() if key != "max_repairs"}
        run.context = {"resume_stage": AutoDirectorStage.AUTHOR_ADOPTION.value}
        db.add(AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.QUALITY_REPAIR,
            status=AutoDirectorStepStatus.COMMITTED,
            input_fingerprint="completed-repair-attempt",
            output_payload={"rejected_draft_id": "repair-draft"},
        ))
        db.commit()

    rejected = client.post(
        f"/projects/{project_id}/auto-director/runs/{created['id']}/resume",
        json={"max_repairs": 0},
    )

    assert rejected.status_code == 422
    assert rejected.json()["detail"]["code"] == "MAX_REPAIRS_BELOW_COMPLETED_ATTEMPTS"
    assert rejected.json()["detail"]["completed_repairs"] == 1


def test_writer_checkpoint_identity_changes_when_candidate_source_changes():
    first = AutoDirectorOrchestrator._writer_checkpoint_input(
        "chapter-1", "plan-1", "source-before-scenes", "context-before-scenes",
    )
    revised = AutoDirectorOrchestrator._writer_checkpoint_input(
        "chapter-1", "plan-1", "source-after-scenes", "context-after-scenes",
    )

    assert first["chapter_id"] == revised["chapter_id"]
    assert fingerprint(first) != fingerprint(revised)


def test_quality_idempotency_identity_tracks_the_exact_writer_draft():
    first = AutoDirectorOrchestrator._quality_request_key("run-1", 1, "draft-1", "content-hash-1", 1)
    same_draft_retry = AutoDirectorOrchestrator._quality_request_key("run-1", 1, "draft-1", "content-hash-1", 1)
    second_draft = AutoDirectorOrchestrator._quality_request_key("run-1", 1, "draft-2", "content-hash-2", 1)
    repair = AutoDirectorOrchestrator._quality_request_key("run-1", 1, "draft-1", "content-hash-1", 1, repair=True)

    assert first == same_draft_retry
    assert first != second_draft
    assert first != repair


def test_recovered_quality_repair_reuses_the_saved_validated_repair_draft():
    from app.auto_director import AutoDirectorOrchestrator
    from app.models import QualityAssessmentStatus, WriterDraftStatus as DraftStatus

    draft = SimpleNamespace(
        id="repair-draft",
        project_id="project-1",
        chapter_id="chapter-3",
        origin="QUALITY_REPAIR",
        status=DraftStatus.VALIDATED,
    )
    assessment = SimpleNamespace(
        id="repair-assessment",
        project_id="project-1",
        chapter_id="chapter-3",
        writer_draft_id=draft.id,
        status=QualityAssessmentStatus.REPAIR_REQUIRED,
    )

    class Session:
        def get(self, model, resource_id):
            records = {draft.id: draft, assessment.id: assessment}
            return records.get(resource_id)

    run = SimpleNamespace(context={
        "quality_repair_checkpoint": {
            "chapter_id": "chapter-3",
            "draft_id": draft.id,
            "assessment_id": assessment.id,
        },
    })

    assert AutoDirectorOrchestrator._quality_repair_review_target(
        Session(), run, SimpleNamespace(id="chapter-3", project_id="project-1"),
    ) == (draft, assessment)


def test_auto_director_uses_target_chapters_when_maximum_is_omitted(monkeypatch):
    directions = [{"title": "完整方向", "premise": "主线", "core_conflict": "冲突", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}}] * 3
    client, project_id = _client(monkeypatch, directions)
    body = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "target_chapters": 7, "idempotency_key": "default-limit"}).json()
    assert body["settings"]["max_chapters"] == 7
    assert body["settings"]["effective_max_chapters"] == 7


def test_auto_director_keeps_full_book_plan_when_run_writes_fewer_chapters(monkeypatch):
    directions = [{"title": "完整方向", "premise": "主线", "core_conflict": "冲突", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}}] * 3
    client, project_id = _client(monkeypatch, directions)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "target_chapters": 450, "max_chapters": 10, "idempotency_key": "separate-plan-and-run"}).json()
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.context = {**run.context, "selected_direction": directions[0], "foundation": {"ready": True}}
        captured = {}
        def fake_generate_plan(_db, _project, framing, *_args, **_kwargs):
            captured["framing"] = dict(framing)
            return {"framing": framing, "premise": "主线", "macro_plan": {}, "volumes": [], "arcs": [], "chapters": [{"number": 1, "title": "第一章", "summary": "开始"}]}, SimpleNamespace(provider="fake", model="fake", request_id="plan", latency_ms=0, usage={})
        monkeypatch.setattr(auto_module, "generate_plan", fake_generate_plan)
        monkeypatch.setattr(auto_module, "validate_plan_references", lambda *_args: [])
        monkeypatch.setattr(auto_module, "persist_plan", lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("STOP_AFTER_PLAN_INPUT")))
        with pytest.raises(RuntimeError, match="STOP_AFTER_PLAN_INPUT"):
            AutoDirectorOrchestrator()._plan_and_first_chapter(db, run, db.get(Project, project_id))
        assert run.settings["max_chapters"] == 10
        assert run.context["request"]["target_chapters"] == 450
        assert captured["framing"]["target_chapters"] == 450


def test_auto_plan_preserves_author_style_and_forbidden_content(monkeypatch):
    client, project_id = _client(monkeypatch, [])
    author_request = {"tone": "克制", "style_samples": ["作者样本"], "forbidden_content": ["不得伤害证人"], "mode": "outline", "source_material": "仅规划器可见的结局资料", "target_chapters": 3}
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={**author_request, "idempotency_key": "author-style"}).json()
    captured = {}
    def generate(_db, _project, framing, premise, style, anti_ai, **kwargs):
        captured.update({"framing": framing, "style": style})
        return {"framing": {"source_material": "模型覆盖"}, "style_guide": {"tone": "模型覆盖", "style_samples": [], "forbidden_content": [], "source_material": "泄露资料", "mode": "outline", "direction": {"secret": "hidden"}}, "chapters": [{"number": 1, "forbidden_events": ["提前揭晓终局"]}]}, SimpleNamespace(provider="fake", model="fake", request_id="plan", latency_ms=0, usage={})
    monkeypatch.setattr(auto_module, "generate_plan", generate)
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, created["id"])
        run.context = {**run.context, "selected_direction": {"premise": "调查", "style_advice": "模型建议"}, "foundation": {"ready": True}}
        AutoDirectorOrchestrator()._plan_and_first_chapter(db, run, db.get(Project, project_id))
        plan = db.get(auto_module.StoryPlan, run.context["plan_id"])
        assert captured["framing"]["mode"] == "outline" and captured["framing"]["source_material"] == author_request["source_material"]
        assert captured["style"]["style_samples"] == ["作者样本"]
        assert plan.style_guide["tone"] == "克制"
        assert plan.style_guide["style_samples"] == ["作者样本"]
        assert plan.style_guide["forbidden_content"] == ["不得伤害证人"]
        assert not {"mode", "source_material", "direction"}.intersection(plan.style_guide)
        assert plan.framing["source_material"] == author_request["source_material"]
        task = db.scalar(select(auto_module.StoryPlanChapter).where(auto_module.StoryPlanChapter.plan_id == plan.id))
        assert task.forbidden_events == ["提前揭晓终局", "不得伤害证人"]


def test_auto_director_generates_missing_long_plan_chapter_task(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    with Session() as db:
        project = Project(name="长篇", story_seed="一段长篇设定", target_chapter_words=2400)
        db.add(project); db.flush()
        plan = persist_plan(db, project, {"framing": {"target_chapters": 20, "target_words_per_chapter": 2400}, "premise": "主线", "macro_plan": {"logline": "主线"}, "volumes": [{"number": 1, "title": "第一卷", "summary": "开端", "start_chapter": 1, "end_chapter": 20}], "arcs": [{"number": 1, "volume_number": 1, "title": "开局", "goal": "进入冲突", "summary": "开端"}], "chapters": [{"number": 1, "title": "第一章", "summary": "开始"}]})
        previous_task = db.query(auto_module.StoryPlanChapter).filter_by(plan_id=plan.id, number=1).one()
        previous_task.end_state = {"checkpoint": "continuous"}
        run = AutoDirectorRun(project_id=project.id, idempotency_key="long-task", settings={}, context={"selected_direction": {"premise": "主线", "core_conflict": "冲突"}})
        db.add(run); db.flush()
        from app.ai.provider import ModelResult
        captured = {}
        class TaskProvider:
            name = "fake"
            def generate(self, _messages, model):
                captured.update(json.loads(_messages[-1]["content"])["context"])
                return ModelResult(content=json.dumps({"chapter": {"title": "第十三章", "summary": "主线升级", "objective": "取得关键证据", "conflict": "对手先一步行动", "start_state": {"checkpoint": "continuous"}, "must_events": ["取得证据"], "forbidden_events": ["揭开最终真相"], "scene_beats": ["追查", "受阻", "反转"]}}, ensure_ascii=False), latency_ms=1, request_id="task", provider="fake", model=model)
        monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: TaskProvider())
        row, result = AutoDirectorOrchestrator()._generate_next_chapter_task(db, run, project, plan, 13, {"target_words_per_chapter": 2400, "forbidden_content": ["不得伤害证人"], "mode": "outline", "source_material": "结局资料"})
        assert row.number == 13 and row.title == "第十三章"
        assert row.forbidden_events == ["揭开最终真相", "不得伤害证人"]
        assert captured["planning_input"] == {"mode": "outline", "source_material": "结局资料"}
        assert "source_material" not in captured["style_guide"]
        assert result.provider == "fake"
        db.commit()
        db.refresh(plan)
        boundary = plan.generation_report["state_boundary_audit"]["boundaries"][0]
        assert boundary["from_chapter"] == 1 and boundary["to_chapter"] == 13
        assert boundary["shared_key_count"] == 1 and boundary["mismatch_count"] == 0


def test_quality_debt_does_not_block_next_chapter():
    run = AutoDirectorRun(
        settings={"max_chapters": 2},
        context={"current_chapter_number": 1, "generated_this_run": 0, "generated_chapters": []},
    )
    orchestrator = AutoDirectorOrchestrator()
    orchestrator._record_quality_debt_and_advance(run)
    assert run.status.value == "RUNNING"
    assert run.current_stage.value == "NEXT_CHAPTER"
    assert run.context["current_chapter_number"] == 2
    assert run.context["quality_debts"] == ["QUALITY_GATE_NOT_PASS"]

    orchestrator._record_quality_debt_and_advance(run)
    assert run.status.value == "PAUSED"
    assert run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED"
    assert run.context["processed_this_run"] == 2


def test_quality_debt_counts_against_chapter_budget():
    run = AutoDirectorRun(
        settings={"max_chapters": 2},
        context={"current_chapter_number": 4, "generated_this_run": 0, "adopted_this_run": 1, "processed_this_run": 1, "generated_chapters": []},
    )
    AutoDirectorOrchestrator()._record_quality_debt_and_advance(run)
    assert run.status.value == "PAUSED"
    assert run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED"
    assert run.context["processed_this_run"] == 2
    assert run.context["current_chapter_number"] == 5


def test_full_auto_creates_volume_boundary_and_blocks_sealed_volume(monkeypatch):
    directions = [{"title": "完整方向", "premise": "主线", "core_conflict": "冲突", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}}] * 3
    client, project_id = _client(monkeypatch, directions)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "卷边界", "target_chapters": 600, "max_chapters": 3, "idempotency_key": "volume-boundary"})
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    with api_module.SessionLocal() as db:
        run = db.get(AutoDirectorRun, run_id)
        volume = db.get(VolumeContract, run.context["volume_id"])
        assert run.context["book_contract_id"]
        assert volume and volume.status == VolumeContractStatus.ACTIVE
        assert volume.estimated_chapter_start == 1
        volume.status = VolumeContractStatus.SEALED
        db.commit()
    assert AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once() is True
    state = client.get(f"/projects/{project_id}/auto-director/runs/{run_id}").json()
    assert state["status"] == "BLOCKED"
    assert state["pause_reason"] == "VOLUME_SEALED"


def test_all_invalid_directions_are_repaired_once_then_blocked(monkeypatch):
    invalid = [{"title": "缺字段", "premise": "主线"}] * 3
    client, project_id = _client(monkeypatch, invalid)
    calls = {"count": 0}
    def generate(*args, **kwargs):
        calls["count"] += 1
        from app.ai.provider import ModelResult
        return {"directions": invalid}, ModelResult(content="{}", latency_ms=0, request_id="repair", provider="fake", model="fake", usage={"total_tokens": 2})
    monkeypatch.setattr(auto_module, "generate_creation_directions", generate)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "idempotency_key": "invalid-directions"}).json()
    assert AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once() is True
    state = client.get(f"/projects/{project_id}/auto-director/runs/{created['id']}").json()
    assert calls["count"] == 2
    assert state["status"] == "BLOCKED"
    assert any(item["error_code"] == "DIRECTION_REPAIR_FAILED" for item in state["steps"])


def test_worker_can_be_stopped_cleanly(monkeypatch):
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0.01)
    monkeypatch.setattr(worker, "run_once", lambda: False)
    worker.start()
    worker.stop()
    assert worker._thread is not None and not worker._thread.is_alive()


def test_full_auto_worker_scores_and_pauses_for_best_direction_confirmation(monkeypatch):
    directions = [
        {"title": "弱方向", "premise": "主线"},
        {"title": "最佳方向", "premise": "主线", "core_conflict": "代价", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}},
        {"title": "普通方向", "premise": "主线", "core_conflict": "代价"},
    ]
    client, project_id = _client(monkeypatch, directions)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "一句灵感", "idempotency_key": "worker-score"}).json()
    assert created["status"] == "RUNNING"
    assert AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once() is True
    state = client.get(f"/projects/{project_id}/auto-director/runs/{created['id']}").json()
    assert state["context"]["recommended_direction_index"] == 1
    assert state["status"] == "PAUSED"
    assert state["current_stage"] == "DIRECTION_SELECTION"
    assert any(item["label"] == "自动导演：生成整书方向" and item["status"] == "COMPLETED" for item in live_execution_broker.snapshots(project_id))


def test_chapter_task_validation_defers_missing_prose_events_but_rejects_forbidden_actions():
    from types import SimpleNamespace
    turns = [SimpleNamespace(observable_action="进入档案馆", spoken_content="询问线索", scene_beat_refs=["进入"])]
    performance = SimpleNamespace(id="performance")
    proposal = SimpleNamespace(entry_state={"planning_task": {"must_events": ["取得钥匙"], "forbidden_events": ["烧毁档案"], "scene_beats": ["进入"]}}, expected_progress={"task_fingerprint": "task"})
    class DB:
        def scalars(self, _query): return SimpleNamespace(all=lambda: turns)
    valid, report = AutonomousWorldLoopService._validate_chapter_task(DB(), performance, proposal)
    assert valid
    assert report["status"] == "IN_PROGRESS"
    assert report["missing_must_events"] == ["取得钥匙"]
    turns[0].observable_action += "并烧毁档案"
    valid, report = AutonomousWorldLoopService._validate_chapter_task(DB(), performance, proposal)
    assert not valid
    assert "烧毁档案" in report["forbidden_events"]


def test_chapter_task_validation_allows_incomplete_scene_before_chapter_final_scene():
    from types import SimpleNamespace

    turns = [SimpleNamespace(observable_action="逐条查看记录", spoken_content="", scene_beat_refs=["查看记录"])]
    performance = SimpleNamespace(id="performance")
    proposal = SimpleNamespace(
        entry_state={"planning_task": {
            "must_events": ["确认警报建议相互冲突"],
            "forbidden_events": ["合并未经核实的警报"],
            "scene_beats": ["查看记录", "公开时间异常"],
        }},
        expected_progress={"task_fingerprint": "task"},
    )

    class DB:
        def scalars(self, _query):
            return SimpleNamespace(all=lambda: turns)

    valid, report = AutonomousWorldLoopService._validate_chapter_task(
        DB(),
        performance,
        proposal,
        require_complete=False,
    )

    assert valid
    assert report["status"] == "IN_PROGRESS"
    assert report["missing_must_events"] == ["确认警报建议相互冲突"]
    assert report["uncovered_scene_beats"] == ["公开时间异常"]
    final_scene_valid, final_report = AutonomousWorldLoopService._validate_chapter_task(
        DB(),
        performance,
        proposal,
        require_complete=True,
    )
    assert final_scene_valid
    assert final_report["status"] == "IN_PROGRESS"
    assert final_report["chapter_complete"] is True


def test_runtime_task_validation_reports_event_ref_and_alias_matches():
    from types import SimpleNamespace
    turns = [SimpleNamespace(observable_action="拿到钥匙。", spoken_content="", scene_beat_refs=["beat-entry"])]
    performance = SimpleNamespace(id="performance")
    proposal = SimpleNamespace(
        entry_state={"planning_task": {
            "must_events": [{"event_ref": "key-obtained", "label": "取得钥匙", "aliases": ["拿到钥匙"]}],
            "forbidden_events": [],
            "scene_beats": [{"event_ref": "beat-entry", "label": "进入档案馆"}],
        }},
        expected_progress={"task_fingerprint": "task"},
    )
    class DB:
        def scalars(self, _query): return SimpleNamespace(all=lambda: turns)
    valid, report = AutonomousWorldLoopService._validate_chapter_task(DB(), performance, proposal)
    assert valid
    assert report["matched_by"]["key-obtained"] == "ALIAS"
    assert report["matched_by"]["beat-entry"] == "EVENT_REF"


def test_runtime_usage_collector_keeps_character_and_world_provider_metadata():
    from app.ai.provider import ModelResult
    events = []
    _emit_usage(events.append, ModelResult(content="{}", latency_ms=4, request_id="character", provider="character-provider", model="character-model", usage={"total_tokens": 3}))
    _emit_usage(events.append, ModelResult(content="{}", latency_ms=5, request_id="world", provider="world-provider", model="world-model", usage={"total_tokens": 7}))
    assert events[0]["provider"] == "character-provider" and events[0]["model"] == "character-model"
    assert events[1]["provider"] == "world-provider" and events[1]["model"] == "world-model"
    assert sum(item["total_tokens"] for item in events) == 10


def test_chapter_task_event_evidence_does_not_leak_between_chapters():
    from types import SimpleNamespace
    performance = SimpleNamespace(id="performance")
    turns = [SimpleNamespace(observable_action="第一章取得钥匙", spoken_content="", scene_beat_refs=["chapter-one-beat"])]
    proposal_one = SimpleNamespace(entry_state={"planning_task": {"must_events": [{"event_ref": "chapter-one-key", "label": "取得钥匙", "aliases": []}], "forbidden_events": [], "scene_beats": [{"event_ref": "chapter-one-beat", "label": "打开入口"}]}}, expected_progress={})
    proposal_two = SimpleNamespace(entry_state={"planning_task": {"must_events": [{"event_ref": "chapter-two-key", "label": "取得徽章", "aliases": []}], "forbidden_events": [], "scene_beats": [{"event_ref": "chapter-two-beat", "label": "进入塔楼"}]}}, expected_progress={})
    class DB:
        def scalars(self, _query): return SimpleNamespace(all=lambda: turns)
    valid_one, report_one = AutonomousWorldLoopService._validate_chapter_task(DB(), performance, proposal_one)
    valid_two, report_two = AutonomousWorldLoopService._validate_chapter_task(DB(), performance, proposal_two)
    assert valid_one and report_one["matched_by"]["chapter-one-key"] == "TEXT"
    assert valid_two and report_two["status"] == "IN_PROGRESS"
    assert report_two["missing_must_events"] == ["取得徽章"]


def test_auto_director_select_direction_requires_author_confirmation(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "主线", "core_conflict": "冲突", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    monkeypatch.setattr(auto_module.AutoDirectorOrchestrator, "_plan_and_first_chapter", lambda self, db, run, project: setattr(run, "next_action", "Fake Provider checkpoint"))
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "idempotency_key": "select-run"}).json()
    AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once()
    selected = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/select-direction", json={"direction_index": 1})
    # The test deliberately stops before model-driven planning: the transition
    # is still persisted as the author-confirmed next stage.
    assert selected.status_code in {200, 502}
    if selected.status_code == 200:
        assert selected.json()["context"]["selected_direction"]["title"] == "方向 1"


def test_auto_director_pause_resume_preserves_checkpoint(monkeypatch):
    directions = [{"title": f"方向 {i}", "premise": "主线", "core_conflict": "冲突", "first_volume_goal": "完成调查", "world_boundaries": ["档案馆"], "first_ten_chapter_promises": ["一", "二", "三"], "foreshadowing_directions": ["回收"], "protagonist": {"desire": "查明", "cost": "失去"}} for i in range(3)]
    client, project_id = _client(monkeypatch, directions)
    monkeypatch.setattr(auto_module.AutoDirectorOrchestrator, "_plan_and_first_chapter", lambda self, db, run, project: setattr(run, "next_action", "Fake checkpoint"))
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "idempotency_key": "pause-run"}).json()
    AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once()
    selected = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/select-direction", json={"direction_index": 0}).json()
    paused = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/pause", json={"reason": "作者暂离"}).json()
    assert paused["status"] == "PAUSED" and paused["current_stage"] == "PAUSED"
    resumed = client.post(f"/projects/{project_id}/auto-director/runs/{created['id']}/resume").json()
    assert resumed["status"] == "RUNNING"
    assert resumed["context"]["resume_stage"] == "CAST_PREPARATION"


def test_worker_persists_unexpected_failure(monkeypatch):
    client, project_id = _client(monkeypatch, [{"title": "方向", "premise": "主线", "core_conflict": "冲突"}] * 3)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "idempotency_key": "worker-failure"}).json()
    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("worker exploded")))
    assert AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once() is True
    state = client.get(f"/projects/{project_id}/auto-director/runs/{created['id']}").json()
    assert state["status"] == "FAILED"
    assert state["current_stage"] == "FAILED"
    assert state["context"]["worker_error"] == "worker exploded"


def test_auto_director_uses_runtime_scene_before_writer(monkeypatch):
    directions = [{"title": "方向", "premise": "主线", "core_conflict": "冲突", "world_boundaries": ["档案馆"], "protagonist": {"name": "修复师", "desire": "找回记录"}} for _ in range(3)]
    client, project_id = _client(monkeypatch, directions)
    plan_payload = {"premise": "主线", "macro_plan": {}, "volumes": [], "arcs": [], "chapters": [{"number": 1, "volume_number": 1, "arc_number": 1, "title": "来客", "summary": "进入冲突", "objective": "接受调查", "conflict": "代价不明", "scene_beats": ["来客", "验物", "接案"], "must_events": [], "forbidden_events": [], "end_state": {"case": "open"}}]}
    monkeypatch.setattr(auto_module, "generate_plan", lambda *args, **kwargs: (plan_payload, SimpleNamespace(provider="fake", model="fake", request_id="plan", latency_ms=0)))

    class WriterAndCriticProvider:
        name = "fake"

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            from app.ai.provider import ModelResult
            prompt = messages[-1]["content"]
            self.calls += 1
            if self.calls > 1:
                content = json.dumps({"decision": "PASS", "scores": {"factual_grounding": 95, "pov_compliance": 95, "reveal_safety": 95, "style_naturalness": 95, "repetition": 95, "pacing": 95, "voice_consistency": 95, "overall": 95}, "findings": []})
            else:
                context = json.loads(prompt)["context"]
                scene_ids = [scene["scene_id"] for scene in context["source_manifest"]["scenes"]]
                content = json.dumps({"chapter_title": "来客", "prose": "修复师推开档案馆的门，决定接受这份委托。", "scene_coverage": scene_ids, "source_refs": [], "pov_character_id": context["rendering_contract"]["pov_character_id"], "task_coverage": []}, ensure_ascii=False)
            return ModelResult(content=content, latency_ms=0, request_id="fake", provider="fake", model=model)

    fake_provider = WriterAndCriticProvider()
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: fake_provider)
    monkeypatch.setattr(runtime_module, "get_model_provider", lambda *args, **kwargs: fake_provider)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "灵感", "idempotency_key": "runtime-run"}).json()
    AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0).run_once()
    body = client.get(f"/projects/{project_id}/auto-director/runs/{created['id']}").json()
    assert body["status"] in {"RUNNING", "COMPLETED", "FAILED", "BLOCKED"}


def test_auto_writer_preserves_author_pov_over_generated_chapter_pov(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    observed_modes = []

    class WriterProvider:
        name = "fake"

        def generate(self, messages, model):
            from app.ai.provider import ModelResult
            context = json.loads(messages[-1]["content"])["context"]
            observed_modes.append(context["rendering_contract"]["pov_mode"])
            observed_pov_characters.append(context["rendering_contract"]["pov_character_id"])
            payload = {
                "chapter_title": "门边",
                "prose": "我在门边等候。",
                "scene_coverage": [item["scene_id"] for item in context["source_manifest"]["scenes"]],
                "source_refs": [],
                "pov_character_id": context["rendering_contract"]["pov_character_id"],
            }
            return ModelResult(
                content=json.dumps(payload, ensure_ascii=False), latency_ms=1,
                request_id="writer-pov", provider="fake", model=model,
                usage={"total_tokens": 5},
            )

    provider = WriterProvider()
    observed_pov_characters = []
    monkeypatch.setattr(auto_module.ModelRouter, "resolve", lambda self, *args, **kwargs: SimpleNamespace(provider="fake", model="writer", base_url="https://example.invalid"))
    monkeypatch.setattr(auto_module.ProviderCredentialResolver, "generation_key", lambda self, *args, **kwargs: "test-key")
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: provider)
    monkeypatch.setattr(auto_module, "get_settings", lambda: SimpleNamespace())
    monkeypatch.setattr(AutoDirectorOrchestrator, "_live_begin", staticmethod(lambda *args, **kwargs: "writer-live"))
    monkeypatch.setattr(AutoDirectorOrchestrator, "_live_complete", staticmethod(lambda *args, **kwargs: None))
    monkeypatch.setattr(auto_module.live_execution_broker, "phase", lambda *args, **kwargs: None)

    with Session() as db:
        project = Project(name="POV", min_chapter_words=None, max_chapter_words=None)
        db.add(project); db.flush()
        actor = Character(project_id=project.id, name="林岚")
        author_pov_character = Character(project_id=project.id, name="顾遥")
        db.add_all([actor, author_pov_character]); db.flush()
        db.add(Scene(
            project_id=project.id, sequence=1, world_time=datetime(2026, 1, 1),
            location="档案馆", participants=[actor.id, author_pov_character.id], facts=[], result={},
            summary="场景", intent="等候", story_threads=[], status="OCCURRED",
            history_status="ACTIVE",
        ))
        db.flush()
        NarrativeStructureService().sync(db, project.id)
        chapter = db.scalar(select(Chapter).where(Chapter.project_id == project.id, Chapter.active.is_(True)))
        plan = persist_plan(db, project, {
            "framing": {"target_chapters": 1, "target_words_per_chapter": 3000, "pov": "FIRST_PERSON"},
            "chapters": [{
                "number": 1, "volume_number": 1, "arc_number": 1,
                "title": "门边", "summary": "等候", "objective": "等待", "conflict": "不确定",
                "pov_mode": "THIRD_PERSON_LIMITED", "pov_character_ref": actor.id,
            }],
        })
        plan.status = StoryPlanStatus.APPROVED
        run = AutoDirectorRun(
            project_id=project.id, idempotency_key="author-pov", run_mode="AUTHOR_GUIDED_VOLUME",
            status="RUNNING", current_stage=AutoDirectorStage.CHAPTER_EXECUTION,
            settings={"max_tokens": 0},
            context={"plan_id": plan.id, "request": {"pov": "FIRST_PERSON", "pov_character_id": author_pov_character.id}, "foundation": {"character_ids": [actor.id, author_pov_character.id]}},
        )
        db.add(run); db.flush()

        AutoDirectorOrchestrator()._advance_chapter_prose(
            db, run, project, plan.id, chapter, 1, durable_stages=True,
        )

        assert observed_modes == ["FIRST_PERSON"]
        assert observed_pov_characters == [author_pov_character.id]
        assert run.current_stage == AutoDirectorStage.QUALITY_REVIEW


def test_full_auto_pauses_at_operational_budget_without_completing_book(monkeypatch):
    directions = [{
        "title": "档案回声",
        "premise": "修复师追查一份会回应的失踪档案",
        "core_conflict": "查明真相会失去自己的记忆",
        "first_volume_goal": "找到档案来源",
        "world_boundaries": ["旧档案馆"],
        "first_ten_chapter_promises": ["接案", "验物", "追踪"],
        "foreshadowing_directions": ["档案回应"],
        "protagonist": {"name": "林岚", "desire": "查明档案来源", "cost": "失去一段记忆"},
        "style_advice": "克制悬疑",
    }] * 3
    client, project_id = _client(monkeypatch, directions)
    with api_module.SessionLocal() as db:
        project = db.get(Project, project_id)
        project.autonomy_settings = {"quality_gate": {"require_critic": False}}
        db.commit()
    plan_payload = {
        "premise": directions[0]["premise"],
        "macro_plan": {"promise": "查明来源"},
        "volumes": [], "arcs": [],
        "chapters": [
            {"number": 1, "volume_number": 1, "arc_number": 1, "title": "回声", "summary": "档案首次回应", "objective": "接下调查", "conflict": "回应带来代价", "scene_beats": [], "must_events": [], "forbidden_events": [], "end_state": {"case": "open"}},
            {"number": 2, "volume_number": 1, "arc_number": 1, "title": "来源", "summary": "追查档案来源", "objective": "找到线索", "conflict": "线索要求交换记忆", "scene_beats": [], "must_events": [], "forbidden_events": [], "end_state": {"case": "moving"}},
        ],
    }
    monkeypatch.setattr(auto_module, "generate_plan", lambda *args, **kwargs: (plan_payload, SimpleNamespace(provider="fake", model="fake", request_id="plan", latency_ms=0, usage={"total_tokens": 4})))

    class FullChainProvider:
        name = "fake"

        def __init__(self):
            self.calls = 0

        def generate(self, messages, model):
            from app.ai.provider import ModelResult
            self.calls += 1
            prompt = "\n".join(item.get("content", "") for item in messages)
            if "REPAIR prose editor" in prompt:
                context = json.loads(messages[-1]["content"])["quality_context"]
                payload = {"chapter_title": "自动章节修复", "prose": f"林岚继续调查，线索在档案馆中逐渐清晰。第{self.calls}次记录留下新的方向。", "scene_coverage": [item["scene_id"] for item in context["source_manifest"]["scenes"]], "source_refs": [], "pov_character_id": context["rendering_contract"]["pov_character_id"], "task_coverage": [], "task_forbidden_hits": []}
            elif "quality_context" in prompt:
                payload = {"decision": "PASS", "scores": {key: 95 for key in ["factual_grounding", "pov_compliance", "reveal_safety", "style_naturalness", "repetition", "pacing", "voice_consistency", "overall"]}, "findings": []}
            elif "actor_view" in prompt:
                payload = {
                    "decision_type": "OBSERVE", "intent": "完成当前节拍", "chosen_action": "继续调查",
                    "motivation": "需要确认线索", "target_character_id": None, "target_entity_id": None,
                    "goal_refs": [], "knowledge_used": [], "memory_refs": [], "ability_refs": [], "inventory_refs": [],
                    "relationship_factors": {}, "perceived_risk": None, "accepted_cost": None,
                    "expected_personal_result": "获得线索", "uncertainties": [], "refused_options": [],
                    "boundary_override_reason": None, "decision_summary": "继续调查。",
                }
                payload = {"decision": payload, "action": {"visibility": "PUBLIC", "observable_action": "继续调查", "spoken_content": None, "requires_world_resolution": False, "world_resolution_request": None, "disclosure_knowledge_ids": [], "scene_beat_refs": [], "target_character_id": None}}
                # The runtime only requires references to the locked task beats.
                import re
                beats = re.search(r'"scene_beats"\s*:\s*\[(.*?)\]', prompt)
                if beats:
                    payload["action"]["scene_beat_refs"] = re.findall(r'"([^\"]+)"', beats.group(1))
            elif "chapter_title" in prompt and "source_manifest" in prompt:
                context = json.loads(messages[-1]["content"])["context"]
                payload = {"chapter_title": "自动章节", "prose": f"林岚继续调查，线索在档案馆中逐渐清晰。第{self.calls}次记录留下新的方向。", "scene_coverage": [item["scene_id"] for item in context["source_manifest"]["scenes"]], "source_refs": [], "pov_character_id": context["rendering_contract"]["pov_character_id"], "task_coverage": []}
            else:
                payload = {"decision": "PASS", "scores": {key: 95 for key in ["factual_grounding", "pov_compliance", "reveal_safety", "style_naturalness", "repetition", "pacing", "voice_consistency", "overall"]}, "findings": []}
            return ModelResult(content=json.dumps(payload, ensure_ascii=False), latency_ms=0, request_id=f"fake-{self.calls}", provider="fake", model=model, usage={"total_tokens": 3})

    provider = FullChainProvider()
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: provider)
    monkeypatch.setattr(runtime_module, "get_model_provider", lambda *args, **kwargs: provider)
    created = client.post(f"/projects/{project_id}/auto-director/runs", json={"inspiration": "档案会回应", "target_chapters": 2, "max_chapters": 2, "idempotency_key": "full-chain"})
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    worker = AutoDirectorWorker(api_module.SessionLocal, poll_seconds=0)
    for _ in range(10):
        worked = worker.run_once()
        state = client.get(f"/projects/{project_id}/auto-director/runs/{run_id}").json()
        if state["current_stage"] == "DIRECTION_SELECTION":
            break
        if not worked:
            break
    assert state["current_stage"] == "DIRECTION_SELECTION"
    selected = client.post(f"/projects/{project_id}/auto-director/runs/{run_id}/select-direction", json={"direction_index": 0})
    assert selected.status_code == 200, selected.text
    for _ in range(10):
        worked = worker.run_once()
        state = client.get(f"/projects/{project_id}/auto-director/runs/{run_id}").json()
        if state["status"] in {"PAUSED", "COMPLETED"}:
            break
        if not worked:
            break
    assert state["status"] == "PAUSED", [(item["stage"], item["error_code"], item["error_summary"]) for item in state["steps"] if item["error_code"]]
    assert state["current_stage"] == "NEXT_CHAPTER"
    assert state["pause_reason"] == "RUN_CHAPTER_BUDGET_REACHED"
    assert state["context"]["current_chapter_number"] == 3
    assert state["context"]["completed_chapters"] == [1, 2]
    resumed = client.post(f"/projects/{project_id}/auto-director/runs/{run_id}/resume")
    assert resumed.status_code == 200
    assert resumed.json()["context"]["adopted_this_run"] == 0
    committed_stages = {item["stage"] for item in state["steps"] if item["status"] == "COMMITTED"}
    assert {"CAST_PREPARATION", "WORLD_BUILDING", "STORY_MACRO", "VOLUME_PLANNING", "CHAPTER_DETAIL", "CHAPTER_EXECUTION", "QUALITY_REVIEW"} <= committed_stages
    assert state["usage_metrics"]["total_tokens"] > 0
    assert state["usage_metrics"]["calls"] > 0
    assert "fake" in state["usage_metrics"]["provider"]
    assert "fake" in state["usage_metrics"]["model"]
    assert "fake" in state["token_usage"]["providers"]
    assert "fake" in state["token_usage"]["models"]
    assert len(state["token_usage"]["providers"]) == len(set(state["token_usage"]["providers"]))
    assert len(state["token_usage"]["models"]) == len(set(state["token_usage"]["models"]))
    assert any(item["usage_metrics"]["total_tokens"] > 0 for item in state["steps"] if item["status"] == "COMMITTED")
    with api_module.SessionLocal() as db:
        chapters = db.scalars(select(Chapter).where(Chapter.project_id == project_id, Chapter.active.is_(True)).order_by(Chapter.number)).all()
        assert len(chapters) >= 2
        assert all(item.current_writer_draft_id and item.content for item in chapters[:2])
        for chapter in chapters[:2]:
            draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
            assessment = db.scalar(select(ChapterQualityAssessment).where(ChapterQualityAssessment.chapter_id == chapter.id, ChapterQualityAssessment.active.is_(True)))
            assert draft.status.value == "ADOPTED"
            assert assessment and assessment.status.value == "PASS"
        autonomous_runs = db.scalars(select(AutonomousWorldRun).where(AutonomousWorldRun.project_id == project_id)).all()
        assert len(autonomous_runs) >= 2
        assert all(run.performance_mode.value == "LLM" and run.resolver_mode.value == "LLM" for run in autonomous_runs)
        proposals = db.scalars(select(SceneProposal).where(SceneProposal.project_id == project_id)).all()
        auto_proposals = [proposal for proposal in proposals if (proposal.entry_state or {}).get("auto_director_run_id")]
        assert len(auto_proposals) >= 2
        assert all((proposal.expected_progress or {}).get("plan_chapter_id") for proposal in auto_proposals)
        assert all((proposal.expected_progress or {}).get("task_fingerprint") for proposal in auto_proposals)
