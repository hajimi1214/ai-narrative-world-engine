from __future__ import annotations

from fastapi.testclient import TestClient
import json
import re
import pytest
from types import SimpleNamespace
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.api as api_module
import app.auto_director as auto_module
import app.runtime as runtime_module
from app.auto_director_worker import AutoDirectorWorker
from app.db import Base
from app.main import app
from app.models import AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep, AutoDirectorStepStatus, BookContract, Chapter, ChapterPlanningWindow, ChapterQualityAssessment, ChapterWriterDraft, ChapterWorldBranch, Character, CharacterKnowledge, ChapterWindowStatus, EntityType, ForeshadowingLedger, ForeshadowingStatus, KnowledgeStatus, Project, StoryPlan, StoryPlanChapter, StoryPlanStatus, StoryPlanVolume, VolumeContinuitySnapshot, VolumeContract, VolumeContractStatus, WorldEntity


def _setup(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    with Session() as db:
        project = Project(name="作者卷级测试", story_seed="主角寻找失踪的记忆")
        db.add(project); db.commit(); project_id = project.id
    monkeypatch.setattr(api_module, "SessionLocal", Session)
    def plan_window(db, project, framing, premise, style_guide, anti_ai_rules, **kwargs):
        return ({"chapters": [{"number": number, "title": f"档案调查{number}", "summary": "修复师核对失踪档案中的线索", "objective": "核对档案上的旧印记", "conflict": "档案管理员拒绝提供原件", "scene_beats": ["检查档案并比对旧印记", "向管理员追问原件去向"], "must_events": [], "forbidden_events": []} for number in range(1, framing["target_chapters"] + 1)]}, SimpleNamespace(provider="fake", model="fake", request_id="window-plan", latency_ms=0, usage={"total_tokens": 4}))
    monkeypatch.setattr(auto_module, "generate_plan", plan_window)
    return TestClient(app), Session, project_id


def _world_information_checkpoint(Session, project_id, *, with_resolution=False):
    """Build an isolated, empty chapter branch paused at one world-resolution step."""
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.formal_state import FormalStateIdentityService
    from app.models import (
        ActionVisibility,
        AutoDirectorRunStatus,
        AutoDirectorStage,
        AutoDirectorStepStatus,
        AutonomousRunStatus,
        AutonomousStepStatus,
        AutonomousWorldStep,
        BookContract,
        ChapterPlanningWindow,
        ChapterStructureStatus,
        ChapterWindowStatus,
        ChapterWorldBranch,
        ChapterWorldBranchStatus,
        CharacterDecision,
        CharacterDecisionType,
        CharacterDecisionStatus,
        PerformanceMode,
        PerformanceStatus,
        ProposalStatus,
        ProposalType,
        ResolutionOutcome,
        ResolutionStatus,
        ResolverMode,
        ScenePerformance,
        ScenePerformanceTurn,
        SceneProposal,
        StoryPlan,
        StoryPlanChapter,
        StoryPlanStatus,
        VolumeContract,
        VolumeContractStatus,
        WorldResolution,
    )
    from app.autonomy import AutonomousWorldLoopService

    with Session() as db:
        project = db.get(Project, project_id)
        character = Character(project_id=project_id, name="隔离测试角色")
        db.add(character)
        db.flush()

        book_contract = BookContract(
            project_id=project_id,
            title="synthetic fixture",
            premise="synthetic fixture only",
        )
        db.add(book_contract)
        db.flush()
        volume = VolumeContract(
            project_id=project_id,
            book_contract_id=book_contract.id,
            volume_number=1,
            status=VolumeContractStatus.ACTIVE,
            estimated_chapter_start=6,
            estimated_chapter_end=6,
        )
        db.add(volume)
        db.flush()
        window = ChapterPlanningWindow(
            project_id=project_id,
            volume_id=volume.id,
            start_chapter_number=6,
            end_chapter_number=6,
            status=ChapterWindowStatus.ACTIVE,
        )
        db.add(window)
        db.flush()

        plan = StoryPlan(
            project_id=project_id,
            version=1,
            status=StoryPlanStatus.APPROVED,
            framing={},
            premise="synthetic fixture",
            source_fingerprint="fixture-plan-fingerprint",
        )
        db.add(plan)
        db.flush()
        task = StoryPlanChapter(
            project_id=project_id,
            plan_id=plan.id,
            number=6,
            volume_number=1,
            arc_number=1,
            title="fixture chapter",
            summary="synthetic only",
            objective="verify a synthetic clue",
            conflict="synthetic conflict",
            scene_beats=[],
            status="LOCKED",
            locked=True,
        )
        db.add(task)
        db.flush()

        parent = AutoDirectorRun(
            project_id=project_id,
            idempotency_key="world-context-parent-run",
            status=AutoDirectorRunStatus.FAILED,
            current_stage=AutoDirectorStage.FAILED,
            run_mode="AUTHOR_GUIDED_VOLUME",
            pause_reason="CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
            settings={"max_retries": 2},
            context={
                "book_contract_id": book_contract.id,
                "volume_id": volume.id,
                "window_id": window.id,
                "plan_id": plan.id,
                "plan_chapter_id": task.id,
                "current_chapter_number": 6,
                "execute_window": True,
            },
        )
        db.add(parent)
        db.flush()

        branch = ChapterWorldBranch(
            project_id=project_id,
            run_id=parent.id,
            chapter_number=6,
            status=ChapterWorldBranchStatus.OPEN,
            base_world_fingerprint=FormalStateIdentityService().current(db, project_id)[0],
            base_history_fingerprint=DirectorContextBuilder().build(db, project_id)["current_history_fingerprint"],
            current_fingerprint="pending",
            state_overrides={},
            staged_cognition={},
            state_changes=[],
            scene_ids=[],
            performance_ids=[],
        )
        db.add(branch)
        db.flush()
        chapter = Chapter(
            project_id=project_id,
            world_branch_id=branch.id,
            pending_world_branch_id=branch.id,
            number=6,
            source_scene_ids=[],
            content=None,
            word_count=0,
            quality_report={},
            status="DRAFT",
            active=True,
            structure_status=ChapterStructureStatus.PROVISIONAL,
            structure_fingerprint="fixture-chapter-shell",
        )
        db.add(chapter)
        db.flush()
        branch.chapter_id = chapter.id
        parent.current_chapter_id = chapter.id

        checkpoint = AutoDirectorStep(
            run_id=parent.id,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=1,
            input_fingerprint="fixture-parent-checkpoint",
            error_code="CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
            error_summary="synthetic checkpoint",
        )
        db.add(checkpoint)
        db.flush()
        parent.context = {
            **parent.context,
            "chapter_world_branch_id": branch.id,
            "failed_step_id": checkpoint.id,
            "autonomous_run_ids": [],
        }

        proposal = SceneProposal(
            project_id=project_id,
            context_fingerprint="fixture-proposal-context",
            proposal_type=ProposalType.CHARACTER_DRIVEN,
            participants=[character.id],
            scene_goal="synthetic unresolved action",
            director_reasoning_summary="synthetic proposal",
            status=ProposalStatus.APPROVED,
        )
        db.add(proposal)
        db.flush()
        performance = ScenePerformance(
            project_id=project_id,
            scene_proposal_id=proposal.id,
            take_number=1,
            proposal_context_fingerprint=proposal.context_fingerprint,
            mode=PerformanceMode.HEURISTIC,
            status=PerformanceStatus.AWAITING_WORLD,
            participant_order=[character.id],
            active_participant_ids=[character.id],
            max_turns=1,
            turn_count=1,
            stop_reason="WORLD_INFORMATION_MISSING",
        )
        db.add(performance)
        db.flush()
        decision = CharacterDecision(
            project_id=project_id,
            scene_proposal_id=proposal.id,
            character_id=character.id,
            context_fingerprint="fixture-decision-context",
            decision_type=CharacterDecisionType.INVESTIGATE,
            intent="inspect synthetic record",
            chosen_action="inspect synthetic record",
            motivation="synthetic test motivation",
            decision_summary="synthetic decision",
            status=CharacterDecisionStatus.VALID,
        )
        db.add(decision)
        db.flush()
        turn = ScenePerformanceTurn(
            project_id=project_id,
            performance_id=performance.id,
            sequence=1,
            actor_character_id=character.id,
            actor_context_fingerprint="fixture-actor-context",
            character_decision_id=decision.id,
            action_visibility=ActionVisibility.PUBLIC,
            observable_action="inspect synthetic record",
            requires_world_resolution=True,
            world_resolution_request={"kind": "INSPECT", "description": "synthetic"},
        )
        db.add(turn)
        db.flush()

        runtime = AutonomousWorldLoopService().create_run(
            db,
            project_id,
            scene_budget=1,
            max_turns_per_scene=1,
            config={
                "auto_director_run_id": parent.id,
                "plan_id": plan.id,
                "plan_chapter_id": task.id,
                "chapter_number": 6,
                "chapter_world_branch_id": branch.id,
            },
        )
        runtime.status = AutonomousRunStatus.PAUSED
        runtime.active = False
        runtime.stop_reason = "WORLD_INFORMATION_MISSING"
        runtime.last_error_code = "WORLD_INFORMATION_MISSING"

        runtime_step = AutonomousWorldStep(
            project_id=project_id,
            run_id=runtime.id,
            ordinal=1,
            status=AutonomousStepStatus.PAUSED,
            request_key="fixture-world-resolution",
            request_offset=0,
            stage="WORLD_RESOLUTION",
            scene_sequence_before=0,
            world_fingerprint_before=runtime.current_world_fingerprint,
            proposal_id=proposal.id,
            performance_id=performance.id,
            turn_count=1,
            stop_reason="WORLD_INFORMATION_MISSING",
            error_code="WORLD_INFORMATION_MISSING",
        )
        db.add(runtime_step)
        # The pending performance belongs to the autonomous step; branch
        # membership is recorded only after a scene is successfully staged.
        branch.performance_ids = []
        branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
        parent.context = {
            **parent.context,
            "autonomous_run_ids": [runtime.id],
        }

        resolution = None
        if with_resolution:
            resolution = WorldResolution(
                project_id=project_id,
                performance_id=performance.id,
                performance_turn_id=turn.id,
                resolver_mode=ResolverMode.HEURISTIC,
                world_context_fingerprint="fixture-resolution-context",
                status=ResolutionStatus.UNRESOLVED,
                outcome=ResolutionOutcome.UNRESOLVED,
                outcome_summary="synthetic unresolved result",
                objective_facts=[],
                state_effects=[],
                missing_information=["synthetic missing information"],
            )
            db.add(resolution)
        db.commit()

        return SimpleNamespace(
            parent_id=parent.id,
            checkpoint_id=checkpoint.id,
            plan_id=plan.id,
            task_id=task.id,
            branch_id=branch.id,
            chapter_id=chapter.id,
            runtime_id=runtime.id,
            runtime_step_id=runtime_step.id,
            proposal_id=proposal.id,
            performance_id=performance.id,
            turn_id=turn.id,
            resolution_id=resolution.id if resolution else None,
            project_id=project_id,
            branch_fingerprint=branch.current_fingerprint,
            checkpoint_attempt=checkpoint.attempt,
        )


def _world_information_payload(client, checkpoint, *, decision="PRESERVE_UNRESOLVED_NOOP"):
    """Use the public checkpoint snapshot so tests do not duplicate CAS hashing."""
    response = client.get(
        f"/projects/{checkpoint.project_id}/author-guided-volume/runs/{checkpoint.parent_id}"
    )
    assert response.status_code == 200, response.text
    snapshot = response.json()["world_resolution_checkpoint"]
    assert snapshot["available"] is True, snapshot
    assert snapshot["contract_version"] == "author-guided-world-resolution.v1"
    return {
        **{key: value for key, value in snapshot.items() if key != "available"},
        "decision": decision,
        "chapter_guidance": "在证据不足时保留未知，不推断未证实的历史原因。",
    }


def _world_information_snapshot(Session, checkpoint):
    from app.models import AuthorGuidance, AutoDirectorRun, AutoDirectorStep, AutonomousWorldRun, Chapter, ChapterWorldBranch, ChapterWriterDraft, WorldResolution

    with Session() as db:
        parent = db.get(AutoDirectorRun, checkpoint.parent_id)
        parent_step = db.get(AutoDirectorStep, checkpoint.checkpoint_id)
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        runtime = db.get(AutonomousWorldRun, checkpoint.runtime_id)
        chapter = db.get(Chapter, checkpoint.chapter_id)
        return {
            "parent_status": parent.status.value,
            "parent_stage": parent.current_stage.value,
            "parent_pause_reason": parent.pause_reason,
            "parent_context": dict(parent.context or {}),
            "parent_claim": parent.worker_claim_token,
            "parent_lease": parent.worker_lease_until,
            "parent_step_status": parent_step.status.value,
            "parent_step_attempt": parent_step.attempt,
            "branch_status": branch.status.value,
            "branch_fingerprint": branch.current_fingerprint,
            "branch_overrides": dict(branch.state_overrides or {}),
            "branch_state_changes": list(branch.state_changes or []),
            "branch_scenes": list(branch.scene_ids or []),
            "runtime_status": runtime.status.value,
            "runtime_active": runtime.active,
            "guidance_count": db.query(AuthorGuidance).filter(AuthorGuidance.project_id == checkpoint.project_id).count(),
            "draft_count": db.query(ChapterWriterDraft).filter(ChapterWriterDraft.chapter_id == checkpoint.chapter_id).count(),
            "resolution_count": db.query(WorldResolution).filter(WorldResolution.performance_turn_id == checkpoint.turn_id).count(),
            "chapter_draft_id": chapter.current_writer_draft_id,
        }


def _inject_eligible_world_resolution_preflight(monkeypatch):
    import app.routes.author_guided_volume as author_route

    monkeypatch.setattr(author_route, "_world_resolution_cost_preflight", lambda *_args, **_kwargs: {
        "version": author_route.WORLD_RESOLUTION_COST_PREFLIGHT_VERSION,
        "eligible": True,
        "reason_code": "READY_FOR_SINGLE_REQUEST",
        "in_flight_call": False,
    })


def test_world_resolution_cost_preflight_reuses_exact_resolver_messages(monkeypatch, tmp_path):
    import app.routes.author_guided_volume as author_route
    from app.character_mind import ContextBudgetController
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.models import AutoDirectorRun, AutonomousWorldRun, ProjectModelConfig, SceneProposal
    from app.world_resolution import LLMWorldResolver, WorldResolutionContextBuilder

    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": project_id}),
        encoding="utf-8",
    )
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    private_base_url = "https://user:secret@preflight.invalid/v1?api_key=SYNTHETIC_SECRET#frag"
    monkeypatch.setattr(author_route, "get_settings", lambda: SimpleNamespace(
        ai_provider="openai_compatible",
        ai_base_url=private_base_url,
        ai_world_model="synthetic-world-model",
        ai_max_output_tokens=2048,
    ))

    with Session() as db:
        runtime = db.get(AutonomousWorldRun, checkpoint.runtime_id)
        runtime.resolver_mode = "LLM"
        proposal = db.get(SceneProposal, checkpoint.proposal_id)
        proposal.scene_goal = "SYNTHETIC_PRIVATE_SCENE_GOAL"
        proposal.director_reasoning_summary = "SYNTHETIC_PRIVATE_DIRECTOR_NOTE"
        db.add(ProjectModelConfig(
            project_id=project_id,
            provider="openai_compatible",
            single_model_mode=False,
            world_model="synthetic-world-model",
            max_retries=2,
        ))
        db.commit()
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        target = author_route._world_resolution_target(db, run, lock_resolution=False)
        ChapterWorldBranchService().activate(db, target["branch"])
        context = WorldResolutionContextBuilder().build(
            db,
            target["performance"],
            target["turn"],
            proposal,
            target["turn"].world_resolution_request,
        )
        expected_messages = LLMWorldResolver.messages_for_context(context)
        expected_tokens = max(1, ContextBudgetController.estimate_tokens(expected_messages))

    before = _world_information_snapshot(Session, checkpoint)
    ledger_preview = {
        "eligible": True,
        "reason_code": "READY_FOR_SINGLE_REQUEST",
        "in_flight_call": False,
        "limit_cny": 999,
        "request_reserve_cny": 999,
        "private_ledger_marker": "SYNTHETIC_PRIVATE_LEDGER_DETAIL",
    }
    preview_arguments = {}

    def fake_preview(workspace_path, *, project_id, **request):
        preview_arguments.update(request)
        assert workspace_path == workspace.resolve()
        assert project_id == checkpoint.project_id
        return ledger_preview

    monkeypatch.setattr(author_route, "preview_capability_reservation", fake_preview)
    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information/preflight"
    )

    assert response.status_code == 200, response.text
    result = response.json()
    assert result == {
        "version": "world-resolver-cost-preflight-v1",
        "applies_to": "当前暂停运行的第一个待恢复 WORLD resolver 请求；仅为请求前的点时预检。",
        "eligible": True,
        "reason_code": "READY_FOR_SINGLE_REQUEST",
        "estimated_input_tokens": expected_tokens,
        "provider": "openai_compatible",
        "base_url": "https://preflight.invalid",
        "model": "synthetic-world-model",
        "provider_retry_limit": 2,
        "max_output_tokens": 2048,
        "has_claim": False,
        "lease_active": False,
        "in_flight_call": False,
    }
    assert preview_arguments == {
        "provider": "openai_compatible",
        "base_url": private_base_url,
        "model": "synthetic-world-model",
        "provider_retry_limit": 2,
        "estimated_input_tokens": expected_tokens,
        "max_output_tokens": 2048,
    }
    assert all(
        marker not in response.text
        for marker in (
            "SYNTHETIC_PRIVATE_SCENE_GOAL",
            "SYNTHETIC_PRIVATE_DIRECTOR_NOTE",
            "SYNTHETIC_PRIVATE_LEDGER_DETAIL",
            "limit_cny",
            "request_reserve_cny",
            "user:",
            "SYNTHETIC_SECRET",
            "api_key",
            "#frag",
        )
    )

    ledger_preview.update({
        "eligible": False,
        "reason_code": "CALL_ALREADY_IN_FLIGHT",
        "in_flight_call": True,
    })
    in_flight_response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information/preflight"
    )
    assert in_flight_response.status_code == 200, in_flight_response.text
    assert in_flight_response.json()["eligible"] is False
    assert in_flight_response.json()["reason_code"] == "CALL_ALREADY_IN_FLIGHT"
    assert in_flight_response.json()["in_flight_call"] is True
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_resolution_cost_preflight_rejects_ineligible_run_without_estimate(monkeypatch):
    import app.routes.author_guided_volume as author_route
    from app.models import AutoDirectorRun

    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        run.pause_reason = "USER_PAUSED"
        db.commit()

    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information/preflight"
    )

    assert response.status_code == 200, response.text
    result = response.json()
    assert result["eligible"] is False
    assert result["reason_code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"
    assert result["estimated_input_tokens"] is None
    assert result["provider"] is None and result["model"] is None
    assert result["in_flight_call"] is False


def _inject_committed_row_before_cas(monkeypatch, Session, model, insert):
    """Simulate an external writer after the route snapshot and before one CAS."""
    import app.routes.author_guided_volume as author_route

    original = author_route._cas_touch
    injected = {"done": False}

    def race_before_cas(db, cas_model, conditions, values=None):
        if cas_model is model and not injected["done"]:
            injected["done"] = True
            # Release the route's SQLite transaction so a separate session can
            # commit the concurrent row before the conditional statement runs.
            db.rollback()
            with Session() as concurrent_db:
                insert(concurrent_db)
                concurrent_db.commit()
        return original(db, cas_model, conditions, values)

    monkeypatch.setattr(author_route, "_cas_touch", race_before_cas)
    return injected


def test_author_can_preserve_unresolved_information_at_exact_checkpoint(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 200, response.text
    with Session() as db:
        from app.chapter_world_branch import ChapterWorldBranchService
        from app.models import (
            AuthorGuidance,
            AutoDirectorRun,
            AutoDirectorRunStatus,
            AutoDirectorStage,
            AutoDirectorStep,
            AutoDirectorStepStatus,
            ChapterWorldBranch,
            AutonomousWorldRun,
            AutonomousRunStatus,
            WorldResolution,
        )

        parent = db.get(AutoDirectorRun, checkpoint.parent_id)
        parent_step = db.get(AutoDirectorStep, checkpoint.checkpoint_id)
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        runtime = db.get(AutonomousWorldRun, checkpoint.runtime_id)
        policy = parent.context["author_unresolved_world_resolution_policy"]
        confirmation_service = ChapterWorldBranchService()

        assert parent.status == AutoDirectorRunStatus.RUNNING
        assert parent.current_stage == AutoDirectorStage.CHAPTER_WINDOW_EXECUTION
        assert parent.pause_reason is None
        assert parent.context["chapter_continuation_guidance"] == payload["chapter_guidance"]
        assert parent.context["chapter_continuation_guidance_chapter"] == 6
        assert policy["decision"] == "PRESERVE_UNRESOLVED_NOOP"
        assert policy["chapter_number"] == 6
        assert policy["branch_id"] == branch.id
        assert policy["autonomous_run_id"] == runtime.id
        assert policy["mode"] == "NO_OP_WHEN_NO_FACTS_OR_EFFECTS"
        assert policy["reason_code"] == "AUTHOR_CONFIRMED_PRESERVE_UNRESOLVED_FACTS"
        assert policy["performance_id"] == checkpoint.performance_id
        assert policy["performance_turn_id"] == checkpoint.turn_id
        assert confirmation_service.has_confirmed_world_resolution_context(
            branch, checkpoint.performance_id, checkpoint.turn_id,
        )
        assert branch.status.value == "OPEN"
        assert branch.scene_ids == [] and branch.state_changes == []
        assert runtime.status == AutonomousRunStatus.PAUSED
        assert parent_step.status == AutoDirectorStepStatus.FAILED
        assert parent_step.attempt == 1
        assert "one_shot_retry_overrides" not in (parent.context or {})
        guidance = db.query(AuthorGuidance).filter(
            AuthorGuidance.project_id == project_id,
            AuthorGuidance.author_note == payload["chapter_guidance"],
            AuthorGuidance.affected_scope == "CHAPTER",
        ).one()
        assert guidance.analysis["decision"] == "PRESERVE_UNRESOLVED_NOOP"
        assert guidance.analysis["performance_id"] == checkpoint.performance_id
        assert guidance.analysis["performance_turn_id"] == checkpoint.turn_id
        assert db.query(WorldResolution).filter(
            WorldResolution.performance_turn_id == checkpoint.turn_id,
        ).count() == 0


def test_author_can_preserve_existing_unresolved_no_facts_result(monkeypatch):
    monkeypatch.delenv("TIDAL_ECHO_WORKSPACE_ROOT", raising=False)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id, with_resolution=True)
    preflight = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information/preflight"
    )
    assert preflight.status_code == 200, preflight.text
    assert preflight.json()["reason_code"] == "WORLD_RESOLVER_PROVIDER_NOT_REQUIRED"
    assert preflight.json()["eligible"] is True

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=_world_information_payload(client, checkpoint),
    )

    assert response.status_code == 200, response.text
    assert response.json()["world_resolution_decision"] == "PRESERVE_UNRESOLVED_NOOP"
    assert response.json()["world_resolution_performance_id"] == checkpoint.performance_id
    assert response.json()["world_resolution_performance_turn_id"] == checkpoint.turn_id
    with Session() as db:
        from app.models import AutoDirectorRun, WorldResolution

        policy = db.get(AutoDirectorRun, checkpoint.parent_id).context["author_unresolved_world_resolution_policy"]
        resolution = db.get(WorldResolution, checkpoint.resolution_id)
        assert policy["performance_id"] == resolution.performance_id
        assert policy["performance_turn_id"] == resolution.performance_turn_id
        assert resolution.status.value == "UNRESOLVED"
        assert resolution.missing_information
        assert resolution.objective_facts == [] and resolution.state_effects == []


@pytest.mark.parametrize("contract_version", [None, "author-guided-world-resolution.v0"])
def test_world_information_rejects_unsupported_contract_without_writes(monkeypatch, contract_version):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    if contract_version is None:
        payload.pop("contract_version")
    else:
        payload["contract_version"] = contract_version
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_CONTRACT_UNSUPPORTED"
    assert _world_information_snapshot(Session, checkpoint) == before


@pytest.mark.parametrize("preflight_state", ["ineligible", "unknown", "bad_version"])
def test_world_information_spend_preflight_fails_closed_without_writes(monkeypatch, preflight_state):
    import app.routes.author_guided_volume as author_route

    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    before = _world_information_snapshot(Session, checkpoint)

    preflight = {
        "version": author_route.WORLD_RESOLUTION_COST_PREFLIGHT_VERSION,
        "eligible": False,
        "reason_code": "SPEND_CONTROL_UNAVAILABLE" if preflight_state == "unknown" else "BUDGET_EXCEEDED",
        "in_flight_call": False,
    }
    if preflight_state == "bad_version":
        preflight["version"] = "world-resolver-cost-preflight-v0"
        preflight["eligible"] = True
    monkeypatch.setattr(author_route, "_world_resolution_cost_preflight", lambda *_args, **_kwargs: preflight)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SPEND_PREFLIGHT_BLOCKED"
    assert _world_information_snapshot(Session, checkpoint) == before


@pytest.mark.parametrize(
    ("field", "expected_code"),
    [
        ("expected_checkpoint_id", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("expected_branch_fingerprint", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("expected_resolution_fingerprint", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("autonomous_run_id", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("performance_id", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("performance_turn_id", "WORLD_RESOLUTION_SNAPSHOT_STALE"),
        ("branch_id", "WORLD_RESOLUTION_NOT_ELIGIBLE"),
        ("chapter_number", "WORLD_RESOLUTION_NOT_ELIGIBLE"),
    ],
)
def test_world_information_compare_and_set_rejects_stale_snapshot_without_writes(monkeypatch, field, expected_code):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    payload[field] = 7 if field == "chapter_number" else f"stale:{payload[field]}"
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == expected_code
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_information_confirmation_is_idempotency_guarded(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    url = f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information"
    first = client.post(url, json=payload)
    assert first.status_code == 200, first.text
    before_duplicate = _world_information_snapshot(Session, checkpoint)

    duplicate = client.post(url, json=payload)

    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["detail"]["code"] == "WORLD_RESOLUTION_ALREADY_CONFIRMED"
    assert _world_information_snapshot(Session, checkpoint) == before_duplicate


def test_world_information_route_rejects_ambiguous_pending_runtime_steps(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    with Session() as db:
        from app.models import AutonomousStepStatus, AutonomousWorldStep

        original = db.get(AutonomousWorldStep, checkpoint.runtime_step_id)
        db.add(AutonomousWorldStep(
            project_id=project_id,
            run_id=checkpoint.runtime_id,
            ordinal=original.ordinal + 1,
            status=AutonomousStepStatus.PAUSED,
            request_key="fixture-world-resolution-duplicate",
            request_offset=0,
            stage="WORLD_RESOLUTION",
            scene_sequence_before=0,
            world_fingerprint_before=original.world_fingerprint_before,
            proposal_id=original.proposal_id,
            performance_id=original.performance_id,
            turn_count=1,
            stop_reason="WORLD_INFORMATION_MISSING",
            error_code="WORLD_INFORMATION_MISSING",
        ))
        db.commit()
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_UNIQUE"
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_information_route_rejects_multiple_matching_autonomous_runs(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    with Session() as db:
        from app.models import AutonomousRunStatus, AutonomousWorldRun

        original = db.get(AutonomousWorldRun, checkpoint.runtime_id)
        db.add(AutonomousWorldRun(
            project_id=project_id,
            status=AutonomousRunStatus.PAUSED,
            active=False,
            scene_budget=original.scene_budget,
            committed_scene_count=0,
            max_turns_per_scene=original.max_turns_per_scene,
            performance_mode=original.performance_mode,
            resolver_mode=original.resolver_mode,
            start_sequence=original.start_sequence,
            start_world_fingerprint=original.start_world_fingerprint,
            current_world_fingerprint=original.current_world_fingerprint,
            start_history_fingerprint=original.start_history_fingerprint,
            current_history_fingerprint=original.current_history_fingerprint,
            autonomous_run_fingerprint=original.autonomous_run_fingerprint,
            config=dict(original.config),
            stop_reason="WORLD_INFORMATION_MISSING",
            last_error_code="WORLD_INFORMATION_MISSING",
        ))
        db.commit()
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_UNIQUE"
    assert _world_information_snapshot(Session, checkpoint) == before


@pytest.mark.parametrize("invalid_state", ["no_pending_step", "active_lease", "nonempty_branch", "nonempty_chapter", "existing_draft"])
def test_world_information_route_rejects_ineligible_checkpoint_without_writes(monkeypatch, invalid_state):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    with Session() as db:
        from datetime import datetime, timedelta

        from app.chapter_world_branch import ChapterWorldBranchService
        from app.models import (
            AutoDirectorRun,
            AutoDirectorStep,
            AutonomousStepStatus,
            AutonomousWorldStep,
            Chapter,
            ChapterWorldBranch,
            ChapterWriterDraft,
            WriterDraftStatus,
            WriterPOVMode,
        )

        if invalid_state == "no_pending_step":
            db.get(AutonomousWorldStep, checkpoint.runtime_step_id).status = AutonomousStepStatus.COMMITTED
        elif invalid_state == "active_lease":
            parent = db.get(AutoDirectorRun, checkpoint.parent_id)
            parent.worker_claim_token = "fixture-active-lease"
            parent.worker_lease_until = datetime.utcnow() + timedelta(minutes=5)
        elif invalid_state == "nonempty_branch":
            branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
            branch.state_changes = [{"synthetic": True}]
            branch.current_fingerprint = ChapterWorldBranchService().fingerprint(branch)
        elif invalid_state == "existing_draft":
            chapter = db.get(Chapter, checkpoint.chapter_id)
            db.add(ChapterWriterDraft(
                project_id=project_id,
                chapter_id=chapter.id,
                version=1,
                status=WriterDraftStatus.VALIDATED,
                request_fingerprint="fixture-writer-request",
                chapter_structure_fingerprint=chapter.structure_fingerprint,
                chapter_source_fingerprint="fixture-chapter-source",
                writer_context_fingerprint="fixture-writer-context",
                source_structure_status=chapter.structure_status.value,
                writing_bible_fingerprint="fixture-writing-bible",
                pov_mode=WriterPOVMode.THIRD_PERSON_LIMITED,
            ))
        else:
            db.get(Chapter, checkpoint.chapter_id).content = "synthetic existing draft"
        db.commit()

    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"
    assert _world_information_snapshot(Session, checkpoint) == before


@pytest.mark.parametrize("invalid_resolution", ["valid", "no_missing_information", "facts", "effects"])
def test_world_information_route_rejects_resolution_that_is_not_unresolved_noop(monkeypatch, invalid_resolution):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id, with_resolution=True)
    payload = _world_information_payload(client, checkpoint)
    with Session() as db:
        from app.models import ResolutionOutcome, ResolutionStatus, WorldResolution

        resolution = db.get(WorldResolution, checkpoint.resolution_id)
        if invalid_resolution == "valid":
            resolution.status = ResolutionStatus.VALID
            resolution.outcome = ResolutionOutcome.SUCCESS
        elif invalid_resolution == "no_missing_information":
            resolution.missing_information = []
        elif invalid_resolution == "facts":
            resolution.objective_facts = [{"subject_type": "ENTITY", "predicate": "verified", "value": True}]
        else:
            resolution.state_effects = [{"effect_kind": "STATE_CHANGE", "operation": "SET"}]
        db.commit()
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_NOT_ELIGIBLE"
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_information_route_does_not_overrun_ordinary_retry_limit(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    with Session() as db:
        db.get(AutoDirectorStep, checkpoint.checkpoint_id).attempt = 3
        db.commit()
    checkpoint.checkpoint_attempt = 3
    payload = _world_information_payload(client, checkpoint)
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "MAX_RETRIES_REACHED"
    assert _world_information_snapshot(Session, checkpoint) == before


@pytest.mark.parametrize("invalid_payload", ["unexpected_field", "wrong_decision", "empty_guidance"])
def test_world_information_payload_is_strict_and_requires_explicit_decision(monkeypatch, invalid_payload):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    if invalid_payload == "unexpected_field":
        submitted = {**payload, "unexpected": True}
    elif invalid_payload == "wrong_decision":
        submitted = {**payload, "decision": "RETRY_RESOLUTION"}
    else:
        submitted = {**payload, "chapter_guidance": ""}
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=submitted,
    )

    assert response.status_code == 422, response.text
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_information_confirmation_rolls_back_all_writes_on_late_failure(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    before = _world_information_snapshot(Session, checkpoint)
    from app.chapter_world_branch import ChapterWorldBranchService

    original = ChapterWorldBranchService.confirm_world_resolution_context

    def fail_after_branch_confirmation(service, branch, performance_id):
        original(service, branch, performance_id)
        raise RuntimeError("injected rollback boundary")

    monkeypatch.setattr(ChapterWorldBranchService, "confirm_world_resolution_context", fail_after_branch_confirmation)
    response = TestClient(app, raise_server_exceptions=False).post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert response.status_code == 500
    assert _world_information_snapshot(Session, checkpoint) == before


def test_world_information_chapter_draft_insert_race_fails_closed(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    from app.models import Chapter, ChapterWriterDraft, WriterDraftStatus, WriterPOVMode

    def insert_draft(db):
        chapter = db.get(Chapter, checkpoint.chapter_id)
        db.add(ChapterWriterDraft(
            project_id=project_id,
            chapter_id=chapter.id,
            version=1,
            status=WriterDraftStatus.VALIDATED,
            request_fingerprint="race-writer-request",
            chapter_structure_fingerprint=chapter.structure_fingerprint,
            chapter_source_fingerprint="race-chapter-source",
            writer_context_fingerprint="race-writer-context",
            source_structure_status=chapter.structure_status.value,
            writing_bible_fingerprint="race-writing-bible",
            pov_mode=WriterPOVMode.THIRD_PERSON_LIMITED,
        ))

    injected = _inject_committed_row_before_cas(
        monkeypatch, Session, Chapter, insert_draft,
    )
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert injected["done"] is True
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"
    after = _world_information_snapshot(Session, checkpoint)
    assert after["draft_count"] == before["draft_count"] + 1
    assert after["parent_status"] == before["parent_status"]
    assert after["parent_context"] == before["parent_context"]
    assert after["branch_overrides"] == before["branch_overrides"]
    assert after["branch_fingerprint"] == before["branch_fingerprint"]
    assert after["guidance_count"] == before["guidance_count"] == 0
    assert after["runtime_status"] == before["runtime_status"]
    assert after["parent_step_attempt"] == before["parent_step_attempt"]
    assert after["resolution_count"] == before["resolution_count"] == 0


def test_world_information_inserted_resolution_race_fails_closed(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    from app.models import (
        ResolutionOutcome,
        ResolutionStatus,
        ResolverMode,
        ScenePerformanceTurn,
        WorldResolution,
    )

    def insert_resolution(db):
        db.add(WorldResolution(
            project_id=project_id,
            performance_id=checkpoint.performance_id,
            performance_turn_id=checkpoint.turn_id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint="race-resolution-context",
            status=ResolutionStatus.UNRESOLVED,
            outcome=ResolutionOutcome.UNRESOLVED,
            outcome_summary="synthetic concurrent unresolved result",
            objective_facts=[],
            state_effects=[],
            missing_information=["synthetic concurrent missing information"],
        ))

    injected = _inject_committed_row_before_cas(
        monkeypatch, Session, ScenePerformanceTurn, insert_resolution,
    )
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert injected["done"] is True
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"
    after = _world_information_snapshot(Session, checkpoint)
    assert after["resolution_count"] == before["resolution_count"] + 1
    assert after["parent_status"] == before["parent_status"]
    assert after["parent_context"] == before["parent_context"]
    assert after["branch_overrides"] == before["branch_overrides"]
    assert after["branch_fingerprint"] == before["branch_fingerprint"]
    assert after["guidance_count"] == before["guidance_count"] == 0
    assert after["runtime_status"] == before["runtime_status"]
    assert after["parent_step_attempt"] == before["parent_step_attempt"]
    with Session() as db:
        from app.models import WorldResolution

        row = db.query(WorldResolution).filter(
            WorldResolution.performance_turn_id == checkpoint.turn_id,
        ).one()
        assert row.world_context_fingerprint == "race-resolution-context"
        assert row.missing_information == ["synthetic concurrent missing information"]


def test_world_information_plan_chapter_context_race_fails_closed(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    from app.models import StoryPlanChapter

    concurrent_scene_beats = [{"beat": "synthetic concurrent execution-context change"}]

    def mutate_plan_chapter_context(db):
        plan_chapter = db.get(StoryPlanChapter, checkpoint.task_id)
        plan_chapter.scene_beats = concurrent_scene_beats

    injected = _inject_committed_row_before_cas(
        monkeypatch, Session, StoryPlanChapter, mutate_plan_chapter_context,
    )
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert injected["done"] is True
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"
    assert _world_information_snapshot(Session, checkpoint) == before
    with Session() as db:
        plan_chapter = db.get(StoryPlanChapter, checkpoint.task_id)
        assert plan_chapter.scene_beats == concurrent_scene_beats


def test_world_information_parent_context_change_at_same_timestamp_fails_closed(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    payload = _world_information_payload(client, checkpoint)
    from app.models import AutoDirectorRun

    import app.routes.author_guided_volume as author_route

    original = author_route._cas_touch
    injected = {"done": False}

    def mutate_context_before_parent_cas(db, model, conditions, values=None):
        if model is AutoDirectorRun and not injected["done"]:
            injected["done"] = True
            db.rollback()
            with Session() as concurrent_db:
                parent = concurrent_db.get(AutoDirectorRun, checkpoint.parent_id)
                parent.context = {**parent.context, "concurrent_author_guidance_marker": "synthetic update"}
                concurrent_db.commit()
        return original(db, model, conditions, values)

    monkeypatch.setattr(author_route, "_cas_touch", mutate_context_before_parent_cas)
    before = _world_information_snapshot(Session, checkpoint)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information",
        json=payload,
    )

    assert injected["done"] is True
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"
    after = _world_information_snapshot(Session, checkpoint)
    assert after["parent_status"] == before["parent_status"]
    assert after["parent_pause_reason"] == before["parent_pause_reason"]
    assert after["parent_context"]["concurrent_author_guidance_marker"] == "synthetic update"
    assert "author_unresolved_world_resolution_policy" not in after["parent_context"]
    assert after["branch_overrides"] == before["branch_overrides"]
    assert after["guidance_count"] == before["guidance_count"] == 0
    assert after["runtime_status"] == before["runtime_status"]
    assert after["parent_step_attempt"] == before["parent_step_attempt"]


def test_same_performance_requires_a_fresh_confirmation_for_each_unresolved_turn(monkeypatch):
    _inject_eligible_world_resolution_preflight(monkeypatch)
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    first_payload = _world_information_payload(client, checkpoint)
    assert first_payload["turn_sequence"] == 1
    url = f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/resolve-world-information"
    first_response = client.post(url, json=first_payload)
    assert first_response.status_code == 200, first_response.text

    from app.chapter_world_branch import ChapterWorldBranchService
    from app.models import (
        ActionVisibility,
        AutoDirectorRun,
        AutoDirectorRunStatus,
        AutoDirectorStage,
        AutoDirectorStep,
        AutoDirectorStepStatus,
        AutonomousRunStatus,
        AutonomousStepStatus,
        AutonomousWorldRun,
        AutonomousWorldStep,
        CharacterDecision,
        CharacterDecisionStatus,
        CharacterDecisionType,
        ChapterWorldBranch,
        PerformanceStatus,
        PerformanceMode,
        ProposalStatus,
        ProposalType,
        ResolutionOutcome,
        ResolutionStatus,
        ResolverMode,
        Scene,
        SceneExecutionBinding,
        ScenePerformance,
        ScenePerformanceTurn,
        SceneProposal,
        SceneStatus,
        StateDeltaBatch,
        StateDeltaDomain,
        StateDeltaItem,
        StateDeltaOperation,
        StateDeltaTargetType,
        WorldResolution,
    )
    from app.autonomy import AutonomousWorldLoopService
    from app.world_resolution import AUTHOR_ACCEPTED_UNRESOLVED_MARKER

    with Session() as db:
        parent = db.get(AutoDirectorRun, checkpoint.parent_id)
        parent_step = db.get(AutoDirectorStep, checkpoint.checkpoint_id)
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        runtime = db.get(AutonomousWorldRun, checkpoint.runtime_id)
        runtime_step = db.get(AutonomousWorldStep, checkpoint.runtime_step_id)
        performance = db.get(ScenePerformance, checkpoint.performance_id)
        turn1 = db.get(ScenePerformanceTurn, checkpoint.turn_id)
        decision2 = CharacterDecision(
            project_id=project_id,
            scene_proposal_id=turn1.character_decision_id and db.get(CharacterDecision, turn1.character_decision_id).scene_proposal_id,
            character_id=turn1.actor_character_id,
            context_fingerprint="fixture-turn-two-decision-context",
            decision_type=CharacterDecisionType.INVESTIGATE,
            intent="inspect a second synthetic record",
            chosen_action="inspect a second synthetic record",
            motivation="synthetic second-turn motivation",
            decision_summary="synthetic second-turn decision",
            status=CharacterDecisionStatus.VALID,
        )
        db.add(decision2)
        db.flush()
        turn2 = ScenePerformanceTurn(
            project_id=project_id,
            performance_id=performance.id,
            sequence=2,
            actor_character_id=turn1.actor_character_id,
            actor_context_fingerprint="fixture-second-turn-actor-context",
            character_decision_id=decision2.id,
            action_visibility=ActionVisibility.PUBLIC,
            observable_action="inspect a second synthetic record",
            requires_world_resolution=True,
            world_resolution_request={"kind": "INSPECT", "description": "second synthetic unresolved request"},
        )
        db.add(turn2)
        db.flush()
        resolution1 = WorldResolution(
            project_id=project_id,
            performance_id=performance.id,
            performance_turn_id=turn1.id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint="fixture-turn-one-resolution-context",
            status=ResolutionStatus.UNRESOLVED,
            outcome=ResolutionOutcome.UNRESOLVED,
            outcome_summary="synthetic first turn remains unresolved",
            objective_facts=[],
            state_effects=[],
            missing_information=["synthetic first-turn missing information"],
        )
        resolution2 = WorldResolution(
            project_id=project_id,
            performance_id=performance.id,
            performance_turn_id=turn2.id,
            resolver_mode=ResolverMode.HEURISTIC,
            world_context_fingerprint="fixture-turn-two-resolution-context",
            status=ResolutionStatus.UNRESOLVED,
            outcome=ResolutionOutcome.UNRESOLVED,
            outcome_summary="synthetic second turn remains unresolved",
            objective_facts=[],
            state_effects=[],
            missing_information=["synthetic second-turn missing information"],
        )
        db.add_all([resolution1, resolution2])
        turn1.validation_result = {
            **(turn1.validation_result or {}),
            AUTHOR_ACCEPTED_UNRESOLVED_MARKER: {
                "authorized": True,
                "auto_director_run_id": parent.id,
                "performance_id": performance.id,
                "performance_turn_id": turn1.id,
                "resolution_id": resolution1.id,
            },
        }
        performance.turn_count = 2
        performance.status = PerformanceStatus.AWAITING_WORLD
        performance.stop_reason = "WORLD_INFORMATION_MISSING"
        runtime_step.turn_count = 2
        runtime_step.status = AutonomousStepStatus.PAUSED
        runtime_step.stop_reason = "WORLD_INFORMATION_MISSING"
        runtime_step.error_code = "WORLD_INFORMATION_MISSING"
        runtime.status = AutonomousRunStatus.PAUSED
        runtime.active = False
        runtime.stop_reason = "WORLD_INFORMATION_MISSING"
        runtime.last_error_code = "WORLD_INFORMATION_MISSING"

        # Model the next ordinary world-information checkpoint after the
        # first exact-turn authorization has been consumed by the worker.
        parent.status = AutoDirectorRunStatus.FAILED
        parent.current_stage = AutoDirectorStage.FAILED
        parent.pause_reason = "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        parent_step.status = AutoDirectorStepStatus.FAILED
        parent_step.attempt = 2
        parent_step.error_code = "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        db.flush()

        branch_ops = ChapterWorldBranchService()
        branch_ops.activate(db, branch)
        assert branch_ops.has_confirmed_world_resolution_context(
            branch, performance.id, turn1.id,
        )
        assert not branch_ops.has_confirmed_world_resolution_context(
            branch, performance.id, turn2.id,
        )
        runtime_run = runtime
        assert not AutonomousWorldLoopService._author_accepts_unresolved_noop(
            db, runtime_run, turn2, resolution2,
        ), "turn-one confirmation and parent policy must not authorize turn two"
        assert AUTHOR_ACCEPTED_UNRESOLVED_MARKER not in (turn2.validation_result or {})

        # A prior scene staged on this exact chapter branch is legitimate
        # candidate history; it must not make the next unresolved turn ineligible.
        prior_proposal = SceneProposal(
            project_id=project_id,
            context_fingerprint="fixture-prior-scene-context",
            proposal_type=ProposalType.CONTINUE_THREAD,
            scene_goal="retain synthetic candidate history",
            director_reasoning_summary="fixture prior scene only",
            status=ProposalStatus.VALID,
        )
        db.add(prior_proposal)
        db.flush()
        prior_performance = ScenePerformance(
            project_id=project_id,
            scene_proposal_id=prior_proposal.id,
            take_number=1,
            proposal_context_fingerprint=prior_proposal.context_fingerprint,
            mode=PerformanceMode.HEURISTIC,
            status=PerformanceStatus.COMPLETED,
            turn_count=1,
            stop_reason="SCENE_STAGED",
        )
        db.add(prior_performance)
        db.flush()
        prior_batch = StateDeltaBatch(
            project_id=project_id,
            source_type="WORLD_RESOLUTION",
            source_id=resolution1.id,
            source_performance_id=performance.id,
            source_turn_id=turn1.id,
            source_resolution_id=resolution1.id,
            base_world_fingerprint=branch.base_world_fingerprint,
            input_fingerprint="fixture-prior-scene-delta-input",
            derivation_version="fixture-v1",
            derivation_report={},
        )
        db.add(prior_batch)
        db.flush()
        prior_delta = StateDeltaItem(
            project_id=project_id,
            batch_id=prior_batch.id,
            ordinal=1,
            target_type=StateDeltaTargetType.CHARACTER,
            target_id=turn1.actor_character_id,
            domain=StateDeltaDomain.CHARACTER_CURRENT_STATE,
            operation=StateDeltaOperation.SET,
            path="/current_state/fixture_candidate_marker",
            before_value=None,
            after_value="staged",
            causal_reason="synthetic prior candidate scene",
            source_turn_id=turn1.id,
            source_resolution_id=resolution1.id,
            evidence={"source": "synthetic fixture"},
            semantic_fingerprint="fixture-prior-scene-delta",
        )
        db.add(prior_delta)
        db.flush()
        prior_scene = Scene(
            project_id=project_id,
            world_branch_id=branch.id,
            sequence=1,
            intent=prior_proposal.scene_goal,
            result={
                "proposal_id": prior_proposal.id,
                "performance_id": prior_performance.id,
            },
            status=SceneStatus.OCCURRED,
            history_status="STAGED",
        )
        db.add(prior_scene)
        db.flush()
        prior_binding = SceneExecutionBinding(
            project_id=project_id,
            scene_id=prior_scene.id,
            performance_id=prior_performance.id,
            active=False,
        )
        db.add(prior_binding)
        branch_ops.apply_items(db, branch, [prior_delta])
        branch_ops.stage_cognition(
            branch,
            prior_scene.id,
            [{"character_id": turn1.actor_character_id, "proposition": "synthetic prior scene knowledge"}],
            [],
        )
        branch_ops.add_scene(db, branch, prior_scene, prior_performance.id, [prior_delta])
        assert branch.scene_ids == [prior_scene.id]
        assert branch.performance_ids == [prior_performance.id]
        assert prior_scene.world_branch_id == branch.id
        assert prior_binding.active is False
        db.commit()

        checkpoint.turn_id = turn2.id
        checkpoint.resolution_id = resolution2.id
        checkpoint.checkpoint_attempt = parent_step.attempt

    with Session() as db:
        current_branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        checkpoint.branch_fingerprint = current_branch.current_fingerprint

    second_payload = _world_information_payload(client, checkpoint)
    assert second_payload["performance_id"] == checkpoint.performance_id
    assert second_payload["performance_turn_id"] == checkpoint.turn_id
    assert second_payload["turn_sequence"] == 2
    assert first_payload["performance_turn_id"] != second_payload["performance_turn_id"]
    assert second_payload["expected_branch_fingerprint"] == checkpoint.branch_fingerprint

    wrong_sequence_payload = {**second_payload, "turn_sequence": first_payload["turn_sequence"]}
    sequence_response = client.post(url, json=wrong_sequence_payload)
    assert sequence_response.status_code == 409
    assert sequence_response.json()["detail"]["code"] == "WORLD_RESOLUTION_SNAPSHOT_STALE"

    duplicate_response = client.post(url, json=first_payload)
    assert duplicate_response.status_code == 409
    assert duplicate_response.json()["detail"]["code"]

    second_response = client.post(url, json=second_payload)

    assert second_response.status_code == 200, second_response.text
    assert second_response.json()["world_resolution_performance_turn_id"] == checkpoint.turn_id
    with Session() as db:
        parent = db.get(AutoDirectorRun, checkpoint.parent_id)
        branch = db.get(ChapterWorldBranch, checkpoint.branch_id)
        policy = parent.context["author_unresolved_world_resolution_policy"]
        confirmations = branch.state_overrides["author_confirmed_world_contexts"]
        assert policy["performance_id"] == checkpoint.performance_id
        assert policy["performance_turn_id"] == turn2.id
        assert f"{checkpoint.performance_id}:{turn1.id}" in confirmations
        assert f"{checkpoint.performance_id}:{turn2.id}" in confirmations
        assert confirmations[f"{checkpoint.performance_id}:{turn1.id}"]["performance_turn_id"] == turn1.id
        assert confirmations[f"{checkpoint.performance_id}:{turn2.id}"]["performance_turn_id"] == turn2.id


def _advance_until_paused(worker, session_factory, run_id, *, max_polls=20, expected_status="PAUSED"):
    for _ in range(max_polls):
        assert worker.run_once() is True
        with session_factory() as db:
            run = db.get(AutoDirectorRun, run_id)
            assert run.status.value in {"RUNNING", "CREATED", expected_status}, (run.pause_reason, (run.context or {}).get("worker_error"), (run.context or {}).get("current_chapter_number"), (run.context or {}).get("worker_stage"))
            if run.status.value == expected_status:
                return
    pytest.fail(f"Author-guided run did not pause within {max_polls} worker polls")


def _trust_seeded_chapters_for_volume_lifecycle(monkeypatch):
    from app.author_guided_volume import AuthorGuidedVolumeService

    monkeypatch.setattr(
        AuthorGuidedVolumeService,
        "_chapter_evidence",
        lambda self, db, chapter: {"assessment_id": "fixture", "draft_id": "fixture-draft", "content_fingerprint": "fixture-content", "planning_task": {}, "evidence": []},
    )
    monkeypatch.setattr(
        AuthorGuidedVolumeService,
        "_chapter_scenes_published",
        staticmethod(lambda db, chapter: True),
    )
    monkeypatch.setattr(
        AuthorGuidedVolumeService,
        "_formal_world_matches_target",
        lambda self, db, volume: True,
    )
    monkeypatch.setattr(
        AuthorGuidedVolumeService,
        "_published_snapshot_projection",
        lambda self, db, volume, chapters, evidence: {
            "confirmed_facts": [],
            "relationship_changes": [],
            "timeline_end": {"chapter_start": chapters[0].number if chapters else None, "chapter_end": chapters[-1].number if chapters else None, "scene_count": 1, "formal_world_fingerprint": "fixture-world", "adopted_chapters": [{"chapter_id": chapter.id} for chapter in chapters]},
            "location_states": {},
            "item_states": {},
            "active_threads": [],
            "formal_world_fingerprint": "fixture-world",
            "scene_ids": ["fixture-scene"],
            "chapter_rows": [{"chapter_id": chapter.id} for chapter in chapters],
        },
    )
def test_author_guided_run_creates_contract_and_bounded_window(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        pov_character = Character(project_id=project_id, name="作者指定视角")
        db.add(pov_character); db.commit(); pov_character_id = pov_character.id
    response = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"title": "长夜记", "theme": "记忆与选择", "premise": "追查失踪记忆", "pov": "FIRST_PERSON", "pov_character_id": pov_character_id, "estimated_chapters": 600, "estimated_volumes": 12, "window_size": 5, "idempotency_key": "book-1"})
    assert response.status_code == 201, response.text
    run_id = response.json()["id"]
    assert response.json()["run_mode"] == "AUTHOR_GUIDED_VOLUME"
    assert response.json()["context"]["request"]["pov_character_id"] == pov_character_id
    assert AutoDirectorWorker(Session, poll_seconds=0).run_once() is True
    with Session() as db:
        contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        window = db.scalar(select(ChapterPlanningWindow).where(ChapterPlanningWindow.project_id == project_id))
        assert contract and contract.length_policy["estimated_chapters"] == 600
        assert volume and volume.status == VolumeContractStatus.ACTIVE
        assert window and window.end_chapter_number - window.start_chapter_number + 1 == 5
        tasks = db.scalars(select(StoryPlanChapter).where(StoryPlanChapter.id.in_(db.get(AutoDirectorRun, run_id).context["window_task_ids"])).order_by(StoryPlanChapter.number)).all()
        assert len(tasks) == 5 and [item.number for item in tasks] == [1, 2, 3, 4, 5]
        assert db.get(AutoDirectorRun, run_id).status.value == "PAUSED"


def test_author_guided_provider_preflight_failure_is_recorded_as_not_sent(monkeypatch):
    from app.ai.errors import MODEL_PROVIDER_NOT_CONFIGURED, ModelProviderError

    client, Session, project_id = _setup(monkeypatch)

    def provider_not_configured(*args, **kwargs):
        raise ModelProviderError(MODEL_PROVIDER_NOT_CONFIGURED, accounted_calls=0)

    monkeypatch.setattr(auto_module, "generate_plan", provider_not_configured)

    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={
            "title": "隔离 provider 预检测试",
            "premise": "仅验证调用前错误的账本状态。",
            "estimated_chapters": 3,
            "window_size": 3,
            "continuous_chapter_progression": True,
            "idempotency_key": "disabled-provider-not-sent",
        },
    )
    assert response.status_code == 201, response.text
    run_id = response.json()["id"]

    assert AutoDirectorWorker(Session, poll_seconds=0).run_once() is True

    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.status != AutoDirectorRunStatus.FAILED, (run.context or {}).get("worker_error")
        assert run.status in {AutoDirectorRunStatus.BLOCKED, AutoDirectorRunStatus.PAUSED}, (run.pause_reason, run.context)
        assert run.pause_reason == MODEL_PROVIDER_NOT_CONFIGURED
        assert run.total_calls == 0
        assert run.total_tokens == 0
        assert run.token_usage["usage_status"] == "NOT_SENT"
        assert run.token_usage.get("unknown_usage_calls", 0) == 0
        assert run.token_usage.get("reserved_tokens", 0) == 0
        step = db.scalar(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run_id))
        assert step.calls == 0
        assert step.token_usage["usage_status"] == "NOT_SENT"
        assert step.token_usage.get("unknown_usage_calls", 0) == 0
        assert step.total_tokens == 0


def test_tidal_echo_author_window_reuses_approved_foundation_chapter_contract(monkeypatch):
    from app.author_guided_volume import AuthorGuidedVolumeService
    from app.planning import persist_plan

    _client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        project = db.get(Project, project_id)
        protagonist = Character(project_id=project_id, name="林遥")
        db.add(protagonist)
        db.flush()
        service = AuthorGuidedVolumeService()
        contract = service.ensure_contract(db, project, {
            "title": "《潮汐回声》",
            "premise": "海上城市的预警系统给出互相矛盾的风暴警报。",
            "protagonist_contract": {"name": "林遥", "role": "主角", "desire": "查明警报来源", "cost": "公开证据会伤及家庭信任"},
            "style_contract": {"pov": "THIRD_PERSON_LIMITED"},
            "length_policy": {"estimated_chapters": 12},
        })
        volume = service.ensure_volume(db, project, contract, {"estimated_chapter_start": 1})
        window = service.ensure_window(db, project, volume, size=1)
        plan = persist_plan(
            db,
            project,
            {
                "framing": {"target_chapters": 12, "target_words_per_chapter": 3200, "pov": "THIRD_PERSON_LIMITED"},
                "premise": contract.premise,
                "chapters": [{
                    "number": number,
                    "volume_number": 1,
                    "arc_number": 1,
                    "title": f"潮汐回声第{number}章",
                    "summary": "按批准的全书计划推进因果链",
                    "pov_mode": "THIRD_PERSON_LIMITED",
                    "pov_character_ref": protagonist.id,
                    "cast_refs": [protagonist.id],
                    "objective": "核验一条可追溯的线索并形成选择",
                    "conflict": "有限时间与证据完整性冲突",
                    "start_state": {"chapter": number},
                    "end_state": {"verified": True},
                    "must_events": [],
                    "forbidden_events": [],
                    "scene_beats": ["建立现场", "核对证据", "形成选择", "记录后果"],
                    "target_words": 3200,
                    "locked": True,
                } for number in range(1, 13)],
            },
            provider="author-planned-foundation",
            model="none",
            report={"tidal_echo_foundation": "tidal-echo-foundation-v4"},
        )
        plan.status = StoryPlanStatus.APPROVED
        db.flush()
        expected = db.scalar(select(StoryPlanChapter).where(
            StoryPlanChapter.plan_id == plan.id,
            StoryPlanChapter.number == window.start_chapter_number,
        ))

        task_ids = service.ensure_window_tasks(db, project, volume, window, contract)

        assert task_ids == [expected.id]
        assert window.plan_fingerprint == plan.source_fingerprint
        assert window.status == ChapterWindowStatus.ACTIVE
        assert db.query(StoryPlan).filter(StoryPlan.project_id == project_id).count() == 1


def test_author_window_reuses_locked_author_plan_over_incomplete_window_stub(monkeypatch):
    from app.author_guided_volume import AuthorGuidedVolumeService
    from app.auto_director import AutoDirectorOrchestrator
    from app.planning import persist_plan

    _client, Session, project_id = _setup(monkeypatch)
    monkeypatch.setattr(
        auto_module,
        "generate_plan",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("locked author plan should be reused")),
    )
    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", lambda self, db, run: None)

    request = {
        "title": "《潮汐回声》",
        "theme": "证据与信任",
        "premise": "海上城市的预警系统给出互相矛盾的风暴警报。",
        "protagonist_contract": {"name": "林遥", "role": "主角", "desire": "查明警报来源", "cost": "公开证据会伤及家庭信任"},
        "style_contract": {"pov": "THIRD_PERSON_LIMITED"},
        "length_policy": {"estimated_chapters": 12, "window_size": 1, "operational_run_chapter_budget": 1},
        "pov": "THIRD_PERSON_LIMITED",
        "target_chapters": 6,
        "target_words_per_chapter": 3200,
        "window_size": 1,
        "operational_run_chapter_budget": 1,
        "max_tokens": 1_000_000,
        "max_repairs": 2,
        "max_retries": 3,
        "idempotency_key": "locked-author-plan-window-reuse",
    }

    with Session() as db:
        project = db.get(Project, project_id)
        protagonist = Character(project_id=project_id, name="林遥")
        db.add(protagonist)
        db.flush()
        request["pov_character_id"] = protagonist.id

        service = AuthorGuidedVolumeService()
        contract = service.ensure_contract(db, project, request)
        volume = service.ensure_volume(db, project, contract, {"estimated_chapter_start": 1, "estimated_chapter_end": 12})
        window = ChapterPlanningWindow(
            project_id=project_id,
            volume_id=volume.id,
            start_chapter_number=6,
            end_chapter_number=6,
            status=ChapterWindowStatus.ACTIVE,
            author_note="沿用锁定的作者计划，只生成第六章。",
            plan_fingerprint="incomplete-window-fingerprint",
        )
        db.add(window)
        db.flush()

        locked_plan = persist_plan(
            db,
            project,
            {
                "framing": {"target_chapters": 12, "target_words_per_chapter": 3200, "pov": "THIRD_PERSON_LIMITED"},
                "premise": contract.premise,
                "chapters": [{
                    "number": number,
                    "volume_number": 1,
                    "arc_number": 1,
                    "title": f"作者锁定第{number}章",
                    "summary": "遵循作者批准的章节因果关系",
                    "pov_mode": "THIRD_PERSON_LIMITED",
                    "pov_character_ref": protagonist.id,
                    "cast_refs": [protagonist.id],
                    "objective": "核验线索并形成选择",
                    "conflict": "有限时间与证据完整性冲突",
                    "scene_beats": ["建立现场", "核对证据", "形成选择"],
                    "target_words": 3200,
                    "locked": True,
                } for number in range(1, 13)],
            },
            provider="AUTHOR_DIRECTED_PLAN_REVISION",
            model=None,
            report={"author_directed": True},
            archive_latest=False,
        )
        locked_plan.status = StoryPlanStatus.APPROVED
        locked_task = db.scalar(select(StoryPlanChapter).where(
            StoryPlanChapter.plan_id == locked_plan.id,
            StoryPlanChapter.number == 6,
        ))

        incomplete_plan = persist_plan(
            db,
            project,
            {
                "framing": {"target_chapters": 1, "target_words_per_chapter": 3200, "pov": "THIRD_PERSON_LIMITED"},
                "premise": contract.premise,
                "chapters": [{
                    "number": 6,
                    "volume_number": 1,
                    "arc_number": 1,
                    "title": "第六章",
                    "summary": "窗口草案",
                    "objective": "继续调查",
                    "conflict": "时间有限",
                    "scene_beats": ["检查线索"],
                    "locked": False,
                }],
            },
            provider="author-guided-window",
            model=None,
            report={"author_guided": True, "author_window_id": window.id, "author_window_source_snapshot_id": None},
            archive_latest=False,
        )
        incomplete_plan.status = StoryPlanStatus.APPROVED

        run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key=request["idempotency_key"],
            status=AutoDirectorRunStatus.FAILED,
            current_stage=AutoDirectorStage.CHAPTER_WINDOW_PLANNING,
            run_mode="AUTHOR_GUIDED_VOLUME",
            settings=dict(request),
            context={
                "request": dict(request),
                "book_contract_id": contract.id,
                "volume_id": volume.id,
                "current_volume_number": 1,
                "execute_window": True,
                "window_id": window.id,
                "current_chapter_number": 6,
                "plan_id": incomplete_plan.id,
            },
        )
        db.add(run)
        db.commit()

        result = service.advance_run(db, run)

        assert result.context["plan_id"] == locked_plan.id
        assert result.context["window_task_ids"] == [locked_task.id]
        assert locked_plan.status == StoryPlanStatus.APPROVED
        assert incomplete_plan.status == StoryPlanStatus.ARCHIVED
        assert window.plan_fingerprint == locked_plan.source_fingerprint


def test_author_window_reuses_successfully_refined_window_plan(monkeypatch):
    from app.author_guided_volume import AuthorGuidedVolumeService, _fingerprint
    from app.planning import persist_plan

    _client, Session, project_id = _setup(monkeypatch)
    monkeypatch.setattr(
        auto_module,
        "generate_plan",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("matching semantic plan should be reused")),
    )
    request = {
        "title": "《潮汐回声》",
        "theme": "证据与信任",
        "premise": "海上城市的预警系统给出互相矛盾的风暴警报。",
        "protagonist_contract": {"name": "林遥", "role": "主角", "desire": "查明警报来源", "cost": "公开证据会伤及家庭信任"},
        "style_contract": {"pov": "THIRD_PERSON_LIMITED"},
        "length_policy": {"estimated_chapters": 12, "window_size": 1},
    }

    with Session() as db:
        project = db.get(Project, project_id)
        protagonist = Character(project_id=project_id, name="林遥")
        db.add(protagonist)
        db.flush()
        request["pov_character_id"] = protagonist.id
        service = AuthorGuidedVolumeService()
        contract = service.ensure_contract(db, project, request)
        volume = service.ensure_volume(db, project, contract, {"estimated_chapter_start": 1, "estimated_chapter_end": 12})
        window = ChapterPlanningWindow(
            project_id=project_id,
            volume_id=volume.id,
            start_chapter_number=6,
            end_chapter_number=6,
            status=ChapterWindowStatus.ACTIVE,
            author_note="沿用已经细化并批准的窗口计划。",
        )
        db.add(window)
        db.flush()
        identity_fingerprint = _fingerprint({
            "window_id": window.id,
            "contract": contract.fingerprint,
            "volume": volume.fingerprint,
            "author_note": window.author_note,
        })

        locked_source = persist_plan(
            db,
            project,
            {
                "framing": {"target_chapters": 12, "target_words_per_chapter": 3200, "pov": "THIRD_PERSON_LIMITED"},
                "premise": contract.premise,
                "chapters": [{
                    "number": number,
                    "volume_number": 1,
                    "arc_number": 1,
                    "title": f"作者锁定第{number}章",
                    "summary": "遵循作者批准的章节因果关系",
                    "pov_mode": "THIRD_PERSON_LIMITED",
                    "pov_character_ref": protagonist.id,
                    "cast_refs": [protagonist.id],
                    "objective": "核验线索并形成选择",
                    "conflict": "有限时间与证据完整性冲突",
                    "scene_beats": ["建立现场", "核对证据", "形成选择"],
                    "target_words": 3200,
                    "locked": True,
                } for number in range(1, 13)],
            },
            provider="AUTHOR_DIRECTED_PLAN_REVISION",
            model=None,
            report={"author_directed": True},
            archive_latest=False,
        )
        locked_source.status = StoryPlanStatus.APPROVED
        refined_plan = persist_plan(
            db,
            project,
            {
                "framing": {"target_chapters": 1, "target_words_per_chapter": 3200, "pov": "THIRD_PERSON_LIMITED"},
                "premise": contract.premise,
                "chapters": [{
                    "number": 6,
                    "volume_number": 1,
                    "arc_number": 1,
                    "title": "已细化第六章",
                    "summary": "按窗口约束细化已批准任务",
                    "objective": "核验线索并形成选择",
                    "conflict": "有限时间与证据完整性冲突",
                    "scene_beats": ["建立现场", "核对证据", "形成选择"],
                    "locked": False,
                }],
            },
            provider="author-guided-window",
            model="fake",
            report={
                "author_guided": True,
                "author_window_id": window.id,
                "author_window_source_snapshot_id": None,
                "semantic_planning": {"input_fingerprint": identity_fingerprint, "updated_chapters": [6]},
            },
            archive_latest=False,
        )
        refined_plan.status = StoryPlanStatus.APPROVED
        expected = db.scalar(select(StoryPlanChapter).where(
            StoryPlanChapter.plan_id == refined_plan.id,
            StoryPlanChapter.number == 6,
        ))

        task_ids = service.ensure_window_tasks(db, project, volume, window, contract)
        run = AutoDirectorRun(project_id=project_id, run_mode="AUTHOR_GUIDED_VOLUME")
        plan = db.get(StoryPlan, refined_plan.id)

        assert task_ids == [expected.id]
        assert service.refine_window_plan(db, run, project, contract, volume, window, plan) == "READY"


def test_author_guided_run_rejects_pov_character_from_another_project(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        other_project = Project(name="其他作品")
        db.add(other_project); db.flush()
        foreign_character = Character(project_id=other_project.id, name="外部视角")
        db.add(foreign_character); db.commit(); foreign_character_id = foreign_character.id

    response = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={
        "title": "合成测试", "pov": "FIRST_PERSON", "pov_character_id": foreign_character_id,
        "idempotency_key": "foreign-author-pov",
    })

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "WRITER_POV_REQUIRED"


def test_book_auto_cross_volume_setting_is_explicit_and_exposed(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "book-auto-setting"})
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    assert created.json()["book_policy"]["auto_cross_volume"] is False
    enabled = client.patch(f"/projects/{project_id}/book-contract/automation", json={"auto_cross_volume": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["auto_cross_volume"] is True
    assert enabled.json()["contract"]["length_policy"]["auto_cross_volume"] is True
    assert client.get(f"/projects/{project_id}/author-guided-volume/runs/{run_id}").json()["book_policy"]["auto_cross_volume"] is True
    disabled = client.patch(f"/projects/{project_id}/book-contract/automation", json={"auto_cross_volume": False})
    assert disabled.status_code == 200
    with Session() as db:
        contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        assert contract.length_policy["auto_cross_volume"] is False
        assert contract.length_policy["continuous_volume_progression"] is False


def test_book_auto_cross_volume_setting_can_be_read_without_a_run(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        db.add(BookContract(
            project_id=project_id,
            title="synthetic saved setting",
            length_policy={"auto_cross_volume": True},
        ))
        db.commit()

    response = client.get(f"/projects/{project_id}/book-contract/automation")

    assert response.status_code == 200, response.text
    assert response.json() == {"auto_cross_volume": True}
    with Session() as db:
        assert db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id)) is None


def test_book_auto_cross_volume_setting_read_requires_a_book_contract(monkeypatch):
    client, _Session, project_id = _setup(monkeypatch)

    response = client.get(f"/projects/{project_id}/book-contract/automation")

    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "BOOK_CONTRACT_NOT_FOUND"


def test_author_guided_run_status_endpoint_returns_only_safe_status_fields(monkeypatch):
    from datetime import datetime, timedelta

    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        chapter = db.get(Chapter, checkpoint.chapter_id)
        run.context = {**(run.context or {}), "private_status_context": "STATUS_CONTEXT_SECRET"}
        run.settings = {"private_status_setting": "STATUS_SETTINGS_SECRET"}
        run.token_usage = {"private_status_usage": "STATUS_USAGE_SECRET"}
        run.worker_claim_token = "STATUS_CLAIM_SECRET"
        run.worker_lease_until = datetime.utcnow() + timedelta(hours=1)
        chapter.content = "STATUS_CHAPTER_CONTENT_SECRET"
        db.commit()

    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/status"
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert set(payload) == {
        "id",
        "project_id",
        "status",
        "current_stage",
        "pause_reason",
        "current_chapter_number",
        "checkpoint_attempt",
        "has_claim",
        "lease_active",
        "world_resolution_checkpoint",
    }
    assert payload == {
        "id": checkpoint.parent_id,
        "project_id": project_id,
        "status": "FAILED",
        "current_stage": "FAILED",
        "pause_reason": "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        "current_chapter_number": 6,
        "checkpoint_attempt": 1,
        "has_claim": True,
        "lease_active": True,
        "world_resolution_checkpoint": {"available": False, "code": "WORLD_RESOLUTION_NOT_ELIGIBLE"},
    }
    assert not any(
        secret in response.text
        for secret in (
            "STATUS_CONTEXT_SECRET",
            "STATUS_SETTINGS_SECRET",
            "STATUS_USAGE_SECRET",
            "STATUS_CLAIM_SECRET",
            "STATUS_CHAPTER_CONTENT_SECRET",
        )
    )


def test_author_guided_run_status_endpoint_uses_current_checkpoint_over_recently_updated_history(monkeypatch):
    from datetime import datetime, timedelta

    client, Session, project_id = _setup(monkeypatch)
    created_at = datetime(2026, 1, 1)
    with Session() as db:
        run = AutoDirectorRun(
            project_id=project_id,
            idempotency_key="status-current-checkpoint",
            run_mode="AUTHOR_GUIDED_VOLUME",
            status=AutoDirectorRunStatus.FAILED,
            current_stage=AutoDirectorStage.FAILED,
            pause_reason="CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
            settings={"private_status_setting": "STATUS_SETTINGS_SECRET"},
        )
        db.add(run)
        db.flush()
        historical = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=9,
            input_fingerprint="status-historical-checkpoint",
            created_at=created_at,
            updated_at=created_at + timedelta(days=2),
        )
        current = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_WINDOW_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=2,
            input_fingerprint="status-current-checkpoint",
            created_at=created_at + timedelta(days=1),
            updated_at=created_at + timedelta(days=1),
            output_payload={"private_status_output": "STATUS_OUTPUT_SECRET"},
        )
        db.add_all([historical, current])
        db.flush()
        run.context = {
            "failed_step_id": current.id,
            "current_chapter_number": 6,
            "private_status_context": "STATUS_CONTEXT_SECRET",
        }
        db.commit()
        run_id = run.id

    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{run_id}/status"
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "id": run_id,
        "project_id": project_id,
        "status": "FAILED",
        "current_stage": "FAILED",
        "pause_reason": "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED",
        "current_chapter_number": 6,
        "checkpoint_attempt": 2,
        "has_claim": False,
        "lease_active": False,
        "world_resolution_checkpoint": {"available": False, "code": "WORLD_RESOLUTION_NOT_ELIGIBLE"},
    }


def test_author_guided_run_status_endpoint_returns_safe_world_resolution_projection(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    checkpoint = _world_information_checkpoint(Session, project_id)
    with Session() as db:
        run = db.get(AutoDirectorRun, checkpoint.parent_id)
        run.context = {**(run.context or {}), "private_status_context": "STATUS_CONTEXT_SECRET"}
        run.settings = {"private_status_setting": "STATUS_SETTINGS_SECRET"}
        run.token_usage = {"private_status_usage": "STATUS_USAGE_SECRET"}
        db.commit()

    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/status"
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    projection = payload["world_resolution_checkpoint"]
    assert set(projection) == {
        "available",
        "decision",
        "chapter_number",
        "branch_id",
        "autonomous_run_id",
        "performance_id",
        "performance_turn_id",
        "turn_sequence",
        "expected_checkpoint_id",
        "expected_branch_fingerprint",
        "expected_resolution_fingerprint",
    }
    assert {key: value for key, value in projection.items() if key != "expected_resolution_fingerprint"} == {
        "available": True,
        "decision": "PRESERVE_UNRESOLVED_NOOP",
        "chapter_number": 6,
        "branch_id": checkpoint.branch_id,
        "autonomous_run_id": checkpoint.runtime_id,
        "performance_id": checkpoint.performance_id,
        "performance_turn_id": checkpoint.turn_id,
        "turn_sequence": 1,
        "expected_checkpoint_id": checkpoint.checkpoint_id,
        "expected_branch_fingerprint": checkpoint.branch_fingerprint,
    }
    assert isinstance(projection["expected_resolution_fingerprint"], str)
    assert projection["expected_resolution_fingerprint"]
    assert not any(
        secret in response.text
        for secret in (
            "STATUS_CONTEXT_SECRET",
            "STATUS_SETTINGS_SECRET",
            "STATUS_USAGE_SECRET",
        )
    )

    with Session() as db:
        chapter = db.get(Chapter, checkpoint.chapter_id)
        chapter.content = "STATUS_CHAPTER_CONTENT_SECRET"
        db.commit()

    unavailable = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/{checkpoint.parent_id}/status"
    )

    assert unavailable.status_code == 200, unavailable.text
    assert unavailable.json()["world_resolution_checkpoint"] == {
        "available": False,
        "code": "WORLD_RESOLUTION_NOT_ELIGIBLE",
    }
    assert "STATUS_CHAPTER_CONTENT_SECRET" not in unavailable.text


def test_author_guided_run_status_endpoint_hides_unknown_runs(monkeypatch):
    client, _, project_id = _setup(monkeypatch)

    response = client.get(
        f"/projects/{project_id}/author-guided-volume/runs/missing-run/status"
    )

    assert response.status_code == 404


def test_idempotent_author_guided_run_does_not_duplicate_contract(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    first = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"estimated_chapters": None, "idempotency_key": "same"}).json()
    second = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"estimated_chapters": 2000, "idempotency_key": "same"}).json()
    assert first["id"] == second["id"]
    with Session() as db:
        assert len(db.scalars(select(BookContract).where(BookContract.project_id == project_id)).all()) == 1


def test_book_auto_cross_volume_setting_is_work_scoped_and_toggleable(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "book-setting"})
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    assert created.json()["book_policy"]["auto_cross_volume"] is False
    enabled = client.patch(f"/projects/{project_id}/book-contract/automation", json={"auto_cross_volume": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["auto_cross_volume"] is True
    with Session() as db:
        contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        assert contract.length_policy["auto_cross_volume"] is True
        assert contract.length_policy["continuous_volume_progression"] is True
    disabled = client.patch(f"/projects/{project_id}/book-contract/automation", json={"auto_cross_volume": False})
    assert disabled.status_code == 200, disabled.text
    state = client.get(f"/projects/{project_id}/author-guided-volume/runs/{run_id}")
    assert state.status_code == 200
    assert state.json()["book_policy"]["auto_cross_volume"] is False


def test_author_guided_runs_can_continue_across_projects(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        other_project = Project(name="第二部小说")
        db.add(other_project)
        db.commit()
        other_project_id = other_project.id
    first_runs_url = f"/projects/{project_id}/author-guided-volume/runs"
    other_runs_url = f"/projects/{other_project_id}/author-guided-volume/runs"
    payload = {"idempotency_key": "author-run"}
    first = client.post(first_runs_url, json=payload)
    assert first.status_code == 201, first.text
    duplicate = client.post(first_runs_url, json=payload)
    assert duplicate.status_code == 201 and duplicate.json()["id"] == first.json()["id"]
    second = client.post(other_runs_url, json=payload)
    assert second.status_code == 201, second.text
    first_id, second_id = first.json()["id"], second.json()["id"]
    assert first_id != second_id
    assert first.json()["context"]["volume_id"] != second.json()["context"]["volume_id"]

    first_url = f"{first_runs_url}/{first_id}"
    other_url = f"{other_runs_url}/{second_id}"
    paused = client.post(f"{first_url}/pause", json={"reason": "作者暂停"})
    assert paused.status_code == 200 and paused.json()["status"] == "PAUSED"
    assert client.get(other_url).json()["status"] == "RUNNING"
    assert client.post(f"{other_runs_url}/{first_id}/continue").status_code == 404
    assert client.get(first_url).json()["status"] == "PAUSED"

    resumed = client.post(f"{first_url}/continue")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "RUNNING"
    assert resumed.json()["context"]["volume_id"] == first.json()["context"]["volume_id"]
    assert client.get(other_url).json()["context"] == second.json()["context"]


def test_existing_auto_director_endpoint_accepts_author_guided_mode(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    response = client.post(f"/projects/{project_id}/auto-director/runs", json={"run_mode": "AUTHOR_GUIDED_VOLUME", "premise": "作者主线", "estimated_chapters": 2000, "idempotency_key": "compat-author"})
    assert response.status_code == 201, response.text
    assert response.json()["run_mode"] == "AUTHOR_GUIDED_VOLUME"


def test_sealed_volume_requires_author_confirmation_and_snapshot(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"volume": {"target_closing_state": {"case": "closed"}}, "idempotency_key": "seal"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.target_closing_state = {"case": "closed"}
        volume.completion_conditions = []
        volume.actual_chapter_start = 1
        volume.actual_chapter_end = 1
        from app.models import Chapter
        db.add(Chapter(project_id=project_id, number=1, content="本卷完成", status="QUALITY_APPROVED", active=True))
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"case": "closed"}
        db.commit(); volume_id = volume.id
    rejected = client.post(f"/projects/{project_id}/volumes/{volume_id}/seal", json={"author_confirmed": False})
    assert rejected.status_code == 409
    sealed = client.post(f"/projects/{project_id}/volumes/{volume_id}/seal", json={"author_confirmed": True})
    assert sealed.status_code == 200, sealed.text
    assert sealed.json()["snapshot_id"]
    assert client.get(f"/projects/{project_id}/volumes/{volume_id}/snapshot").status_code == 200


def test_author_guidance_returns_unwritten_impact_and_protects_adopted_chapters(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "impact"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        db.add(Chapter(project_id=project_id, number=1, content="已采用", status="QUALITY_APPROVED", active=True))
        db.commit(); volume_id = volume.id
    response = client.post(f"/projects/{project_id}/volumes/{volume_id}/guidance", json={"author_note": "改变主线目标", "affected_scope": "MAINLINE"})
    assert response.status_code == 200, response.text
    analysis = response.json()["analysis"]
    assert any(item["chapter_number"] == 2 for item in analysis["affected_chapters"])
    assert {item["chapter_number"] for item in analysis["protected_chapters"]} == {1}
    assert response.json()["requires_replan"] is True


def test_window_guidance_is_attached_to_blocked_chapter_branch(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": "world-context-guidance"},
    )
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    assert AutoDirectorWorker(Session, poll_seconds=0).run_once() is True

    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        volume_id = run.context["volume_id"]
        run.status = AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.FAILED
        run.pause_reason = "CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED"
        run.context = {**run.context, "current_chapter_number": 1}
        db.commit()

    note = "不要推断未登记实体或其内容。改用已确认的场景观察推进调查，并将未知信息保留为未知。"
    response = client.post(
        f"/projects/{project_id}/volumes/{volume_id}/guidance",
        json={"author_note": note, "affected_scope": "WINDOW", "requires_replan": False},
    )

    assert response.status_code == 200, response.text
    assert response.json()["continuation_guidance_applied"] is True
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert run.context["chapter_continuation_guidance"] == note
        assert run.context["chapter_continuation_guidance_chapter"] == 1


def test_author_can_add_character_and_change_plot_direction_without_touching_sealed_volume(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "author-input"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.target_closing_state = {"done": True}; volume.actual_chapter_start = 1; volume.actual_chapter_end = 1
        db.add(Chapter(project_id=project_id, number=1, content="收束", status="QUALITY_APPROVED", active=True))
        db.commit(); volume_id = volume.id
    character = client.post(f"/projects/{project_id}/volumes/{volume_id}/characters", json={"name": "沈砚", "goals": {"current": "追查真相"}})
    assert character.status_code == 201, character.text
    assert character.json()["guidance"]["analysis"]["affected_character_ids"]
    direction = client.post(f"/projects/{project_id}/volumes/{volume_id}/plot-direction", json={"global_plot_direction": "主角必须先保护证人"})
    assert direction.status_code == 200, direction.text
    assert direction.json()["requires_replan"] is True


def test_foreshadowing_context_respects_payoff_window_and_status_transitions(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "foreshadow-context"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume_number = volume.volume_number
        volume_id = volume.id
    seeded = client.post(f"/projects/{project_id}/volumes/{volume_id}/foreshadowings", json={"foreshadow_ref": "secret-door", "title": "密门", "earliest_payoff_volume": 2, "target_payoff_volume": 3}).json()
    with Session() as db:
        from app.author_guided_volume import AuthorGuidedVolumeService
        volume = db.get(VolumeContract, volume_id)
        context = AuthorGuidedVolumeService().continuity_context(db, volume)
        assert seeded["id"] in {item["id"] for item in context["forbidden_to_reveal"]}
    touched = client.post(f"/projects/{project_id}/foreshadowings/{seeded['id']}/status", json={"status": "TOUCHED", "volume_id": volume_id})
    assert touched.status_code == 200
    paid = client.post(f"/projects/{project_id}/foreshadowings/{seeded['id']}/status", json={"status": "PAID_OFF", "volume_id": volume_id})
    assert paid.status_code == 200
    assert paid.json()["status"] == ForeshadowingStatus.PAID_OFF.value


def test_author_run_takeover_and_continue_are_durable(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "controls"}).json()
    run_id = created["id"]
    takeover = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/takeover")
    assert takeover.status_code == 200 and takeover.json()["pause_reason"] == "AUTHOR_TAKEOVER"
    run_url = f"/projects/{project_id}/author-guided-volume/runs/{run_id}"
    returned = client.post(f"{run_url}/return-control", json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"})
    assert returned.status_code == 200
    assert returned.json()["status"] == "PAUSED" and returned.json()["pause_reason"] == "AUTHOR_TAKEOVER"
    assert returned.json()["context"]["author_control_return_confirmation"] == "RETURN_CONTROL_TO_AUTOMATION"
    assert client.post(f"{run_url}/return-control", json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"}).status_code == 200
    continued = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/continue")
    assert continued.status_code == 200
    assert continued.json()["id"] == run_id and continued.json()["status"] == "RUNNING"
    with Session() as db:
        assert db.get(AutoDirectorRun, run_id).context["execute_window"] is True


def test_author_takeover_blocks_every_resume_route_until_explicit_control_return(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "takeover-return-gate"}).json()
    run_id = created["id"]
    volume_id = created["context"]["volume_id"]
    next_volume = VolumeContract(
        project_id=project_id,
        book_contract_id=created["context"]["book_contract_id"],
        volume_number=2,
        title="合成续卷",
    )
    with Session() as db:
        db.add(next_volume)
        db.commit()
        next_volume_id = next_volume.id
    run_url = f"/projects/{project_id}/author-guided-volume/runs/{run_id}"
    assert client.post(f"{run_url}/takeover").status_code == 200
    second_run = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": "takeover-new-run-bypass"},
    )
    assert second_run.status_code == 409
    assert second_run.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"

    bypass_requests = [
        (f"{run_url}/continue", None),
        (f"{run_url}/retry", None),
        (f"/projects/{project_id}/auto-director/runs/{run_id}/resume", None),
        (f"/projects/{project_id}/auto-director/runs/{run_id}/retry", None),
        (f"/projects/{project_id}/auto-director/runs/{run_id}/adopt-chapter", None),
        (f"/projects/{project_id}/auto-director/runs/{run_id}/select-direction", {"direction": {"title": "synthetic"}}),
        (f"/projects/{project_id}/volumes/{volume_id}/start", None),
        (f"/projects/{project_id}/volumes/{volume_id}/continue", None),
        (f"/projects/{project_id}/volumes/{volume_id}/extend", None),
        (f"/projects/{project_id}/volumes/{next_volume_id}/start", None),
        (f"/projects/{project_id}/volumes/{next_volume_id}/continue", None),
        (f"/projects/{project_id}/volumes/{next_volume_id}/extend", None),
    ]
    for url, payload in bypass_requests:
        response = client.post(url, json=payload) if payload is not None else client.post(url)
        assert response.status_code == 409, (url, response.text)
        assert response.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
        run = client.get(run_url).json()
        assert run["status"] == "PAUSED" and run["pause_reason"] == "AUTHOR_TAKEOVER"
        assert not (run.get("context") or {}).get("author_control_returned_at")
        assert (run.get("context") or {}).get("author_control_return_required") is True

    assert client.post(f"{run_url}/return-control", json={"confirmation": "NOT_CONFIRMED"}).status_code == 422
    inactive = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{run_id}/return-control",
        json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    )
    assert inactive.status_code == 200
    assert inactive.json()["status"] == "PAUSED" and inactive.json()["pause_reason"] == "AUTHOR_TAKEOVER"
    assert inactive.json()["context"]["author_control_return_required"] is False
    assert client.post(f"{run_url}/takeover").status_code == 200
    retakeover = client.get(run_url).json()
    assert retakeover["context"]["author_control_return_required"] is True
    assert not retakeover["context"].get("author_control_returned_at")
    assert client.post(f"{run_url}/pause", json={"reason": "attempted takeover bypass"}).status_code == 200
    assert client.post(f"/projects/{project_id}/auto-director/runs/{run_id}/pause").status_code == 200
    assert client.get(run_url).json()["pause_reason"] == "AUTHOR_TAKEOVER"
    continued = client.post(f"{run_url}/continue")
    assert continued.status_code == 409
    assert continued.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    returned = client.post(f"{run_url}/return-control", json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"})
    assert returned.status_code == 200 and returned.json()["status"] == "PAUSED"
    continued = client.post(f"{run_url}/continue")
    assert continued.status_code == 200 and continued.json()["status"] == "RUNNING"


def test_return_control_cannot_be_authorized_without_takeover(monkeypatch):
    client, _, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "return-without-takeover"}).json()
    response = client.post(
        f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/return-control",
        json={"confirmation": "RETURN_CONTROL_TO_AUTOMATION"},
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "AUTHOR_TAKEOVER_NOT_ACTIVE"


def test_volume_start_uses_project_takeover_gate_for_other_run_modes(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    author_run = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": "volume-lock-author-source"},
    ).json()
    volume_id = author_run["context"]["volume_id"]
    book_contract_id = author_run["context"]["book_contract_id"]
    successor = VolumeContract(
        project_id=project_id,
        book_contract_id=book_contract_id,
        volume_number=2,
        title="合成续卷",
    )
    with Session() as db:
        db.add(successor)
        db.commit()
        successor_id = successor.id

    full_auto = client.post(
        f"/projects/{project_id}/auto-director/runs",
        json={"inspiration": "synthetic cross-mode takeover", "idempotency_key": "volume-lock-full-auto"},
    )
    assert full_auto.status_code == 201, full_auto.text
    full_auto_url = f"/projects/{project_id}/auto-director/runs/{full_auto.json()['id']}"
    takeover = client.post(f"{full_auto_url}/takeover")
    assert takeover.status_code == 200, takeover.text

    response = client.post(f"/projects/{project_id}/volumes/{successor_id}/start")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "AUTHOR_CONTROL_RETURN_REQUIRED"
    with Session() as db:
        successor_runs = db.scalars(
            select(AutoDirectorRun).where(
                AutoDirectorRun.project_id == project_id,
                AutoDirectorRun.context["volume_id"].as_string() == successor_id,
            )
        ).all()
    assert successor_runs == []


def test_volume_retry_rechecks_takeover_after_nested_retry_commit(monkeypatch):
    import app.routes.author_guided_volume as author_route
    from fastapi import HTTPException

    run = SimpleNamespace(
        id="synthetic-run",
        status=AutoDirectorRunStatus.FAILED,
        current_stage=AutoDirectorStage.FAILED,
        pause_reason="MODEL_OUTPUT_INVALID",
        context={},
    )
    events = []
    monkeypatch.setattr(author_route, "_wake_volume_run", lambda *_args: run)
    monkeypatch.setattr(author_route, "_retry_checkpoint", lambda *_args: object())

    def commit_retry(*_args):
        events.append("retry-committed")

    def check_project_gate(*_args):
        events.append("project-gate-rechecked")
        raise HTTPException(status_code=409, detail={"code": "AUTHOR_CONTROL_RETURN_REQUIRED"})

    monkeypatch.setattr(author_route, "retry_author_guided_run", commit_retry)
    monkeypatch.setattr(author_route, "require_project_automation_control_returned", check_project_gate)

    with pytest.raises(HTTPException) as failure:
        author_route._resume_volume_run(object(), "synthetic-project", "synthetic-volume")

    assert failure.value.status_code == 409
    assert events == ["retry-committed", "project-gate-rechecked"]


@pytest.mark.parametrize("attempt,maximum,expected", [(1, 2, "RUNNING"), (3, 2, "BLOCKED"), (1, 0, "BLOCKED")])
def test_author_retry_uses_current_checkpoint_budget(monkeypatch, attempt, maximum, expected):
    import app.routes.author_guided_volume as author_route

    client, Session, project_id = _setup(monkeypatch)
    monkeypatch.setattr(author_route, "read_additional_spend_summary", lambda *_args: {
        "available": True,
        "control_status": "ACTIVE",
        "unknown_usage_reservation_held": False,
        "in_flight_call_count": 0,
        "unknown_usage_calls": 0,
    })
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "author-retry-budget"}).json()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        old = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.CHAPTER_EXECUTION, status=AutoDirectorStepStatus.FAILED, attempt=99, input_fingerprint="old-chapter")
        current = AutoDirectorStep(run_id=run.id, stage=AutoDirectorStage.QUALITY_REVIEW, status=AutoDirectorStepStatus.FAILED, attempt=attempt, input_fingerprint="current-critic")
        db.add_all([old, current]); db.flush()
        run.status = "FAILED"; run.current_stage = AutoDirectorStage.FAILED
        run.context = {**run.context, "failed_step_id": current.id}
        run.settings = {**run.settings, "max_retries": maximum}
        db.commit()
    url = f"/projects/{project_id}/author-guided-volume/runs/{created['id']}"
    body = client.post(f"{url}/retry").json()
    assert body["status"] == expected
    duplicate = client.post(f"{url}/retry").json()
    assert duplicate["status"] == expected
    if expected == "BLOCKED":
        assert body["pause_reason"] == "MAX_RETRIES_REACHED"
        assert client.post(f"{url}/continue").json()["status"] == "BLOCKED"


def _author_retry_state(Session, run_id):
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        steps = db.scalars(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run_id).order_by(AutoDirectorStep.id)).all()
        return {
            "status": run.status.value,
            "current_stage": run.current_stage.value,
            "pause_reason": run.pause_reason,
            "next_action": run.next_action,
            "context": dict(run.context or {}),
            "worker_claim_token": run.worker_claim_token,
            "worker_lease_until": run.worker_lease_until,
            "steps": [(step.id, step.status.value, step.attempt) for step in steps],
        }


@pytest.mark.parametrize(
    ("summary", "reason"),
    [
        ({"available": False, "control_status": "UNAVAILABLE", "unknown_usage_reservation_held": False, "in_flight_call_count": 0, "reason_code": "WORKSPACE_NOT_CONFIGURED"}, "unavailable"),
        ({"available": True, "control_status": "USAGE_UNKNOWN", "unknown_usage_reservation_held": False, "in_flight_call_count": 0}, "non-active control"),
        ({"available": True, "control_status": "ACTIVE", "unknown_usage_reservation_held": True, "in_flight_call_count": 0}, "held unknown-use reservation"),
        ({"available": True, "control_status": "ACTIVE", "unknown_usage_reservation_held": False, "in_flight_call_count": 1}, "in-flight call"),
    ],
)
def test_author_retry_requires_reconciled_spend_before_changing_run(monkeypatch, tmp_path, summary, reason):
    import app.routes.author_guided_volume as author_route

    client, Session, project_id = _setup(monkeypatch)
    workspace = tmp_path / "synthetic-workspace"
    workspace.mkdir()
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    read_calls = []

    def read_summary(actual_workspace, actual_project_id):
        read_calls.append((actual_workspace, actual_project_id))
        return dict(summary)

    monkeypatch.setattr(author_route, "read_additional_spend_summary", read_summary)
    created = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": f"retry-spend-gate-{reason}"},
    ).json()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        prior = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=1,
            input_fingerprint="retry-spend-current-checkpoint",
        )
        db.add(prior)
        db.flush()
        run.status = AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.FAILED
        run.context = {**run.context, "failed_step_id": prior.id}
        db.commit()

    run_id = created["id"]
    before = _author_retry_state(Session, run_id)
    response = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/retry")

    assert response.status_code == 409, f"{reason}: {response.text}"
    assert response.json()["detail"]["code"] == "RETRY_SPEND_RECONCILIATION_REQUIRED"
    assert _author_retry_state(Session, run_id) == before
    assert read_calls == [(workspace.resolve(), project_id)]


def test_author_retry_allows_active_spend_control_with_historical_unknown_calls(monkeypatch, tmp_path):
    import app.routes.author_guided_volume as author_route

    client, Session, project_id = _setup(monkeypatch)
    workspace = tmp_path / "synthetic-workspace"
    workspace.mkdir()
    monkeypatch.setenv("TIDAL_ECHO_WORKSPACE_ROOT", str(workspace))
    read_calls = []

    def read_summary(actual_workspace, actual_project_id):
        read_calls.append((actual_workspace, actual_project_id))
        return {
            "available": True,
            "control_status": "ACTIVE",
            "unknown_usage_reservation_held": False,
            "in_flight_call_count": 0,
            "unknown_usage_calls": 31,
        }

    monkeypatch.setattr(author_route, "read_additional_spend_summary", read_summary)
    created = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"idempotency_key": "retry-spend-gate-active"},
    ).json()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        checkpoint = AutoDirectorStep(
            run_id=run.id,
            stage=AutoDirectorStage.CHAPTER_EXECUTION,
            status=AutoDirectorStepStatus.FAILED,
            attempt=1,
            input_fingerprint="retry-spend-active-checkpoint",
        )
        db.add(checkpoint)
        db.flush()
        run.status = AutoDirectorRunStatus.FAILED
        run.current_stage = AutoDirectorStage.FAILED
        run.context = {**run.context, "failed_step_id": checkpoint.id}
        db.commit()

    response = client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/retry")

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "RUNNING"
    assert read_calls == [(workspace.resolve(), project_id)]
    state = _author_retry_state(Session, created["id"])
    assert state["status"] == "RUNNING"
    assert state["worker_claim_token"] is None


def test_next_volume_window_inherits_only_sealed_snapshot_reference(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "next-volume"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        current = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        current.status = VolumeContractStatus.READY_TO_SEAL
        current.actual_chapter_start = 1; current.actual_chapter_end = 1
        db.add(Chapter(project_id=project_id, number=1, content="完成", status="QUALITY_APPROVED", active=True))
        from app.author_guided_volume import AuthorGuidedVolumeService
        snapshot = AuthorGuidedVolumeService().create_snapshot(db, current)
        current.status = VolumeContractStatus.SEALED; current.sealed_snapshot_id = snapshot.id
        db.commit(); current_id = current.id
    response = client.post(f"/projects/{project_id}/volumes/{current_id}/next")
    assert response.status_code == 200, response.text
    next_window_id = response.json()["window"]["id"]
    next_volume_id = response.json()["volume"]["id"]
    with Session() as db:
        window = db.get(ChapterPlanningWindow, next_window_id)
        assert window.source_volume_snapshot_id == response.json()["source_snapshot_id"]
        assert window.start_chapter_number == 2
    started = client.post(f"/projects/{project_id}/volumes/{next_volume_id}/start")
    assert started.status_code == 200, started.text
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        next_run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.context["volume_id"].as_string() == next_volume_id))
        assert next_run and next_run.status.value == "RUNNING"
        assert next_run.context["current_volume_number"] == 2
        assert next_run.context["window_id"] == next_window_id


def _prepare_auto_cross_boundary(Session, project_id, *, processed=1, chapter_budget=5, token_budget=0, tokens_used=0, include_next_plan=True):
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        project = db.get(Project, project_id)
        service = AuthorGuidedVolumeService()
        contract = service.ensure_contract(db, project, {
            "title": "自动跨卷测试", "auto_cross_volume": True,
            "continuous_chapter_progression": True,
            "operational_run_chapter_budget": chapter_budget,
            "operational_token_budget": token_budget or None,
        })
        volume = service.ensure_volume(db, project, contract, {
            "volume_goal": "完成当前调查", "core_conflict": "线索带来代价",
            "target_closing_state": {"case": "closed"},
        })
        volume.target_closing_state = {"case": "closed"}
        volume.actual_chapter_start = 1
        volume.actual_chapter_end = 1
        plan = StoryPlan(project_id=project_id, version=1, source_fingerprint="auto-cross-test")
        db.add(plan); db.flush()
        task = StoryPlanChapter(project_id=project_id, plan_id=plan.id, number=1, volume_number=1, arc_number=1, title="收束", summary="完成调查", objective="结案", conflict="代价", end_state={"case": "closed"})
        db.add(task)
        db.add(Chapter(project_id=project_id, number=1, content="本卷完成", status="QUALITY_APPROVED", active=True))
        if include_next_plan:
            db.add(StoryPlanVolume(plan_id=plan.id, number=2, title="第二卷", summary="承接后果", start_chapter=2, end_chapter=3, major_conflict="新的阻力", end_state={"case": "resolved"}))
        window = ChapterPlanningWindow(project_id=project_id, volume_id=volume.id, start_chapter_number=1, end_chapter_number=1, status=ChapterWindowStatus.ACTIVE, plan_fingerprint="auto-cross-window")
        db.add(window); db.flush()
        request = {"auto_cross_volume": True, "continuous_chapter_progression": True, "operational_run_chapter_budget": chapter_budget}
        run = AutoDirectorRun(
            project_id=project_id, idempotency_key=f"auto-cross-{processed}-{chapter_budget}-{token_budget}-{tokens_used}-{include_next_plan}",
            run_mode="AUTHOR_GUIDED_VOLUME", status=AutoDirectorRunStatus.PAUSED,
            current_stage=AutoDirectorStage.VOLUME_PROGRESS_ASSESSMENT,
            settings={"operational_run_chapter_budget": chapter_budget, "max_chapters": chapter_budget, "operational_token_budget": token_budget, "max_tokens": token_budget},
            token_usage={"total_tokens": tokens_used}, total_tokens=tokens_used,
            context={"request": request, "book_contract_id": contract.id, "volume_id": volume.id, "current_volume_number": 1, "window_id": window.id, "current_chapter_number": 2, "execute_window": True, "window_complete": True, "processed_this_run": processed, "adopted_this_run": processed, "generated_this_run": processed, "last_adopted_chapter_number": 1},
        )
        db.add(run)
        db.commit()
    return run.id


def test_auto_cross_volume_seals_snapshot_and_reuses_run_budget(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=1, chapter_budget=5)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        old_volume_id = run.context["volume_id"]
        old_context = dict(run.context)
        result = AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        db.refresh(run)
        old_volume = db.get(VolumeContract, old_volume_id)
        next_volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        snapshot = db.get(VolumeContinuitySnapshot, old_volume.sealed_snapshot_id)
        assert result.id == run.id
        assert old_volume.status == VolumeContractStatus.SEALED
        assert snapshot is not None
        assert next_volume.status == VolumeContractStatus.ACTIVE
        assert next_volume.opening_state["source_volume_snapshot_id"] == snapshot.id
        assert run.context["volume_id"] == next_volume.id
        assert run.context["processed_this_run"] == old_context["processed_this_run"]
        assert run.status == AutoDirectorRunStatus.RUNNING
        assert run.pause_reason is None


def test_auto_cross_volume_seals_before_chapter_budget_pause(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=5, chapter_budget=5)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        old_volume_id = run.context["volume_id"]
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        old_volume = db.get(VolumeContract, old_volume_id)
        next_volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        assert old_volume.status == VolumeContractStatus.SEALED
        assert old_volume.sealed_snapshot_id
        assert next_volume.status == VolumeContractStatus.ACTIVE
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED"
        assert run.context["volume_id"] == next_volume.id


def test_auto_cross_volume_seals_then_pauses_when_token_budget_is_exhausted(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=1, chapter_budget=5, token_budget=10, tokens_used=10)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        old_volume_id = run.context["volume_id"]
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        old_volume = db.get(VolumeContract, old_volume_id)
        next_volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        assert old_volume.status == VolumeContractStatus.SEALED
        assert next_volume.status == VolumeContractStatus.ACTIVE
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.pause_reason == "TOKEN_BUDGET_EXCEEDED"
        assert "增加预算" in run.next_action


def test_auto_cross_volume_missing_successor_plan_keeps_resumable_draft(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=2, chapter_budget=5, tokens_used=41, include_next_plan=False)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        old_volume_id = run.context["volume_id"]
        original_context = dict(run.context)
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        old_volume = db.get(VolumeContract, old_volume_id)
        successor = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        assert old_volume.status == VolumeContractStatus.SEALED
        assert old_volume.sealed_snapshot_id
        assert run.status == AutoDirectorRunStatus.BLOCKED
        assert run.pause_reason == "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED"
        assert successor.status == VolumeContractStatus.DRAFT
        assert successor.opening_state["source_volume_snapshot_id"] == old_volume.sealed_snapshot_id
        assert run.context["volume_id"] == old_volume_id
        assert run.context["processed_this_run"] == original_context["processed_this_run"] == 2
        assert run.total_tokens == 41
        assert run.context["auto_cross_volume_checkpoint"]["next_volume_id"] == successor.id
        assert run.context["auto_cross_volume_checkpoint"]["source_snapshot_id"] == old_volume.sealed_snapshot_id
        assert run.context["auto_cross_volume_checkpoint"]["missing_fields"] == ["volume_goal", "core_conflict", "target_closing_state"]

    volumes = client.get(f"/projects/{project_id}/volumes").json()
    successor_payload = next(item for item in volumes if item["volume_number"] == 2)
    assert successor_payload["auto_cross_volume_checkpoint"]["missing_fields"] == ["volume_goal", "core_conflict", "target_closing_state"]
    assert successor_payload["source_snapshot"]["available"] is True
    assert successor_payload["source_snapshot"]["id"] == successor_payload["opening_state"]["source_volume_snapshot_id"]
    assert "第 2 卷缺少下一卷目标、核心冲突、结束状态" in client.get(f"/projects/{project_id}/author-guided-volume/runs/{run_id}").json()["next_action"]
    manual_start = client.post(f"/projects/{project_id}/volumes/{successor_payload['id']}/start")
    assert manual_start.status_code == 409
    assert manual_start.json()["detail"]["code"] == "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED"
    manual_next = client.post(f"/projects/{project_id}/volumes/{old_volume_id}/next")
    assert manual_next.status_code == 409
    assert manual_next.json()["detail"]["code"] == "AUTO_CROSS_VOLUME_NEXT_PLAN_REQUIRED"


def test_auto_cross_volume_partial_plan_reports_only_missing_fields(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, include_next_plan=False)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        plan = db.scalar(select(StoryPlan).where(StoryPlan.project_id == project_id))
        db.add(StoryPlanVolume(
            plan_id=plan.id,
            number=2,
            title="第二卷",
            summary="",
            start_chapter=2,
            end_chapter=6,
            major_conflict="档案管理局封锁原始记录",
            end_state={},
        ))
        db.commit()
        run = db.get(AutoDirectorRun, run_id)
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        successor = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        assert successor.volume_goal is None
        assert successor.core_conflict == "档案管理局封锁原始记录"
        assert run.context["auto_cross_volume_checkpoint"]["missing_fields"] == ["volume_goal", "target_closing_state"]

    payload = next(item for item in client.get(f"/projects/{project_id}/volumes").json() if item["volume_number"] == 2)
    assert payload["auto_cross_volume_checkpoint"]["missing_fields"] == ["volume_goal", "target_closing_state"]


def test_auto_cross_volume_plan_recovery_resumes_same_run_and_budget(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=2, chapter_budget=5, tokens_used=41, include_next_plan=False)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        next_volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2))
        source_snapshot_id = next_volume.opening_state["source_volume_snapshot_id"]

    updated = client.patch(f"/projects/{project_id}/volumes/{next_volume.id}/contract", json={
        "volume_goal": "追查旧档案背后的失踪名单",
        "core_conflict": "档案管理局封锁原始记录并追捕调查者",
        "target_closing_state": {"project": {"name": "作者卷级测试"}},
        "author_note": "补齐自动跨卷规划",
    })
    assert updated.status_code == 200, updated.text

    resumed = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/continue")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["id"] == run_id
    assert resumed.json()["status"] == "RUNNING"
    assert resumed.json()["context"]["volume_id"] != next_volume.id
    assert resumed.json()["context"]["processed_this_run"] == 2
    assert resumed.json()["token_usage"]["total_tokens"] == 41

    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        successor = db.get(VolumeContract, next_volume.id)
        source_volume = db.get(VolumeContract, run.context["auto_cross_volume_checkpoint"]["source_volume_id"])
        assert run.id == run_id
        assert run.context["volume_id"] == successor.id
        assert run.context["processed_this_run"] == 2
        assert run.total_tokens == 41
        assert successor.status == VolumeContractStatus.ACTIVE
        assert successor.opening_state["source_volume_snapshot_id"] == source_snapshot_id
        assert source_volume.sealed_snapshot_id == source_snapshot_id
        assert db.scalar(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == successor.id)).source_volume_snapshot_id == source_snapshot_id


def test_disabling_auto_cross_volume_after_seal_keeps_source_volume_blocked(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(
        Session, project_id, processed=2, chapter_budget=5, tokens_used=41, include_next_plan=False,
    )
    from app.author_guided_volume import AuthorGuidedVolumeService

    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        source_volume_id = run.context["volume_id"]
        AuthorGuidedVolumeService().advance_run(db, run)
        db.commit()
        source_volume = db.get(VolumeContract, source_volume_id)
        snapshot_id = source_volume.sealed_snapshot_id
        original_window_id = run.context["window_id"]
        successor = db.scalar(select(VolumeContract).where(
            VolumeContract.project_id == project_id,
            VolumeContract.volume_number == 2,
        ))
        successor_id = successor.id

    setting = client.patch(
        f"/projects/{project_id}/book-contract/automation",
        json={"auto_cross_volume": False},
    )
    assert setting.status_code == 200, setting.text
    assert setting.json()["auto_cross_volume"] is False

    updated = client.patch(f"/projects/{project_id}/volumes/{successor_id}/contract", json={
        "volume_goal": "追查旧档案背后的失踪名单",
        "core_conflict": "档案管理局封锁原始记录并追捕调查者",
        "target_closing_state": {"project": {"name": "作者卷级测试"}},
        "author_note": "补齐自动跨卷规划",
    })
    assert updated.status_code == 200, updated.text

    resumed = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/continue")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "RUNNING"

    from app.auto_director import AutoDirectorOrchestrator
    authoring_calls = []

    def unexpected_authoring(self, run):
        authoring_calls.append(run.id)

    monkeypatch.setattr(AutoDirectorOrchestrator, "advance_to_pause", unexpected_authoring)
    assert AutoDirectorWorker(Session, poll_seconds=0).run_once() is True

    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        source_volume = db.get(VolumeContract, source_volume_id)
        snapshot = db.get(VolumeContinuitySnapshot, snapshot_id)
        source_windows = db.scalars(select(ChapterPlanningWindow).where(
            ChapterPlanningWindow.volume_id == source_volume_id,
        )).all()
        assert run.status == AutoDirectorRunStatus.BLOCKED
        assert run.pause_reason == "AUTO_CROSS_VOLUME_DISABLED_AFTER_SEAL"
        assert "重新开启作品自动跨卷" in run.next_action
        assert run.context["auto_cross_volume_checkpoint"]["source_snapshot_id"] == snapshot_id
        assert run.context["auto_cross_volume_checkpoint"]["next_volume_id"] == successor_id
        assert source_volume.status == VolumeContractStatus.SEALED
        assert source_volume.sealed_snapshot_id == snapshot.id == snapshot_id
        assert [window.id for window in source_windows] == [original_window_id]
        assert authoring_calls == []


def test_auto_cross_volume_transition_is_idempotent(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    run_id = _prepare_auto_cross_boundary(Session, project_id, processed=1, chapter_budget=5)
    from app.author_guided_volume import AuthorGuidedVolumeService
    with Session() as db:
        service = AuthorGuidedVolumeService()
        run = db.get(AutoDirectorRun, run_id)
        original_volume = db.get(VolumeContract, run.context["volume_id"])
        original_context = dict(run.context)
        service.advance_run(db, run)
        db.flush()
        first_snapshot_id = original_volume.sealed_snapshot_id
        service._transition_auto_cross_volume(db, run, db.get(Project, project_id), db.get(BookContract, run.context["book_contract_id"]), original_volume, original_context.get("request") or {}, original_context, 5)
        db.commit()
        snapshots = db.scalars(select(VolumeContinuitySnapshot).where(VolumeContinuitySnapshot.volume_id == original_volume.id)).all()
        successors = db.scalars(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 2)).all()
        assert len(snapshots) == 1
        assert snapshots[0].id == first_snapshot_id
        assert len(successors) == 1


def test_unseal_reseal_creates_immutable_snapshot_and_replans_next_volume(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "reseal-snapshot"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()

    from app.author_guided_volume import AuthorGuidedVolumeError, AuthorGuidedVolumeService
    service = AuthorGuidedVolumeService()
    with Session() as db:
        project = db.get(Project, project_id)
        contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id, VolumeContract.volume_number == 1))
        actor = Character(project_id=project_id, name="主角", current_state={"location_id": "old-location", "stance": "第一版"})
        db.add(actor); db.flush()
        db.add(CharacterKnowledge(character_id=actor.id, proposition="第一版已知事实", status=KnowledgeStatus.KNOWN))
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1
        volume.target_closing_state = {"case": "closed"}
        db.add(Chapter(project_id=project_id, number=1, content="本卷结束", status="QUALITY_APPROVED", active=True))
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"case": "closed"}
        db.flush()

        first = service.seal(db, volume, author_confirmed=True)
        first_snapshot = db.get(VolumeContinuitySnapshot, first.sealed_snapshot_id)
        first_payload = {"character_states": dict(first_snapshot.character_states), "fingerprint": first_snapshot.source_fingerprint, "id": first_snapshot.id}
        next_volume = service.ensure_volume(db, project, contract, {"opening_state": {"source_volume_snapshot_id": first_snapshot.id}}, 2)
        old_window = service.ensure_window(db, project, next_volume, size=2)
        service.ensure_window_tasks(db, project, next_volume, old_window, contract)
        old_plan_id = next((item.id for item in db.scalars(select(StoryPlan).where(StoryPlan.project_id == project_id)).all() if (item.generation_report or {}).get("author_window_id") == old_window.id), None)
        db.commit()

        service.unseal(db, volume, "作者修正封存状态")
        character = db.get(Character, actor.id)
        character.current_state = {"location_id": "new-location", "stance": "修订版"}
        db.add(CharacterKnowledge(character_id=actor.id, proposition="修订版新事实", status=KnowledgeStatus.KNOWN))
        with pytest.raises(AuthorGuidedVolumeError, match="VOLUME_SOURCE_SNAPSHOT_STALE"):
            service.continuity_context(db, next_volume)
        db.refresh(old_window)
        assert old_window.status.value == "STALE" and old_window.error_code == "SOURCE_VOLUME_UNSEALED"
        assert first_snapshot.character_states == first_payload["character_states"]
        db.commit()

        resealed = service.seal(db, volume, author_confirmed=True)
        second_snapshot = db.get(VolumeContinuitySnapshot, resealed.sealed_snapshot_id)
        assert second_snapshot.id != first_snapshot.id
        assert second_snapshot.snapshot_version == 2
        assert second_snapshot.character_states[actor.id]["current_state"]["stance"] == "修订版"
        assert any(item["proposition"] == "修订版新事实" and item["knowledge_id"] for item in second_snapshot.character_states[actor.id]["known_facts_at_seal"])
        assert first_snapshot.id == first_payload["id"] and first_snapshot.source_fingerprint == first_payload["fingerprint"]
        assert first_snapshot.character_states == first_payload["character_states"]

        db.refresh(next_volume)
        assert next_volume.opening_state["source_volume_snapshot_id"] == second_snapshot.id
        db.refresh(old_window)
        assert old_window.status.value == "STALE"
        assert old_window.error_code == "SOURCE_VOLUME_SNAPSHOT_CHANGED"
        # The stale window retains its old source as an audit record. Continue
        # reuses its chapter range, binds the new snapshot, and creates a fresh
        # author plan whose continuity input has the updated character state.
        continuity = service.continuity_context(db, next_volume)
        assert continuity["source_snapshot_id"] == second_snapshot.id
        assert continuity["character_states"][actor.id]["current_state"]["stance"] == "修订版"
        resumed_window = service.ensure_window(db, project, next_volume, size=2)
        assert resumed_window.id == old_window.id
        assert resumed_window.source_volume_snapshot_id == second_snapshot.id
        assert resumed_window.status.value == "ACTIVE" and resumed_window.error_code is None
        new_task_ids = service.ensure_window_tasks(db, project, next_volume, resumed_window, contract)
        new_plans = db.scalars(select(StoryPlan).where(StoryPlan.project_id == project_id)).all()
        new_plan = next(item for item in new_plans if (item.generation_report or {}).get("author_window_id") == resumed_window.id and (item.generation_report or {}).get("author_window_source_snapshot_id") == second_snapshot.id)
        assert new_plan.id != old_plan_id
        assert new_plan.framing["continuity_constraints"]["source_snapshot_id"] == second_snapshot.id
        assert new_plan.framing["continuity_constraints"]["character_states"][actor.id]["current_state"]["stance"] == "修订版"
        assert len(new_task_ids) == 2
        snapshots = db.scalars(select(VolumeContinuitySnapshot).where(VolumeContinuitySnapshot.volume_id == volume.id).order_by(VolumeContinuitySnapshot.snapshot_version)).all()
        assert [(item.snapshot_version, item.id) for item in snapshots] == [(1, first_snapshot.id), (2, second_snapshot.id)]


def test_sealed_snapshot_does_not_expose_future_character_secret(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "cognition"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        character = Character(project_id=project_id, name="主角", secrets=["导演内部未来答案"], profile={"public": "调查员"})
        db.add(character); db.flush()
        volume.status = VolumeContractStatus.READY_TO_SEAL; volume.actual_chapter_start = 1; volume.actual_chapter_end = 1
        db.add(Chapter(project_id=project_id, number=1, content="收束", status="QUALITY_APPROVED", active=True))
        from app.author_guided_volume import AuthorGuidedVolumeService
        snapshot = AuthorGuidedVolumeService().create_snapshot(db, volume)
        db.add(CharacterKnowledge(character_id=character.id, proposition="未来才揭示的秘密", status=KnowledgeStatus.KNOWN, source="future-scene"))
        db.commit()
        assert "secrets" not in snapshot.character_states[character.id]
        assert not any(item["proposition"] == "未来才揭示的秘密" for item in snapshot.character_states[character.id]["known_facts_at_seal"])


def test_author_can_update_unsealed_volume_contract_but_not_sealed_volume(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "volume-contract"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume_id = volume.id
        version = volume.version
    updated = client.patch(f"/projects/{project_id}/volumes/{volume_id}/contract", json={"volume_goal": "作者指定的新目标", "author_note": "调整本卷目标"})
    assert updated.status_code == 200, updated.text
    assert updated.json()["volume"]["version"] == version + 1
    with Session() as db:
        volume = db.get(VolumeContract, volume_id)
        volume.status = VolumeContractStatus.SEALED
        db.commit()
    rejected = client.patch(f"/projects/{project_id}/volumes/{volume_id}/contract", json={"volume_goal": "不应修改", "author_note": "尝试修改封存卷"})
    assert rejected.status_code == 409


def test_dynamic_length_and_window_rollover_do_not_use_estimate_as_completion_limit(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"estimated_chapters": 600, "window_size": 5, "idempotency_key": "dynamic-length"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        window = db.scalar(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume.id))
        assert contract.length_policy["estimated_chapters"] == 600
        assert db.scalar(select(StoryPlanChapter.number).where(StoryPlanChapter.project_id == project_id).order_by(StoryPlanChapter.number.desc())) == 5
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1
        volume.target_closing_state = {"done": True}
        db.add(Chapter(project_id=project_id, number=1, content="已收束", status="QUALITY_APPROVED", active=True))
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"done": True}
        db.commit()
        report = __import__("app.author_guided_volume", fromlist=["AuthorGuidedVolumeService"]).AuthorGuidedVolumeService().progress(db, volume)
        assert report["should_prepare_seal"] is True
        assert report["reason"]
    with Session() as db:
        other_project = Project(name="另一部小说", story_seed="独立故事")
        db.add(other_project); db.commit(); other_project_id = other_project.id
    other_response = client.post(f"/projects/{other_project_id}/author-guided-volume/runs", json={"estimated_chapters": 300, "idempotency_key": "independent"})
    assert other_response.status_code == 201
    with Session() as db:
        other = db.scalar(select(BookContract).where(BookContract.project_id == other_project_id))
        assert other.length_policy["estimated_chapters"] == 300
        assert other.id != contract.id
    client.post(f"/projects/{other_project_id}/author-guided-volume/runs/{other_response.json()['id']}/pause", json={"reason": "fixture idle"})

    import app.auto_director as volume_module
    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": 3}
        run.status = "COMPLETED"
        return run
    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue")
    with Session() as db:
        db.expire_all()
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    worker.run_once()  # Persist the semantic planning checkpoint.
    worker.run_once()  # Execute the mocked runtime checkpoint.
    with Session() as db:
        windows = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume.id).order_by(ChapterPlanningWindow.start_chapter_number)).all()
        assert len(windows) == 2 and windows[1].start_chapter_number == 6


def test_next_window_is_not_planned_until_two_chapters_remain(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "idempotency_key": "window-horizon"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()

    import app.auto_director as volume_module

    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": 1}
        run.status = "RUNNING"
        return run

    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    assert client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue").status_code == 200
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        windows = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume.id)).all()
        assert len(windows) == 1


def test_preplanned_followup_window_is_reused_without_skipping_its_chapters(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "continuous_chapter_progression": False, "idempotency_key": "reuse-next-window"}).json()
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    worker.run_once()  # Build the first bounded window and wait for the author.
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume_id = volume.id
    assert client.post(f"/projects/{project_id}/volumes/{volume_id}/continue").status_code == 200

    state = {"adopted": 3, "status": "RUNNING"}
    import app.auto_director as volume_module

    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": state["adopted"], "adopted_this_run": state["adopted"]}
        run.status = state["status"]
        return run

    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    worker.run_once()  # Semantically plan the current window.
    worker.run_once()  # With two chapters left, pre-plan chapters 6–10.
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert "next_window_id" in run.context, {"status": run.status, "pause": run.pause_reason, "stage": run.current_stage, "last": run.context.get("last_adopted_chapter_number"), "window": run.context.get("window_id"), "execute": run.context.get("execute_window"), "next": run.next_action}
        planned_id = run.context["next_window_id"]
        planned = db.get(ChapterPlanningWindow, planned_id)
        assert (planned.start_chapter_number, planned.end_chapter_number) == (6, 10)

    state.update(adopted=5, status="PAUSED")
    worker.run_once()  # Finish chapters 1–5 and stop at this window boundary.
    assert client.post(f"/projects/{project_id}/volumes/{volume_id}/continue").status_code == 200
    state.update(adopted=5, status="RUNNING")
    worker.run_once()

    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        windows = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume_id).order_by(ChapterPlanningWindow.start_chapter_number)).all()
        task_numbers = [db.get(StoryPlanChapter, task_id).number for task_id in run.context["window_task_ids"]]
        assert run.context["window_id"] == planned_id
        assert run.context["current_chapter_number"] == 6
        assert task_numbers == [6, 7, 8, 9, 10]
        assert [(item.start_chapter_number, item.end_chapter_number) for item in windows] == [(1, 5), (6, 10)]


def test_continuous_mode_automatically_moves_to_the_next_window(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "operational_run_chapter_budget": 10, "continuous_chapter_progression": True, "idempotency_key": "continuous-windows"}).json()
    state = {"adopted": 5, "status": "PAUSED"}
    import app.auto_director as volume_module

    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": state["adopted"], "adopted_this_run": state["adopted"]}
        run.status = state["status"]
        return run

    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    worker.run_once()  # Semantically plan the first window.
    worker.run_once()  # First window is executed immediately by the new-book workflow.
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert run.context.get("window_complete") is True, {"status": run.status, "pause": run.pause_reason, "stage": run.current_stage, "last": run.context.get("last_adopted_chapter_number"), "window": run.context.get("window_id"), "execute": run.context.get("execute_window"), "next": run.next_action}
        assert run.status.value == "RUNNING"
        assert run.pause_reason is None
        assert run.context["window_complete"] is True

    state.update(adopted=5, status="RUNNING")
    worker.run_once()  # The worker opens and begins the next contiguous window.
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        window = db.get(ChapterPlanningWindow, run.context["window_id"])
        assert window.start_chapter_number == 6
        assert run.context["current_chapter_number"] == 6
        assert run.status.value == "RUNNING"

    state.update(adopted=10, status="PAUSED")
    worker.run_once()  # Respect the run budget after the second window.
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert run.status.value == "PAUSED", {"status": run.status, "pause": run.pause_reason, "window_complete": run.context.get("window_complete"), "last_processed": run.context.get("last_processed_chapter_number"), "last_adopted": run.context.get("last_adopted_chapter_number"), "processed_this_run": run.context.get("processed_this_run"), "window_id": run.context.get("window_id"), "stage": run.current_stage}
        assert run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED"
        assert run.context["window_complete"] is True


def test_quality_debt_on_last_window_chapter_still_stops_at_run_budget(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "operational_run_chapter_budget": 5, "continuous_chapter_progression": False, "idempotency_key": "quality-debt-budget"}).json()
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    worker.run_once()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        contract = db.get(BookContract, run.context["book_contract_id"])
        contract_policy = {**contract.length_policy, "continuous_chapter_progression": True}
        contract.length_policy = contract_policy
        run_request = {**run.context["request"], "continuous_chapter_progression": True, "length_policy": contract_policy}
        run.context = {**run.context, "request": run_request}
        db.commit()
    assert client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue").status_code == 200
    import app.auto_director as volume_module

    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": 4, "last_processed_chapter_number": 5, "current_chapter_number": 6, "adopted_this_run": 4, "generated_this_run": 5, "processed_this_run": 5, "quality_debts": ["QUALITY_GATE_NOT_PASS"]}
        run.status = "PAUSED"
        run.pause_reason = "RUN_CHAPTER_BUDGET_REACHED"
        run.next_action = "第五章保留质量债务"
        return run

    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    worker.run_once()  # Complete semantic planning for the continuous window.
    worker.run_once()  # Last chapter is processed but remains quality debt.
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert run.status.value == "PAUSED", {"status": run.status, "pause": run.pause_reason, "window_complete": run.context.get("window_complete"), "last_processed": run.context.get("last_processed_chapter_number"), "last_adopted": run.context.get("last_adopted_chapter_number"), "processed_this_run": run.context.get("processed_this_run"), "window_id": run.context.get("window_id"), "stage": run.current_stage}
        assert run.pause_reason == "RUN_CHAPTER_BUDGET_REACHED"
        assert run.context["window_complete"] is True
        assert run.context["last_processed_chapter_number"] == 5


def test_single_chapter_window_does_not_preplan_duplicate_followup(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 1, "idempotency_key": "single-window-horizon"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()

    import app.auto_director as volume_module

    def fake_advance(self, db, run):
        run.context = {**(run.context or {}), "last_adopted_chapter_number": 1}
        run.status = "RUNNING"
        return run

    monkeypatch.setattr(volume_module.AutoDirectorOrchestrator, "advance_to_pause", fake_advance)
    assert client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue").status_code == 200
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        windows = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume.id)).all()
        assert len(windows) == 1


def test_open_window_can_continue_after_estimated_chapter_600(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"estimated_chapters": 600, "window_size": 5, "idempotency_key": "beyond-estimate"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        from app.author_guided_volume import AuthorGuidedVolumeService
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        previous = db.scalar(select(ChapterPlanningWindow).where(ChapterPlanningWindow.volume_id == volume.id))
        db.add(Chapter(project_id=project_id, number=600, content="实际写到预估之外", status="QUALITY_APPROVED", active=True))
        db.commit()
        followup = AuthorGuidedVolumeService().ensure_followup_window(db, db.get(Project, project_id), volume, previous)
        assert followup.start_chapter_number == 601


def test_usage_summary_projects_chapter_window_volume_and_book_scopes(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "idempotency_key": "usage-scopes"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        window = db.get(ChapterPlanningWindow, run.context["window_id"])
        volume_id = window.volume_id
        for stage, payload, tokens in [
            (AutoDirectorStage.CHAPTER_EXECUTION, {"chapter_number": 1, "window_id": window.id, "volume_id": volume_id}, 5),
            (AutoDirectorStage.CHAPTER_DETAIL, {"chapter_number": 2, "window_id": window.id, "volume_id": volume_id}, 7),
            (AutoDirectorStage.VOLUME_PLANNING, {"window_id": window.id, "volume_id": volume_id}, 3),
        ]:
            db.add(AutoDirectorStep(run_id=run.id, stage=stage, status=AutoDirectorStepStatus.COMMITTED, input_fingerprint=f"scope-{tokens}", output_payload=payload, calls=1, total_tokens=tokens, prompt_tokens=tokens, completed_at=None))
        run.context = {**run.context, "current_chapter_number": 1}
        db.commit()
    summary = client.get(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}").json()["usage_summary"]
    assert summary["chapter"]["total_tokens"] == 5
    assert summary["window"]["total_tokens"] == 15
    assert summary["volume"]["total_tokens"] == 15
    assert summary["book"]["total_tokens"] == 15


def test_operational_token_budget_pauses_author_run_at_checkpoint(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"operational_token_budget": 1, "idempotency_key": "token-budget"}).json()
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    assert worker.run_once() is True
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        assert run.settings.get("max_tokens") == 1
        assert run.status == AutoDirectorRunStatus.PAUSED
        assert run.pause_reason == "AUTHOR_WINDOW_READY"
    import app.auto_director as auto_module
    from app.auto_director import AutoDirectorError
    observed_budgets = []
    def budget_error(self, db, run):
        observed_budgets.append(int((run.settings or {}).get("max_tokens") or 0))
        if observed_budgets[-1] <= 1:
            raise AutoDirectorError("TOKEN_BUDGET_EXCEEDED")
        run.status = "PAUSED"
        run.current_stage = AutoDirectorStage.CHAPTER_WINDOW_EXECUTION
        run.pause_reason = "TEST_STOP_AFTER_BUDGET_INCREASE"
        run.next_action = "test checkpoint retained"
        return run
    monkeypatch.setattr(auto_module.AutoDirectorOrchestrator, "advance_to_pause", budget_error)
    continued = client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue")
    assert continued.status_code == 200, continued.text
    assert worker.run_once() is True
    state = client.get(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}").json()
    assert state["status"] == "PAUSED" and state["pause_reason"] == "TOKEN_BUDGET_EXCEEDED", (
        f"status={state['status']} pause_reason={state['pause_reason']} current_stage={state['current_stage']} "
        f"worker_error={state['context'].get('worker_error_code')} observed_budgets={observed_budgets}"
    )
    assert worker.run_once() is False  # A paused budget checkpoint is no longer claimable.
    denied = client.post(f"/projects/{project_id}/volumes/{state['context']['volume_id']}/continue", json={})
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == "TOKEN_BUDGET_INCREASE_REQUIRED"
    raised = client.post(f"/projects/{project_id}/volumes/{state['context']['volume_id']}/continue", json={"operational_token_budget": 10})
    assert raised.status_code == 200, raised.text
    assert worker.run_once() is True
    resumed = client.get(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}").json()
    assert observed_budgets[-1] == 10
    assert resumed["status"] == "PAUSED" and resumed["pause_reason"] == "TEST_STOP_AFTER_BUDGET_INCREASE"


def test_new_worker_instance_resumes_persisted_author_checkpoint_without_duplicate_window(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"window_size": 5, "idempotency_key": "restart"}).json()
    first_worker = AutoDirectorWorker(Session, poll_seconds=0)
    assert first_worker.run_once() is True
    with Session() as db:
        before = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.project_id == project_id)).all()
        assert len(before) == 1
        before_ids = [item.id for item in before]
    client.post(f"/projects/{project_id}/author-guided-volume/runs/{created['id']}/continue")
    second_worker = AutoDirectorWorker(Session, poll_seconds=0)
    monkeypatch.setattr("app.auto_director.AutoDirectorOrchestrator.advance_to_pause", lambda self, db, run: run)
    assert second_worker.run_once() is True
    with Session() as db:
        after = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.project_id == project_id)).all()
        assert [item.id for item in after] == before_ids
        assert db.get(AutoDirectorRun, created["id"]).context["window_id"] == before_ids[0]


def test_quality_failed_chapter_blocks_volume_seal(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "quality-seal"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.target_closing_state = {"done": True}; volume.actual_chapter_start = 1; volume.actual_chapter_end = 1
        db.add(Chapter(project_id=project_id, number=1, content="有草稿但质量失败", status="DRAFT", active=True))
        db.commit(); volume_id = volume.id
    response = client.post(f"/projects/{project_id}/volumes/{volume_id}/seal", json={"author_confirmed": True})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "VOLUME_COMPLETION_CONDITIONS_UNMET"


def test_completion_proposal_ignores_unverified_chapter_body(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"length_policy": {"allow_completion_proposal": True}, "idempotency_key": "completion-evidence"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1; volume.target_closing_state = {"done": True}
        chapter = Chapter(project_id=project_id, number=1, content="已采用正文", status="QUALITY_APPROVED", active=True)
        db.add(chapter)
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"done": True}
        db.commit(); volume_id = volume.id
    proposal = client.get(f"/projects/{project_id}/volumes/{volume_id}/completion-proposal")
    assert proposal.status_code == 200
    assert proposal.json()["status"] == "NOT_READY"
    assert proposal.json()["evidence_chapter_ids"] == []


def test_volume_progress_uses_formal_world_and_ignores_candidate_branch(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "branch-cannot-seal"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        run = db.get(AutoDirectorRun, created["id"])
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1
        volume.actual_chapter_end = 1
        volume.target_closing_state = {"case": "closed"}
        entity = WorldEntity(project_id=project_id, entity_type=EntityType.ITEM, name="卷宗", profile={"case": "open"})
        db.add(entity)
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"case": "closed"}
        branch = ChapterWorldBranch(
            project_id=project_id, run_id=run.id, chapter_number=1,
            base_world_fingerprint="formal-before", base_history_fingerprint="history-before",
            current_fingerprint="candidate-after",
        )
        db.add(branch); db.flush()
        candidate = Chapter(
            project_id=project_id, number=1, content="终局证据已经找到",
            status="QUALITY_APPROVED", active=True,
            world_branch_id=branch.id, pending_world_branch_id=branch.id,
        )
        db.add(candidate); db.flush()
        branch.chapter_id = candidate.id

        service = __import__("app.author_guided_volume", fromlist=["AuthorGuidedVolumeService"]).AuthorGuidedVolumeService()
        report = service.progress(db, volume)
        assert report["target_closing_state_reached"] is False
        assert report["adopted_chapter_ids"] == []
        assert report["incomplete_chapters"] == [1]
        assert report["should_prepare_seal"] is False

        entity.profile = {"case": "closed"}
        assert service._formal_world_matches_target(db, volume) is True
        report = service.progress(db, volume)
        assert report["target_closing_state_reached"] is False
        assert report["adopted_chapter_ids"] == []
        assert report["should_prepare_seal"] is False


def test_due_foreshadowing_blocks_seal_until_adopted_review_evidence(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "foreshadow-evidence-seal"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    from app.author_guided_volume import AuthorGuidedVolumeService

    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1
        volume.actual_chapter_end = 1
        volume.target_closing_state = {"case": "closed"}
        chapter = Chapter(project_id=project_id, number=1, content="她交出信件", status="QUALITY_APPROVED", active=True)
        db.add(chapter); db.flush()
        ledger = ForeshadowingLedger(
            project_id=project_id,
            foreshadow_ref="letter-mark",
            title="回收信件缺口",
            status=ForeshadowingStatus.PAID_OFF,
            source_chapter_id=chapter.id,
            target_payoff_volume=1,
        )
        forbidden = ForeshadowingLedger(
            project_id=project_id,
            foreshadow_ref="hidden-name",
            title="尚未允许揭示的姓名",
            status=ForeshadowingStatus.FORBIDDEN_TO_REVEAL,
        )
        db.add_all([ledger, forbidden])
        volume.foreshadowing_payoff_refs = [{"foreshadow_ref": ledger.foreshadow_ref, "label": "回收信件缺口"}]
        evidence = {"assessment_id": "assessment", "draft_id": "draft", "content_fingerprint": "prose-fp", "planning_task": {"foreshadow_payoff": [{"foreshadow_ref": ledger.foreshadow_ref, "label": "回收信件缺口"}]}, "evidence": []}
        service = AuthorGuidedVolumeService()
        monkeypatch.setattr(service, "_chapter_evidence", lambda _db, _chapter: evidence)

        report = service.progress(db, volume)
        assert report["should_prepare_seal"] is False
        assert report["pending_foreshadowing_payoffs"][0]["evidence_status"] == "MISSING_OR_UNVERIFIED"
        assert ledger.foreshadow_ref in {item["foreshadow_ref"] for item in report["pending_foreshadowings"]}

        evidence["evidence"].append({
            "requirement_ref": "foreshadow_payoff:letter-mark",
            "requirement_type": "foreshadow_payoff",
            "event_ref": "letter-mark",
            "label": "回收信件缺口",
            "start_offset": 2,
            "end_offset": 6,
            "excerpt": "交出信件",
            "content_fingerprint": "prose-fp",
            "verified": True,
        })
        report = service.progress(db, volume)
        assert report["should_prepare_seal"] is True
        assert report["paid_off_foreshadowings"][0]["evidence"]["excerpt"] == "交出信件"
        assert forbidden.foreshadow_ref in {item["foreshadow_ref"] for item in report["pending_foreshadowings"]}


def test_completion_proposal_waits_for_global_contract_events(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"global_required_events": ["终局证据"], "idempotency_key": "global-ending"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1; volume.target_closing_state = {"done": True}
        db.add(Chapter(project_id=project_id, number=1, content="终局证据", status="QUALITY_APPROVED", active=True))
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"done": True}
        db.commit(); volume_id = volume.id
    proposal = client.get(f"/projects/{project_id}/volumes/{volume_id}/completion-proposal")
    assert proposal.status_code == 200
    assert proposal.json()["status"] == "NOT_READY"


def _completion_proposal_fixture(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    _trust_seeded_chapters_for_volume_lifecycle(monkeypatch)
    created = client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"length_policy": {"allow_completion_proposal": True, "allow_auto_complete": True}, "idempotency_key": "completion-freshness"}).json()
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1; volume.target_closing_state = {"done": True}
        chapter = Chapter(project_id=project_id, number=1, content="终局证据", status="QUALITY_APPROVED", active=True)
        db.add(chapter)
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"done": True}
        db.commit(); volume_id = volume.id; chapter_id = chapter.id

    def current_approved_evidence(self, db, chapter):
        if chapter.status != "QUALITY_APPROVED" or not chapter.active or chapter.content != "终局证据":
            return None
        return {"assessment_id": "fixture-assessment", "draft_id": "fixture-draft", "content_fingerprint": "fixture-content", "planning_task": {}, "evidence": []}

    from app.author_guided_volume import AuthorGuidedVolumeService
    monkeypatch.setattr(AuthorGuidedVolumeService, "_chapter_evidence", current_approved_evidence)
    proposal_response = client.get(f"/projects/{project_id}/volumes/{volume_id}/completion-proposal")
    assert proposal_response.status_code == 200, proposal_response.text
    assert proposal_response.json()["status"] == "PROPOSED"
    assert proposal_response.json()["evidence_chapter_ids"] == [chapter_id]
    assert "_validation" not in proposal_response.json()["main_conflict_status"]
    return client, Session, project_id, created["id"], volume_id, chapter_id, proposal_response.json()["id"]


def test_completion_confirmation_only_auto_completes_when_enabled(monkeypatch):
    client, Session, project_id, run_id, volume_id, _chapter_id, proposal_id = _completion_proposal_fixture(monkeypatch)
    confirmed = client.post(f"/projects/{project_id}/completion-proposals/{proposal_id}/confirm", json={"author_confirmed": True})
    assert confirmed.status_code == 200 and confirmed.json()["book_completed"] is True
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        assert db.get(BookContract, run.context["book_contract_id"]).status == "COMPLETED"
        assert run.current_stage.value == "BOOK_COMPLETED"


def test_intermediate_volume_cannot_propose_or_confirm_book_completion(monkeypatch):
    client, Session, project_id, run_id, first_volume_id, _chapter_id, _proposal_id = _completion_proposal_fixture(monkeypatch)
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        contract = db.get(BookContract, run.context["book_contract_id"])
        db.add(VolumeContract(
            project_id=project_id, book_contract_id=contract.id, volume_number=2,
            status=VolumeContractStatus.ACTIVE, actual_chapter_start=2,
            actual_chapter_end=2,
        ))
        db.commit()

    stale_confirmation = client.post(
        f"/projects/{project_id}/completion-proposals/{_proposal_id}/confirm",
        json={"author_confirmed": True},
    )
    assert stale_confirmation.status_code == 409
    assert stale_confirmation.json()["detail"]["code"] == "COMPLETION_PROPOSAL_STALE"
    with Session() as db:
        from app.models import BookCompletionProposal
        run = db.get(AutoDirectorRun, run_id)
        contract = db.get(BookContract, run.context["book_contract_id"])
        old_proposal = db.get(BookCompletionProposal, _proposal_id)
        assert contract.status != "COMPLETED"
        assert run.current_stage.value != "BOOK_COMPLETED"
        assert old_proposal.status.value == "PROPOSED"

    proposal = client.get(f"/projects/{project_id}/volumes/{first_volume_id}/completion-proposal")
    assert proposal.status_code == 200
    assert proposal.json()["status"] == "NOT_READY"

    confirmation = client.post(
        f"/projects/{project_id}/completion-proposals/{proposal.json()['id']}/confirm",
        json={"author_confirmed": True},
    )
    assert confirmation.status_code == 409
    assert confirmation.json()["detail"]["code"] == "AUTHOR_CONFIRMATION_REQUIRED"
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        contract = db.get(BookContract, run.context["book_contract_id"])
        assert contract.status != "COMPLETED"
        assert run.current_stage.value != "BOOK_COMPLETED"


@pytest.mark.parametrize("stale_change", ["chapter_edit", "approval_revoked", "evidence_chapter_changed"])
def test_completion_confirmation_rejects_stale_evidence(monkeypatch, stale_change):
    client, Session, project_id, run_id, volume_id, chapter_id, proposal_id = _completion_proposal_fixture(monkeypatch)
    with Session() as db:
        chapter = db.get(Chapter, chapter_id)
        if stale_change == "chapter_edit":
            chapter.content = "修订后改写了终局证据"
        elif stale_change == "approval_revoked":
            chapter.status = "DRAFT"
        else:
            chapter.active = False
            db.add(Chapter(project_id=project_id, number=chapter.number, content="终局证据", status="QUALITY_APPROVED", active=True))
        db.commit()

    confirmed = client.post(f"/projects/{project_id}/completion-proposals/{proposal_id}/confirm", json={"author_confirmed": True})
    assert confirmed.status_code == 409, confirmed.text
    assert confirmed.json()["detail"]["code"] == "COMPLETION_PROPOSAL_STALE"
    with Session() as db:
        run = db.get(AutoDirectorRun, run_id)
        contract = db.get(BookContract, run.context["book_contract_id"])
        from app.models import BookCompletionProposal
        proposal = db.get(BookCompletionProposal, proposal_id)
        assert contract.status != "COMPLETED"
        assert run.current_stage.value != "BOOK_COMPLETED"
        assert proposal.status.value == "PROPOSED"


def test_volume_progress_requires_structured_closing_state(monkeypatch):
    client, Session, project_id = _setup(monkeypatch)
    client.post(f"/projects/{project_id}/author-guided-volume/runs", json={"idempotency_key": "closing-state"})
    AutoDirectorWorker(Session, poll_seconds=0).run_once()
    with Session() as db:
        volume = db.scalar(select(VolumeContract).where(VolumeContract.project_id == project_id))
        volume.actual_chapter_start = 1; volume.actual_chapter_end = 1; volume.target_closing_state = {"case": "closed"}
        db.add(Chapter(project_id=project_id, number=1, content="质量通过但未收束", status="QUALITY_APPROVED", active=True))
        task = db.scalar(select(StoryPlanChapter).where(StoryPlanChapter.project_id == project_id, StoryPlanChapter.number == 1))
        task.end_state = {"case": "open"}
        db.commit(); volume_id = volume.id
    blocked = client.post(f"/projects/{project_id}/volumes/{volume_id}/seal", json={"author_confirmed": True})
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "VOLUME_COMPLETION_CONDITIONS_UNMET"


@pytest.mark.parametrize("critic_mode", ["disabled", "invalid_then_valid"])
def test_author_guided_fake_provider_executes_writer_quality_and_adoption(monkeypatch, critic_mode):
    client, Session, project_id = _setup(monkeypatch)
    with Session() as db:
        project = db.get(Project, project_id)
        project.autonomy_settings = {"quality_gate": {"require_critic": critic_mode != "disabled"}}
        db.commit()

    plan_payload = {
        "premise": "修复师追查会回应的档案",
        "macro_plan": {"promise": "找到档案来源"},
        "volumes": [], "arcs": [],
        "chapters": [{
            "number": 1, "volume_number": 1, "arc_number": 1,
            "title": "回声", "summary": "档案首次回应",
            "objective": "接受调查", "conflict": "回应带来代价",
            "scene_beats": ["检查档案"], "must_events": [], "forbidden_events": [],
            "end_state": {"case": "open"},
        }],
    }
    monkeypatch.setattr(
        auto_module, "generate_plan",
        lambda *args, **kwargs: (
            plan_payload,
            SimpleNamespace(provider="fake", model="fake", request_id="plan", latency_ms=0, usage={"total_tokens": 4}),
        ),
    )

    class AuthorChainProvider:
        name = "fake"

        def __init__(self):
            self.calls = 0
            self.invalid_critic_responses = 3 if critic_mode == "invalid_then_valid" else 0

        def generate(self, messages, model):
            from app.ai.provider import ModelResult
            self.calls += 1
            prompt = "\n".join(item.get("content", "") for item in messages)
            if "actor_view" in prompt:
                payload = {
                    "decision_type": "OBSERVE", "intent": "推进调查", "chosen_action": "检查档案",
                    "motivation": "确认线索", "target_character_id": None, "target_entity_id": None,
                    "goal_refs": [], "knowledge_used": [], "memory_refs": [], "ability_refs": [],
                    "inventory_refs": [], "relationship_factors": {}, "perceived_risk": None,
                    "accepted_cost": None, "expected_personal_result": "获得线索", "uncertainties": [],
                    "refused_options": [], "boundary_override_reason": None, "decision_summary": "检查档案。",
                }
                action = {"visibility": "PUBLIC", "observable_action": "检查档案", "spoken_content": None,
                          "requires_world_resolution": False, "world_resolution_request": None,
                          "disclosure_knowledge_ids": [], "scene_beat_refs": [], "target_character_id": None}
                actor_view = json.loads(messages[1]["content"])["actor_view"]
                action["scene_beat_refs"] = (actor_view.get("planning_task") or {}).get("scene_beats", [])
                payload = {"decision": payload, "action": action}
            elif "quality_context" in prompt:
                if self.invalid_critic_responses:
                    self.invalid_critic_responses -= 1
                    return ModelResult(content="not-json", latency_ms=0, request_id=f"author-fake-{self.calls}", provider="fake", model=model, usage={"total_tokens": 3})
                payload = {"decision": "PASS", "scores": {key: 95 for key in [
                    "factual_grounding", "pov_compliance", "reveal_safety", "style_naturalness",
                    "repetition", "pacing", "voice_consistency", "overall",
                ]}, "findings": []}
            elif "chapter_title" in prompt and "source_manifest" in prompt:
                context = json.loads(messages[-1]["content"])["context"]
                payload = {"chapter_title": "回声", "prose": "修复师检查档案，纸页深处传来微弱回声。",
                           "scene_coverage": [item["scene_id"] for item in context["source_manifest"]["scenes"]],
                           "source_refs": [], "pov_character_id": context["rendering_contract"]["pov_character_id"],
                           "task_coverage": []}
            else:
                payload = {"decision": "PASS", "scores": {"overall": 95}, "findings": []}
            return ModelResult(content=json.dumps(payload, ensure_ascii=False), latency_ms=0,
                               request_id=f"author-fake-{self.calls}", provider="fake", model=model,
                               usage={"total_tokens": 3})

    provider = AuthorChainProvider()
    monkeypatch.setattr(auto_module, "get_model_provider", lambda *args, **kwargs: provider)
    monkeypatch.setattr(runtime_module, "get_model_provider", lambda *args, **kwargs: provider)
    created = client.post(
        f"/projects/{project_id}/author-guided-volume/runs",
        json={"window_size": 1, "idempotency_key": "author-e2e"},
    )
    assert created.status_code == 201, created.text
    run_id = created.json()["id"]
    worker = AutoDirectorWorker(Session, poll_seconds=0)
    assert worker.run_once() is True
    assert client.get(f"/projects/{project_id}/author-guided-volume/runs/{run_id}").json()["status"] == "PAUSED"
    assert client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/continue").status_code == 200
    if critic_mode == "invalid_then_valid":
        _advance_until_paused(worker, Session, run_id, expected_status="FAILED")
        with Session() as db:
            failed_run = db.get(AutoDirectorRun, run_id)
            checkpoint = db.get(AutoDirectorStep, failed_run.context["failed_step_id"])
            assert failed_run.pause_reason == "CRITIC_OUTPUT_INVALID"
            assert checkpoint.stage == AutoDirectorStage.QUALITY_REVIEW and checkpoint.attempt == 1
            pending_draft = db.scalar(select(ChapterWriterDraft).where(ChapterWriterDraft.project_id == project_id))
            assert pending_draft.status.value == "VALIDATED"
            pending_draft_id = pending_draft.id
            assert not db.scalar(select(Chapter.id).where(Chapter.project_id == project_id, Chapter.status == "QUALITY_APPROVED"))
            from app.models import ChapterWorldBranch, Scene, SceneCommit, SceneStateCheckpoint, TimelineEvent
            branch = db.get(ChapterWorldBranch, failed_run.context["chapter_world_branch_id"])
            assert branch and branch.status.value == "READY"
            assert branch.scene_ids and all(db.get(Scene, scene_id).history_status == "STAGED" for scene_id in branch.scene_ids)
            assert db.scalar(select(SceneCommit.id).where(SceneCommit.project_id == project_id)) is None
            assert db.scalar(select(SceneStateCheckpoint.id).where(SceneStateCheckpoint.project_id == project_id)) is None
            assert db.scalar(select(TimelineEvent.id).where(TimelineEvent.project_id == project_id)) is None
        retried = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/retry")
        assert retried.json()["status"] == "RUNNING"
    _advance_until_paused(worker, Session, run_id)

    with Session() as db:
        chapter = db.scalar(select(Chapter).where(Chapter.project_id == project_id, Chapter.number == 1, Chapter.active.is_(True)))
        assert chapter and chapter.content
        original_content = chapter.content
        assert chapter.current_writer_draft_id
        draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id)
        assessment = db.scalar(select(ChapterQualityAssessment).where(ChapterQualityAssessment.chapter_id == chapter.id, ChapterQualityAssessment.active.is_(True)))
        run = db.get(AutoDirectorRun, run_id)
        assert draft and draft.status.value == "ADOPTED"
        if critic_mode == "invalid_then_valid":
            assert draft.id == pending_draft_id
            checkpoint = db.get(AutoDirectorStep, run.context["failed_step_id"])
            assert checkpoint.status == AutoDirectorStepStatus.COMMITTED and checkpoint.attempt == 2
        assert assessment and assessment.status.value == "PASS"
        assert run.status.value == "PAUSED"
        assert run.current_stage.value == "VOLUME_PROGRESS_ASSESSMENT"
        assert run.token_usage["total_tokens"] > 0
        from app.models import ChapterWorldBranch, Scene, SceneCommit, TimelineEvent
        from sqlalchemy import func
        branch = db.get(ChapterWorldBranch, run.context["chapter_world_branch_id"])
        assert branch and branch.status.value == "ADOPTED"
        assert chapter.source_world_branch_id == branch.id and chapter.pending_world_branch_id is None
        assert chapter.source_scene_ids == branch.scene_ids
        assert all(db.get(Scene, scene_id).history_status == "ACTIVE" for scene_id in branch.scene_ids)
        assert db.scalar(select(func.count(SceneCommit.id)).where(SceneCommit.project_id == project_id)) == len(branch.scene_ids)
        assert db.scalar(select(func.count(TimelineEvent.id)).where(TimelineEvent.project_id == project_id)) > 0
        from app.author_guided_volume import AuthorGuidedVolumeService
        progress = AuthorGuidedVolumeService().progress(db, db.get(VolumeContract, run.context["volume_id"]))
        assert progress["adopted_chapter_ids"] == [chapter.id]
        assert progress["incomplete_chapters"] == []

    retry = client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/retry")
    assert retry.status_code == 200 and retry.json()["status"] == "PAUSED"
    assert client.post(f"/projects/{project_id}/author-guided-volume/runs/{run_id}/continue").status_code == 200
    assert worker.run_once() is True
    with Session() as db:
        chapter = db.scalar(select(Chapter).where(Chapter.project_id == project_id, Chapter.number == 1, Chapter.active.is_(True)))
        windows = db.scalars(select(ChapterPlanningWindow).where(ChapterPlanningWindow.project_id == project_id).order_by(ChapterPlanningWindow.start_chapter_number)).all()
        assert chapter.content == original_content
        assert len(windows) == 2 and windows[0].status.value == "COMPLETED", [(item.start_chapter_number, item.end_chapter_number, item.status.value) for item in windows]
        assert windows[1].start_chapter_number > windows[0].end_chapter_number
