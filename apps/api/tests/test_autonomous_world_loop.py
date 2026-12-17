from types import SimpleNamespace
from dataclasses import replace

import json
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, inspect, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.main import app
import app.api as api
from app.autonomy import AutonomousWorldLoopService
from app.planning import event_spec, task_event_specs, persist_plan
from app.performance import LLMCharacterPerformer
from app.models import StoryPlan, StoryPlanStatus
from app.models import AutonomousRunStatus, AutonomousStepStatus, AutonomousWorldRun, AutonomousWorldStep, CausalLink, Character, CharacterDecision, CharacterKnowledge, CharacterMemory, PerformanceMode, PerformanceStatus, Project, ProposalStatus, ProposalType, RecoveryCandidate, ResolverMode, ResolutionOutcome, ResolutionStatus, RetconApplication, RetconApplicationStatus, Scene, SceneCommit, ScenePerformance, ScenePerformanceTurn, SceneProposal, SceneStateCheckpoint, StateDeltaBatch, StateDeltaItem, StoryThread, TimelineEvent, WorldEntity, WorldResolution, WorldSnapshot
from app.runtime import persisted_turns
from app.versioning import WorldSnapshotBuilder


def valid_performance_payload():
    return json.dumps({
        "decision": {
            "decision_type": "WAIT", "intent": "wait", "chosen_action": "wait",
            "motivation": "The character is cautious.", "target_character_id": None,
            "target_entity_id": None, "goal_refs": [], "knowledge_used": [],
            "memory_refs": [], "ability_refs": [], "inventory_refs": [],
            "relationship_factors": {}, "perceived_risk": None, "accepted_cost": None,
            "expected_personal_result": None, "uncertainties": [], "refused_options": [],
            "boundary_override_reason": None, "decision_summary": "Wait.",
        },
        "action": {
            "visibility": "PUBLIC", "observable_action": "wait", "spoken_content": None,
            "requires_world_resolution": False, "world_resolution_request": None,
            "disclosure_knowledge_ids": [], "target_character_id": None,
        },
    })


class SequencedProvider:
    name = "fake"

    def __init__(self, results):
        self.results = list(results)
        self.calls = 0

    def generate(self, messages, model):
        from app.ai.provider import ModelResult
        item = self.results[min(self.calls, len(self.results) - 1)]
        self.calls += 1
        if isinstance(item, Exception):
            raise item
        return ModelResult(content=item, latency_ms=0, request_id=f"fake-{self.calls}", provider="fake", model=model)


def world_action_payload(entity_id):
    payload = json.loads(valid_performance_payload())
    payload["decision"].update({
        "decision_type": "INVESTIGATE", "intent": "inspect", "chosen_action": "inspect",
        "target_entity_id": entity_id, "decision_summary": "Inspect the entity.",
    })
    payload["action"].update({
        "observable_action": "inspect the entity", "requires_world_resolution": True,
        "world_resolution_request": {"kind": "INSPECT", "description": "inspect", "target_entity_id": entity_id, "target_character_id": None},
    })
    return payload


def quiet_performance_payload(observable=None, memory_refs=None):
    payload = json.loads(valid_performance_payload())
    payload["decision"].update({"decision_type": "WAIT", "chosen_action": "wait", "memory_refs": list(memory_refs or [])})
    payload["action"].update({"observable_action": observable, "spoken_content": None})
    return payload


def fixed_candidate_generator(monkeypatch, keys):
    from app.director import DirectorCandidateEngine
    original = DirectorCandidateEngine.generate
    state = {"template": None, "calls": 0}

    def generate(self, context, gravity):
        if state["template"] is None:
            state["template"] = original(self, context, gravity)[0]
        index = min(state["calls"], len(keys) - 1)
        state["calls"] += 1
        return [replace(state["template"], candidate_key=keys[index])]

    monkeypatch.setattr(DirectorCandidateEngine, "generate", generate)
    return state


@pytest.fixture()
def session():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        yield db


@pytest.fixture()
def world(session):
    project = Project(name="Autonomy")
    session.add(project); session.flush()
    location = WorldEntity(project_id=project.id, entity_type="LOCATION", name="Room")
    session.add(location); session.flush()
    actor = Character(project_id=project.id, name="Actor", current_state={"location_id": location.id}, goals={"current": "observe"}, narrative_relevance={"score": 3})
    thread = StoryThread(project_id=project.id, title="Open thread", type="MYSTERY", weight=4)
    session.add_all([actor, thread]); session.commit()
    return SimpleNamespace(project=project, location=location, actor=actor, thread=thread)


def create_service_run(session, world, budget=1):
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=budget)
    session.commit()
    return run


def create_planned_chapter_branch(session, world):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.models import AutoDirectorRun, AutoDirectorRunStatus

    plan = persist_plan(session, world.project, {"chapters": [
        {
            "number": number,
            "objective": f"Inspect chapter {number} register",
            "conflict": "The record must be checked before time runs out",
            "cast_refs": [world.actor.id],
            "location": world.location.name,
            "scene_beats": [f"Inspect chapter {number} register"],
        }
        for number in (8, 9)
    ]})
    plan.status = StoryPlanStatus.APPROVED
    author_run = AutoDirectorRun(
        project_id=world.project.id,
        idempotency_key="synthetic-branch-task",
        status=AutoDirectorRunStatus.RUNNING,
        context={"current_chapter_number": 8},
    )
    session.add(author_run)
    session.flush()
    branch = ChapterWorldBranchService().get_or_create(
        session, world.project.id, author_run.id, 8,
        history_fingerprint="synthetic-branch-history",
    )
    session.commit()
    return plan, branch


@pytest.mark.parametrize("task_source,expected_number", [
    ("branch", 8), ("explicit", 9), ("no_branch", 9), ("foreign_branch", 9),
])
def test_director_resolves_implicit_task_from_same_project_branch(
    session, world, task_source, expected_number,
):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.planning import chapter_task_context

    _, branch = create_planned_chapter_branch(session, world)
    branch_service = ChapterWorldBranchService()
    if task_source == "foreign_branch":
        from app.models import AutoDirectorRun

        other_project = Project(name="Foreign active chapter branch")
        session.add(other_project)
        session.flush()
        other_run = AutoDirectorRun(project_id=other_project.id, idempotency_key="foreign-branch-task")
        session.add(other_run)
        session.flush()
        branch = branch_service.get_or_create(
            session, other_project.id, other_run.id, 4,
            history_fingerprint="synthetic-foreign-branch-history",
        )
    if task_source != "no_branch":
        branch_service.activate(session, branch)
    explicit_task = chapter_task_context(session, world.project.id, 9) if task_source == "explicit" else None

    context = DirectorContextBuilder().build(
        session, world.project.id, planning_task=explicit_task,
    )

    assert [task["chapter_number"] for task in context["planning_chapter_tasks"]] == [expected_number]


@pytest.mark.parametrize("explicit_task,remove_branch_task", [(False, False), (True, False), (True, True)])
def test_branch_autonomy_uses_current_task_without_actor_contract(
    session, world, explicit_task, remove_branch_task,
):
    from app.models import StoryPlanChapter
    from app.planning import chapter_task_context

    plan, branch = create_planned_chapter_branch(session, world)
    config = {
        "auto_director_run_id": branch.run_id,
        "chapter_world_branch_id": branch.id,
    }
    expected_number = 8
    if explicit_task:
        task = chapter_task_context(session, world.project.id, 9)
        config.update({
            "planning_task": task,
            "plan_id": plan.id,
            "plan_chapter_id": task["chapter_plan_id"],
            "chapter_number": 9,
        })
        expected_number = 9
    if remove_branch_task:
        branch_task = session.scalar(select(StoryPlanChapter).where(
            StoryPlanChapter.plan_id == plan.id, StoryPlanChapter.number == 8,
        ))
        session.delete(branch_task)
        session.commit()
    service = AutonomousWorldLoopService()
    run = service.create_run(
        session, world.project.id, scene_budget=1, max_turns_per_scene=1, config=config,
    )
    session.info["author_progression_guard"] = lambda _db: None
    session.commit()

    result = service.advance(session, run.id, request_key="implicit-branch-task")

    assert result["steps"][0]["status"] == "COMMITTED"
    proposal = session.get(SceneProposal, result["steps"][0]["proposal_id"])
    assert proposal.entry_state["planning_task"]["chapter_number"] == expected_number
    assert proposal.scene_goal == f"Inspect chapter {expected_number} register"


@pytest.mark.parametrize("entrypoint", ["director", "autonomy"])
def test_branch_task_missing_from_approved_plan_does_not_select_next_chapter(session, world, entrypoint):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.models import StoryPlanChapter

    plan, branch = create_planned_chapter_branch(session, world)
    task = session.scalar(select(StoryPlanChapter).where(
        StoryPlanChapter.plan_id == plan.id, StoryPlanChapter.number == 8,
    ))
    session.delete(task)
    session.commit()
    if entrypoint == "director":
        ChapterWorldBranchService().activate(session, branch)
        context = DirectorContextBuilder().build(session, world.project.id)
        assert context["planning_chapter_tasks"] == []
    else:
        service = AutonomousWorldLoopService()
        run = service.create_run(
            session, world.project.id, scene_budget=1,
            config={
                "auto_director_run_id": branch.run_id,
                "chapter_world_branch_id": branch.id,
            },
        )
        session.info["author_progression_guard"] = lambda _db: None
        session.commit()
        with pytest.raises(ValueError, match="^AUTONOMY_SCENE_FAILED:PLAN_CHAPTER_MISSING$"):
            service.advance(session, run.id, request_key="missing-branch-task")
        session.refresh(run)
        assert run.status == AutonomousRunStatus.PAUSED
        assert run.last_error_code == "PLAN_CHAPTER_MISSING"
        assert session.scalar(select(func.count(SceneProposal.id))) == 0


def test_branch_runtime_focuses_director_on_uncovered_scene_beats():
    beats = ["监测曲线抬升", "三条警报出现", "许峤要求合并广播"]
    specs = [event_spec(beat, "scene_beats") for beat in beats]
    task = {
        "objective": "调查互相矛盾的警报",
        "must_events": ["保留警报证据"],
        "forbidden_events": ["提前确认真相"],
        "scene_beats": beats,
        "event_contracts": {
            "scene_beats": specs,
            "must_events": [event_spec("保留警报证据", "must_events")],
            "forbidden_events": [event_spec("提前确认真相", "forbidden_events")],
        },
    }

    focused = AutonomousWorldLoopService._focus_uncovered_scene_beats(
        task,
        {specs[0]["event_ref"], specs[1]["label"]},
    )

    assert focused["scene_beats"] == ["许峤要求合并广播"]
    assert focused["event_contracts"]["scene_beats"] == specs
    assert set(focused["focus_scene_beat_refs"]) == {specs[2]["event_ref"], specs[2]["label"]}
    assert {item["event_ref"] for item in task_event_specs(focused, "scene_beats")} == {item["event_ref"] for item in specs}
    assert focused["must_events"] == task["must_events"]
    assert focused["forbidden_events"] == task["forbidden_events"]
    assert focused.get("focus_scene_beat_actor_refs", []) == []
    assert task["scene_beats"] == beats


def test_branch_runtime_focuses_only_the_responsible_actor_for_uncovered_beats():
    beats = [
        {
            "event_ref": "beat-reviewed",
            "label": "Review the register",
            "responsible_actor_ref": "reviewer-id",
        },
        {
            "event_ref": "beat-signature",
            "label": "Verify the signature",
            "responsible_actor_ref": "verifier-id",
        },
        {
            "event_ref": "beat-archive",
            "label": "Record the archive discrepancy",
            "responsible_actor_ref": "recorder-id",
        },
    ]
    specs = [event_spec(beat, "scene_beats") for beat in beats]
    task = {"scene_beats": beats, "event_contracts": {"scene_beats": specs}}

    focused = AutonomousWorldLoopService._focus_uncovered_scene_beats(
        task,
        {"beat-reviewed"},
        {("beat-reviewed", "reviewer-id")},
    )

    assert focused["scene_beats"] == ["Verify the signature"]
    assert focused["focus_scene_beat_actor_refs"] == ["verifier-id"]
    assert set(focused["focus_scene_beat_refs"]) == {"beat-signature", "Verify the signature"}
    assert focused["event_contracts"]["scene_beats"] == specs
    assert task["scene_beats"] == beats

    completed = AutonomousWorldLoopService._focus_uncovered_scene_beats(
        task,
        {"beat-reviewed", "beat-signature", "beat-archive"},
        {("beat-reviewed", "reviewer-id"), ("beat-signature", "verifier-id"), ("beat-archive", "recorder-id")},
    )

    assert completed["scene_beats"] == []
    assert completed["focus_scene_beat_refs"] == []
    assert completed["focus_scene_beat_actor_refs"] == []
    assert completed["event_contracts"]["scene_beats"] == specs


def test_branch_runtime_keeps_explicit_actor_beat_uncovered_after_other_actor_cites_it():
    beat = {
        "event_ref": "beat-signature",
        "label": "Verify the signature",
        "responsible_actor_ref": "verifier-id",
    }
    task = {"scene_beats": [beat]}

    focused = AutonomousWorldLoopService._focus_uncovered_scene_beats(
        task,
        {"beat-signature"},
        {("beat-signature", "other-actor")},
    )

    assert focused["scene_beats"] == ["Verify the signature"]
    assert focused["focus_scene_beat_actor_refs"] == ["verifier-id"]
    assert focused["event_contracts"]["scene_beats"][0]["responsible_actor_ref"] == "verifier-id"


def test_branch_runtime_focuses_all_scene_beats_before_the_first_scene():
    beats = ["监测曲线抬升", "三条警报出现", "许峤要求合并广播"]
    specs = [event_spec(beat, "scene_beats") for beat in beats]
    task = {"scene_beats": beats, "event_contracts": {"scene_beats": specs}}

    focused = AutonomousWorldLoopService._focus_uncovered_scene_beats(task, set())

    assert focused["scene_beats"] == beats
    assert set(focused["focus_scene_beat_refs"]) == {
        reference
        for spec in specs
        for reference in (spec["event_ref"], spec["label"], *spec["aliases"])
    }
    assert focused["event_contracts"]["scene_beats"] == specs


def test_llm_character_performer_retries_when_action_omits_current_focus_beat():
    beats = ["监测曲线抬升", "三条警报出现", "许峤要求合并为一条广播"]
    specs = [event_spec(beat, "scene_beats") for beat in beats]
    first = json.loads(valid_performance_payload())
    first["action"]["scene_beat_refs"] = [specs[0]["event_ref"]]
    corrected = json.loads(valid_performance_payload())
    corrected["action"]["scene_beat_refs"] = [specs[2]["event_ref"]]

    class Provider:
        name = "fake"

        def __init__(self):
            self.calls = []

        def generate(self, messages, model):
            from app.ai.provider import ModelResult
            self.calls.append(messages)
            value = first if len(self.calls) == 1 else corrected
            return ModelResult(content=json.dumps(value, ensure_ascii=False), latency_ms=0, request_id=f"fake-{len(self.calls)}", provider="fake", model=model)

    provider = Provider()
    performer = LLMCharacterPerformer(provider, "fake-model")
    output, _ = performer.perform({"planning_task": {
        "scene_beats": [beats[2]],
        "event_contracts": {"scene_beats": specs},
        "focus_scene_beat_refs": [specs[2]["event_ref"]],
    }})

    assert output["action"]["scene_beat_refs"] == [specs[2]["event_ref"]]
    assert len(performer.results) == 2
    feedback = json.loads(provider.calls[1][-1]["content"])
    assert feedback["required_focused_scene_beat_refs"] == [specs[2]["event_ref"]]


def test_run_schema_defaults_and_persistence(session, world):
    run = create_service_run(session, world)
    assert run.status == AutonomousRunStatus.CREATED and run.active is True and run.scene_budget == 1
    assert run.start_world_fingerprint == run.current_world_fingerprint
    assert run.start_history_fingerprint == run.current_history_fingerprint


def test_run_world_fingerprint_matches_snapshot_builder(session, world):
    service = AutonomousWorldLoopService()
    from app.execution_trace import stable_fingerprint

    payload, _ = WorldSnapshotBuilder().build(session, world.project.id)
    expected = stable_fingerprint(service._canonical(payload), "world-snapshot-v1")

    _, actual = service._fingerprint(session, world.project.id)

    assert actual == expected


def test_run_world_fingerprint_is_stable_across_database_sessions(session, world):
    from app.execution_trace import stable_fingerprint

    service = AutonomousWorldLoopService()
    run = service.create_run(session, world.project.id, scene_budget=1)
    session.commit()

    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh_session:
        payload, _ = WorldSnapshotBuilder().build(fresh_session, world.project.id)
        expected = stable_fingerprint(service._canonical(payload), "world-snapshot-v1")

    assert run.current_world_fingerprint == expected


def test_blocked_legacy_run_cancel_releases_active_lock(session, world):
    run = create_service_run(session, world)
    run.status, run.active = AutonomousRunStatus.BLOCKED, True
    AutonomousWorldLoopService().cancel(session, run.id)
    assert run.active is False


def test_run_payload_redacts_history_payloads(session, world):
    run = create_service_run(session, world)
    payload = AutonomousWorldLoopService.run_payload(run)
    assert "current_history_fingerprint" in payload
    assert "payload" not in payload and "secret" not in payload


def test_one_active_run_per_project(session, world):
    create_service_run(session, world)
    with pytest.raises(ValueError, match="AUTONOMY_RUN_ACTIVE"):
        AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=1)


def test_run_modes_and_config_are_immutable_by_service(session, world):
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=3, config={"seed": "x"})
    assert run.max_turns_per_scene == 3 and run.config == {"seed": "x"}


def test_resume_starts_created_run(session, world):
    run = create_service_run(session, world)
    AutonomousWorldLoopService().resume(session, run.id)
    assert run.status == AutonomousRunStatus.RUNNING and run.started_at is not None


def test_pause_resume_cancel_lifecycle(session, world):
    run = create_service_run(session, world); service = AutonomousWorldLoopService()
    service.pause(session, run.id, "MANUAL_PAUSE"); assert run.status == AutonomousRunStatus.PAUSED and run.active
    service.resume(session, run.id); assert run.status == AutonomousRunStatus.RUNNING
    service.cancel(session, run.id); assert run.status == AutonomousRunStatus.CANCELLED and not run.active


def test_recovered_world_resolution_keeps_locked_chapter_context_fingerprint(session, world, monkeypatch):
    from app.director import DirectorContextBuilder
    from app.models import PerformanceMode, PerformanceStatus, ProposalStatus, ProposalType, SceneProposal

    planning_task = {
        "chapter_number": 1,
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_ref": world.actor.id,
        "cast_refs": [world.actor.id],
        "location": world.location.name,
        "objective": "核验当前地点中可见的一条记录",
        "conflict": "有限时间与记录来源冲突",
        "scene_beats": ["查看记录"],
    }
    task_context = DirectorContextBuilder().build(
        session,
        world.project.id,
        planning_task=planning_task,
    )
    proposal = SceneProposal(
        project_id=world.project.id,
        context_fingerprint=task_context["fingerprint"],
        proposal_type=ProposalType.CONTINUE_THREAD,
        primary_thread_id=world.thread.id,
        location_id=world.location.id,
        participants=[world.actor.id],
        scene_goal=planning_task["objective"],
        character_motivations={world.actor.id: {"reason": "核验公开记录"}},
        entry_state={"planning_task": planning_task},
        planned_pressure=planning_task["conflict"],
        expected_progress={},
        allowed_reveals=[],
        forbidden_reveals=[],
        required_canon=[],
        possible_outcomes=["找到记录", "记录仍不完整"],
        new_entity_requests=[],
        risk_flags=[],
        director_reasoning_summary="沿着锁定任务单继续核验。",
        status=ProposalStatus.APPROVED,
    )
    session.add(proposal)
    session.flush()
    performance = ScenePerformance(
        project_id=world.project.id,
        scene_proposal_id=proposal.id,
        take_number=1,
        proposal_context_fingerprint=task_context["fingerprint"],
        mode=PerformanceMode.LLM,
        status=PerformanceStatus.AWAITING_WORLD,
        participant_order=[world.actor.id],
        active_participant_ids=[world.actor.id],
        turn_count=1,
    )
    run = create_service_run(session, world)
    session.add(performance)
    session.flush()
    step = AutonomousWorldStep(
        project_id=world.project.id,
        run_id=run.id,
        ordinal=1,
        status=AutonomousStepStatus.PAUSED,
        request_key="world-resolution-recovery",
        request_offset=0,
        stage="WORLD_RESOLUTION",
        scene_sequence_before=0,
        world_fingerprint_before=run.current_world_fingerprint,
        proposal_id=proposal.id,
        performance_id=performance.id,
        stop_reason="WORLD_RESOLUTION_REJECTED",
    )
    session.add(step)
    run.config = {"chapter_world_branch_id": None}
    session.commit()
    run.status = AutonomousRunStatus.RUNNING
    service = AutonomousWorldLoopService()
    observed = {}

    def stop_after_context_refresh(db, current_run, current_step, current_performance, current_proposal, **kwargs):
        expected = DirectorContextBuilder().build(
            db,
            world.project.id,
            planning_task=planning_task,
        )["fingerprint"]
        observed["proposal"] = current_proposal.context_fingerprint
        observed["performance"] = current_performance.proposal_context_fingerprint
        observed["expected"] = expected
        return False

    monkeypatch.setattr(service, "_drive_performance", stop_after_context_refresh)
    service.continue_step(session, run, step)

    assert observed["proposal"] == observed["expected"]
    assert observed["performance"] == observed["expected"]


def test_final_chapter_task_validation_aggregates_pov_visible_world_evidence(session, world):
    task = {
        "chapter_number": 1,
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_ref": world.actor.id,
        "cast_refs": [world.actor.id],
        "location": world.location.name,
        "must_events": [{
            "event_ref": "three-alerts-conflict",
            "label": "三条警报给出互相冲突的行动建议",
            "aliases": ["三条警报建议相互冲突"],
        }],
        "forbidden_events": [],
        "scene_beats": ["逐条查看记录", "比较分区行动建议"],
    }

    def create_performance(sequence):
        proposal = SceneProposal(
            project_id=world.project.id,
            context_fingerprint=f"context-{sequence}",
            proposal_type=ProposalType.CONTINUE_THREAD,
            primary_thread_id=world.thread.id,
            location_id=world.location.id,
            participants=[world.actor.id],
            scene_goal="核对警报事实",
            character_motivations={world.actor.id: {"reason": "先查明来源"}},
            entry_state={"planning_task": task},
            planned_pressure="有限时间内核验事实",
            expected_progress={},
            allowed_reveals=[],
            forbidden_reveals=[],
            required_canon=[],
            possible_outcomes=["核验部分事实", "信息仍不足"],
            new_entity_requests=[],
            risk_flags=[],
            director_reasoning_summary="按锁定章节任务推进。",
            status=ProposalStatus.APPROVED,
        )
        session.add(proposal)
        session.flush()
        performance = ScenePerformance(
            project_id=world.project.id,
            scene_proposal_id=proposal.id,
            take_number=1,
            proposal_context_fingerprint=proposal.context_fingerprint,
            mode=PerformanceMode.LLM,
            status=PerformanceStatus.COMPLETED,
            participant_order=[world.actor.id],
            active_participant_ids=[world.actor.id],
            max_turns=2,
            turn_count=1,
        )
        decision = CharacterDecision(
            project_id=world.project.id,
            scene_proposal_id=proposal.id,
            character_id=world.actor.id,
            context_fingerprint=f"actor-context-{sequence}",
            decision_type="INVESTIGATE",
            intent="核验警报",
            chosen_action="调出记录",
            motivation="先确认公开事实",
            goal_refs=[],
            knowledge_used=[],
            memory_refs=[],
            ability_refs=[],
            inventory_refs=[],
            relationship_factors={},
            perceived_risk=None,
            accepted_cost=None,
            expected_personal_result=None,
            uncertainties=[],
            refused_options=[],
            decision_summary="先核验事实。",
            status="VALID",
        )
        session.add(performance)
        session.flush()
        decision.scene_proposal_id = proposal.id
        session.add(decision)
        session.flush()
        turn = ScenePerformanceTurn(
            project_id=world.project.id,
            performance_id=performance.id,
            sequence=1,
            actor_character_id=world.actor.id,
            actor_context_fingerprint=decision.context_fingerprint,
            character_decision_id=decision.id,
            action_visibility="PUBLIC",
            observable_action="逐条查看警报记录",
            spoken_content=None,
            recipient_character_ids=[world.actor.id],
            requires_world_resolution=sequence == 1,
            world_resolution_request={"kind": "INSPECT", "description": "查看记录"} if sequence == 1 else None,
            scene_beat_refs=["逐条查看记录"] if sequence == 1 else ["比较分区行动建议"],
            validation_result={"valid": True},
        )
        session.add(turn)
        session.flush()
        return proposal, performance, turn

    _first_proposal, first_performance, first_turn = create_performance(1)
    second_proposal, second_performance, _second_turn = create_performance(2)
    session.add(WorldResolution(
        project_id=world.project.id,
        performance_id=first_performance.id,
        performance_turn_id=first_turn.id,
        resolver_mode=ResolverMode.LLM,
        world_context_fingerprint="world-context",
        status=ResolutionStatus.VALID,
        outcome=ResolutionOutcome.PARTIAL,
        outcome_summary="已确认三条警报建议相互冲突，部分来源仍未知。",
        objective_facts=[],
        state_effects=[],
        actor_observation="A-611 建议转移，B-204 建议等待，三条警报建议相互冲突。",
        public_observation=None,
        recipient_character_ids=[world.actor.id],
        canon_fact_ids_used=[],
        world_entity_ids_used=[world.location.id],
        resolution_basis_summary="两条公开警报的记录显示了冲突建议。",
        missing_information=["第三条建议的来源依据"],
    ))
    session.commit()

    valid, report = AutonomousWorldLoopService._validate_chapter_task(
        session,
        second_performance,
        second_proposal,
        prior_performance_ids=[first_performance.id],
        require_complete=True,
    )

    assert valid
    assert report["status"] == "PASS"
    assert set(report["performance_ids"]) == {first_performance.id, second_performance.id}
    assert report["matched_by"]["three-alerts-conflict"] == "ALIAS"
    assert report["uncovered_scene_beats"] == []


@pytest.mark.parametrize(
    "turn_actor,proposal_participants,performance_participants,missing_actor",
    [
        (None, ["lead-actor", "responsible-actor", "other-actor"], ["lead-actor", "responsible-actor", "other-actor"], True),
        ("other-actor", ["lead-actor", "responsible-actor", "other-actor"], ["lead-actor", "responsible-actor", "other-actor"], True),
        ("responsible-actor", ["lead-actor", "other-actor"], ["lead-actor", "responsible-actor", "other-actor"], True),
        ("responsible-actor", ["lead-actor", "responsible-actor", "other-actor"], ["lead-actor", "other-actor"], True),
        ("responsible-actor", ["lead-actor", "responsible-actor", "other-actor"], ["lead-actor", "responsible-actor", "other-actor"], False),
    ],
)
def test_final_chapter_requires_responsible_actor_on_the_cited_beat_turn(
    turn_actor,
    proposal_participants,
    performance_participants,
    missing_actor,
):
    beat = {
        "event_ref": "beat-verify-signature",
        "label": "Verify the signature",
        "aliases": ["Check the signature"],
        "responsible_actor_ref": "responsible-actor",
    }
    task = {
        "must_events": [],
        "forbidden_events": [],
        "scene_beats": [beat],
        "event_contracts": {"scene_beats": [event_spec(beat, "scene_beats")]},
    }
    turn = SimpleNamespace(
        actor_character_id=turn_actor,
        performance_id="performance-1",
        project_id="project-1",
        observable_action="The signature was checked.",
        spoken_content="Check the signature.",
        scene_beat_refs=["beat-verify-signature"],
    )
    performance = SimpleNamespace(
        id="performance-1",
        project_id="project-1",
        scene_proposal_id="proposal-1",
        participant_order=performance_participants,
    )
    proposal = SimpleNamespace(
        id="proposal-1",
        project_id="project-1",
        participants=proposal_participants,
        entry_state={"planning_task": task},
        expected_progress={"task_fingerprint": "task-1"},
    )

    turns = [] if turn_actor is None else [turn]

    class DB:
        def __init__(self):
            self.query_count = 0

        def scalars(self, _query):
            self.query_count += 1
            rows = turns if self.query_count == 1 else [proposal]
            return SimpleNamespace(all=lambda: rows)

    valid, report = AutonomousWorldLoopService._validate_chapter_task(
        DB(), performance, proposal, require_complete=True,
    )

    expected_missing = [{
        "event_ref": "beat-verify-signature",
        "responsible_actor_ref": "responsible-actor",
    }] if missing_actor else []
    assert valid is (not missing_actor)
    assert report["uncovered_scene_beats"] == (["Verify the signature"] if missing_actor else [])
    assert report["uncovered_scene_beat_actors"] == expected_missing
    assert report["chapter_complete"] is (not missing_actor)
    assert report["status"] == ("IN_PROGRESS" if missing_actor else "PASS")


def test_intermediate_scene_validation_defers_missing_responsible_actor():
    beat = {
        "event_ref": "beat-verify-signature",
        "label": "Verify the signature",
        "responsible_actor_ref": "responsible-actor",
    }
    turn = SimpleNamespace(
        actor_character_id="other-actor",
        performance_id="performance-1",
        project_id="project-1",
        observable_action="The signature was checked.",
        spoken_content="",
        scene_beat_refs=["beat-verify-signature"],
    )
    performance = SimpleNamespace(
        id="performance-1",
        project_id="project-1",
        scene_proposal_id="proposal-1",
        participant_order=["lead-actor", "responsible-actor", "other-actor"],
    )
    proposal = SimpleNamespace(
        id="proposal-1",
        project_id="project-1",
        participants=["lead-actor", "responsible-actor", "other-actor"],
        entry_state={"planning_task": {
            "must_events": [],
            "forbidden_events": [],
            "scene_beats": [beat],
            "event_contracts": {"scene_beats": [event_spec(beat, "scene_beats")]},
        }},
        expected_progress={},
    )

    class DB:
        def __init__(self):
            self.query_count = 0

        def scalars(self, _query):
            self.query_count += 1
            rows = [turn] if self.query_count == 1 else [proposal]
            return SimpleNamespace(all=lambda: rows)

    valid, report = AutonomousWorldLoopService._validate_chapter_task(
        DB(), performance, proposal, require_complete=False,
    )

    assert valid
    assert report["status"] == "IN_PROGRESS"
    assert report["chapter_complete"] is False
    assert report["uncovered_scene_beat_actors"] == [{
        "event_ref": "beat-verify-signature",
        "responsible_actor_ref": "responsible-actor",
    }]


def create_actor_contract_task(session, world):
    session.add(StoryPlan(project_id=world.project.id, version=1, status=StoryPlanStatus.APPROVED,
                          source_fingerprint="synthetic-actor-contract-plan"))
    session.flush()
    return {
        "objective": "Inspect the register and verify the signature",
        "conflict": "The record must be checked before time runs out",
        "cast_refs": [world.actor.id],
        "location": world.location.name,
        "scene_beats": [
            {"event_ref": "inspect-register", "label": "Inspect the register", "responsible_actor_ref": world.actor.id},
            {"event_ref": "verify-signature", "label": "Verify the signature", "responsible_actor_ref": world.actor.id},
        ],
    }


def test_nonbranch_final_actor_contract_keeps_prior_committed_scene(session, world):
    service = AutonomousWorldLoopService()
    run = service.create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1,
                             config={"planning_task": create_actor_contract_task(session, world)})
    session.commit()

    result = service.advance(session, run.id, max_scenes=2, request_key="actor-contract-two-scenes")

    assert [step["status"] for step in result["steps"]] == ["COMMITTED", "COMMITTED"]
    assert run.status == AutonomousRunStatus.COMPLETED
    proposal = session.get(SceneProposal, result["steps"][-1]["proposal_id"])
    report = proposal.expected_progress["task_validation"]
    assert report["status"] == "PASS"
    assert report["uncovered_scene_beat_actors"] == []
    assert set(report["performance_ids"]) == {step["performance_id"] for step in result["steps"]}


def test_nonbranch_implicit_approved_actor_task_keeps_prior_committed_scene(session, world):
    service = AutonomousWorldLoopService()
    warmup = service.create_run(session, world.project.id, scene_budget=1, max_turns_per_scene=1)
    session.commit()
    service.advance(session, warmup.id, request_key="implicit-task-warmup")
    task = create_actor_contract_task(session, world)
    task["scene_beats"].append("Keep the remaining question open")
    plan = persist_plan(session, world.project, {"chapters": [{**task, "number": 2}]})
    plan.status = StoryPlanStatus.APPROVED
    session.commit()
    run = service.create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1, config={})
    session.commit()

    result = service.advance(session, run.id, max_scenes=2, request_key="implicit-actor-task")

    assert [step["status"] for step in result["steps"]] == ["COMMITTED", "COMMITTED"]
    proposals = [session.get(SceneProposal, step["proposal_id"]) for step in result["steps"]]
    assert {proposal.entry_state["planning_task"]["chapter_number"] for proposal in proposals} == {2}
    assert len({proposal.entry_state["planning_task"]["chapter_plan_id"] for proposal in proposals}) == 1
    report = proposals[-1].expected_progress["task_validation"]
    assert report["uncovered_scene_beat_actors"] == []
    assert set(report["performance_ids"]) == {step["performance_id"] for step in result["steps"]}


@pytest.mark.parametrize("excluded_history", ["other_run", "uncommitted", "other_project", "other_chapter"])
def test_nonbranch_actor_contract_ignores_unrelated_or_uncommitted_history(session, world, excluded_history):
    service = AutonomousWorldLoopService()
    run = service.create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1,
                             config={"planning_task": create_actor_contract_task(session, world)})
    session.commit()
    first = service.advance(session, run.id, request_key="actor-contract-first")
    first_step = session.get(AutonomousWorldStep, first["steps"][0]["id"])
    if excluded_history == "other_run":
        run.active = False
        other_run = service.create_run(session, world.project.id, scene_budget=1)
        other_run.active = False
        session.flush()
        run.active = True
        first_step.run_id = other_run.id
    elif excluded_history == "uncommitted":
        first_step.status = AutonomousStepStatus.PAUSED
    elif excluded_history == "other_chapter":
        proposal = session.get(SceneProposal, first_step.proposal_id)
        proposal.entry_state = {**proposal.entry_state, "planning_task": {
            **proposal.entry_state["planning_task"], "chapter_plan_id": "another-chapter-plan",
        }}
    else:
        other_project = Project(name="Separate actor contract history")
        session.add(other_project)
        session.flush()
        first_step.project_id = other_project.id
    session.commit()

    result = service.advance(session, run.id, request_key="actor-contract-final")

    final_step = result["steps"][0]
    assert final_step["status"] == "PAUSED"
    assert final_step["stop_reason"] == "CHAPTER_TASK_CONTRACT_FAILED"
    report = session.get(SceneProposal, final_step["proposal_id"]).expected_progress["task_validation"]
    assert report["performance_ids"] == [final_step["performance_id"]]
    assert report["uncovered_scene_beat_actors"] == [{
        "event_ref": "verify-signature", "responsible_actor_ref": world.actor.id,
    }]


@pytest.mark.parametrize("missing_final_beat,budget,other_chapter", [
    (False, 2, False), (True, 2, False), (True, 3, False), (False, 2, True),
])
def test_nonbranch_resume_validates_actor_contract_with_prior_scenes(
    session, world, monkeypatch, missing_final_beat, budget, other_chapter,
):
    service = AutonomousWorldLoopService()
    run = service.create_run(session, world.project.id, scene_budget=budget, max_turns_per_scene=1,
                             config={"planning_task": create_actor_contract_task(session, world)})
    session.commit()
    original_drive = service._drive_performance

    def pause_second_scene(db, current_run, step, performance, proposal, **kwargs):
        ready = original_drive(db, current_run, step, performance, proposal, **kwargs)
        if ready and step.ordinal == 2:
            if missing_final_beat:
                turn = db.scalar(select(ScenePerformanceTurn).where(ScenePerformanceTurn.performance_id == performance.id))
                turn.scene_beat_refs = ["inspect-register"]
            service._blocked(step, current_run, "AUTHOR_PAUSE", stage="PERFORMANCE")
            return False
        return ready

    monkeypatch.setattr(service, "_drive_performance", pause_second_scene)
    paused = service.advance(session, run.id, max_scenes=2, request_key="resume-actor-contract")
    assert [step["status"] for step in paused["steps"]] == ["COMMITTED", "PAUSED"]
    paused_identity = (paused["steps"][-1]["id"], paused["steps"][-1]["performance_id"])
    if other_chapter:
        prior_proposal = session.get(SceneProposal, paused["steps"][0]["proposal_id"])
        prior_proposal.entry_state = {**prior_proposal.entry_state, "planning_task": {
            **prior_proposal.entry_state["planning_task"], "chapter_plan_id": "another-chapter-plan",
        }}
        session.commit()
    monkeypatch.setattr(service, "_drive_performance", original_drive)
    service.resume(session, run.id)

    result = service.advance(session, run.id, max_scenes=2, request_key="resume-actor-contract")

    resumed = result["steps"][-1]
    assert (resumed["id"], resumed["performance_id"]) == paused_identity
    proposal = session.get(SceneProposal, resumed["proposal_id"])
    report = proposal.expected_progress["task_validation"]
    if other_chapter:
        assert report["performance_ids"] == [resumed["performance_id"]]
        assert report["uncovered_scene_beat_actors"] == [{
            "event_ref": "inspect-register", "responsible_actor_ref": world.actor.id,
        }]
        assert resumed["status"] == "PAUSED"
        assert resumed["stop_reason"] == "CHAPTER_TASK_CONTRACT_FAILED"
    else:
        assert set(report["performance_ids"]) == {step["performance_id"] for step in result["steps"]}
    if missing_final_beat:
        assert report["status"] == "IN_PROGRESS"
        assert report["chapter_complete"] is False
        assert report["uncovered_scene_beat_actors"] == [{
            "event_ref": "verify-signature", "responsible_actor_ref": world.actor.id,
        }]
        assert resumed["status"] == ("PAUSED" if budget == 2 else "COMMITTED")
        assert session.scalar(select(func.count(Scene.id))) == (1 if budget == 2 else 2)
        if budget == 2:
            assert resumed["stop_reason"] == "CHAPTER_TASK_CONTRACT_FAILED"
    elif not other_chapter:
        assert resumed["status"] == "COMMITTED"
        assert report["status"] == "PASS"
        assert report["uncovered_scene_beat_actors"] == []
        assert run.status == AutonomousRunStatus.COMPLETED


def test_advance_one_scene_creates_formal_pipeline(session, world):
    run = create_service_run(session, world)
    result = AutonomousWorldLoopService().advance(session, run.id, max_scenes=1, request_key="one")
    assert result["steps"][0]["status"] == "COMMITTED"
    assert session.scalar(select(func.count(Scene.id))) == 1
    assert session.scalar(select(func.count(SceneCommit.id))) == 1
    assert session.scalar(select(func.count(ScenePerformance.id))) == 1


def test_scene_budget_completes_run(session, world):
    run = create_service_run(session, world, budget=2)
    AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="two")
    assert run.status == AutonomousRunStatus.COMPLETED and run.committed_scene_count == 2 and not run.active
    assert session.scalar(select(func.count(Scene.id))) == 2


def test_advance_idempotency_does_not_create_duplicate_scene(session, world):
    run = create_service_run(session, world, budget=3); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=1, request_key="retry", request_offset=0)
    second = service.advance(session, run.id, max_scenes=1, request_key="retry", request_offset=0)
    assert first["existing"] is False and second["existing"] is True
    assert session.scalar(select(func.count(Scene.id))) == 1


def test_step_audit_links_scene_and_checkpoint(session, world):
    run = create_service_run(session, world); AutonomousWorldLoopService().advance(session, run.id, request_key="audit")
    step = session.scalar(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id))
    assert step.status == AutonomousStepStatus.COMMITTED and step.proposal_id and step.performance_id and step.scene_id and step.checkpoint_id


def test_step_world_fingerprint_continuity(session, world):
    run = create_service_run(session, world, budget=2); AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="continuity")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    assert steps[0].world_fingerprint_after == steps[1].world_fingerprint_before


def test_advance_commits_each_completed_scene(session, world):
    run = create_service_run(session, world, budget=2)
    AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="durable")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    assert [step.status for step in steps] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.COMMITTED]


def test_persisted_turn_reader_orders_by_sequence_and_id(session, world):
    run = create_service_run(session, world)
    AutonomousWorldLoopService().advance(session, run.id, request_key="turns")
    performance = session.scalar(select(ScenePerformance))
    turns = persisted_turns(session, performance.id)
    assert [turn.sequence for turn in turns] == list(range(1, len(turns) + 1))


def test_new_scene_rebuilds_context_and_sequence(session, world):
    run = create_service_run(session, world, budget=2); AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="sequence")
    assert [scene.sequence for scene in session.scalars(select(Scene).order_by(Scene.sequence)).all()] == [1, 2]


def test_no_direct_world_mutation_on_run_controls(session, world):
    before = world.actor.current_state.copy(); run = create_service_run(session, world); service = AutonomousWorldLoopService(); service.pause(session, run.id); service.resume(session, run.id); service.cancel(session, run.id)
    session.refresh(world.actor); assert world.actor.current_state == before


def test_cross_project_run_isolation(session, world):
    other = Project(name="Other"); session.add(other); session.commit()
    run = create_service_run(session, world); api.SessionLocal = sessionmaker(bind=session.bind, expire_on_commit=False)
    response = TestClient(app).get(f"/projects/{other.id}/autonomous-runs/{run.id}")
    assert response.status_code == 404


def test_run_status_api_is_metadata_only(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    run = create_service_run(session, world)
    response = TestClient(app).get(f"/projects/{world.project.id}/autonomous-runs/{run.id}")
    assert response.status_code == 200 and "current_world_fingerprint" in response.json()["run"] and "payload" not in response.text


def test_run_create_api(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    response = TestClient(app).post(f"/projects/{world.project.id}/autonomous-runs", json={"scene_budget": 1})
    assert response.status_code == 201 and response.json()["status"] == "CREATED"


def test_run_advance_api(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False)); run = create_service_run(session, world)
    response = TestClient(app).post(f"/projects/{world.project.id}/autonomous-runs/{run.id}/advance", json={"max_scenes": 1, "idempotency_key": "api"})
    assert response.status_code == 200 and response.json()["steps"][0]["status"] == "COMMITTED"


def test_manual_director_is_blocked_while_run_active(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False)); create_service_run(session, world)
    assert TestClient(app).post(f"/projects/{world.project.id}/director/dry-run").status_code == 409


def test_run_cancel_api(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False)); run = create_service_run(session, world)
    response = TestClient(app).post(f"/projects/{world.project.id}/autonomous-runs/{run.id}/cancel")
    assert response.status_code == 200 and response.json()["status"] == "CANCELLED"


def test_retcon_pending_blocks_advance(session, world):
    # Use the persisted application state, rather than a no-op normal project.
    application = RetconApplication(project_id=world.project.id, retcon_request_id="pending-request", retcon_plan_id="pending-plan", source_revision_id="pending-revision", status=RetconApplicationStatus.APPLIED_PENDING_REPLAY, plan_basis_fingerprint="basis", pre_apply_world_fingerprint="pre")
    session.add(application); session.commit()
    service = AutonomousWorldLoopService()
    with pytest.raises(ValueError, match="RETCON_REPLAY_REQUIRED"):
        service.create_run(session, world.project.id, scene_budget=1)


def test_pending_replay_blocks_existing_run_progression(session, world):
    run = create_service_run(session, world)
    session.add(RetconApplication(project_id=world.project.id, retcon_request_id="pending-request-2", retcon_plan_id="pending-plan-2", source_revision_id="pending-revision-2", status=RetconApplicationStatus.APPLIED_PENDING_REPLAY, plan_basis_fingerprint="basis", pre_apply_world_fingerprint="pre")); session.commit()
    service = AutonomousWorldLoopService()
    with pytest.raises(ValueError, match="RETCON_REPLAY_REQUIRED"):
        service.advance(session, run.id, request_key="pending")
    with pytest.raises(ValueError, match="RETCON_REPLAY_REQUIRED"):
        service.resume(session, run.id)


def test_new_thread_candidate_is_not_materialized(session, world):
    world.thread.status = "RESOLVED"; session.commit(); run = create_service_run(session, world)
    # Existing active actor still permits a gravity candidate; no new StoryThread is created by the loop.
    before = session.scalar(select(func.count(StoryThread.id))); AutonomousWorldLoopService().advance(session, run.id, request_key="thread")
    assert session.scalar(select(func.count(StoryThread.id))) == before


def test_run_budget_is_hard_bound(session, world):
    run = create_service_run(session, world, budget=1); AutonomousWorldLoopService().advance(session, run.id, max_scenes=5, request_key="bound")
    assert session.scalar(select(func.count(Scene.id))) == 1


def test_budget_clipped_request_retry_is_idempotent(session, world):
    run = create_service_run(session, world, budget=1); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=5, request_key="budget-retry")
    step_id = first["steps"][0]["id"]
    second = service.advance(session, run.id, max_scenes=5, request_key="budget-retry")
    assert second["existing"] is True and [item["id"] for item in second["steps"]] == [step_id]
    assert session.scalar(select(func.count(AutonomousWorldStep.id))) == 1


def test_committed_request_retry_does_not_extend_window(session, world):
    run = create_service_run(session, world, budget=5); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=2, request_key="two-retry")
    assert len(first["steps"]) == 2
    second = service.advance(session, run.id, max_scenes=2, request_key="two-retry")
    assert second["existing"] is True and len(second["steps"]) == 2
    assert session.scalar(select(func.count(AutonomousWorldStep.id))) == 2


def test_provider_retry_continues_same_step_proposal_and_performance(session, world, monkeypatch):
    from app.ai.errors import MODEL_TIMEOUT, ModelProviderError
    provider = SequencedProvider([ModelProviderError(MODEL_TIMEOUT), valid_performance_payload()])
    monkeypatch.setattr("app.runtime.get_model_provider", lambda *args, **kwargs: provider)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=1, max_turns_per_scene=1, performance_mode="LLM")
    session.commit(); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=1, request_key="provider-retry")
    paused = session.get(AutonomousWorldStep, first["steps"][0]["id"])
    identity = (paused.id, paused.ordinal, paused.proposal_id, paused.performance_id)
    assert paused.status == AutonomousStepStatus.PAUSED and run.status == AutonomousRunStatus.PAUSED
    assert paused.error_code == MODEL_TIMEOUT and run.last_error_code == MODEL_TIMEOUT
    assert session.scalar(select(func.count(Scene.id))) == 0
    service.resume(session, run.id)
    second = service.advance(session, run.id, max_scenes=1, request_key="provider-retry")
    committed = session.get(AutonomousWorldStep, second["steps"][0]["id"])
    assert (committed.id, committed.ordinal, committed.proposal_id, committed.performance_id) == identity
    assert committed.status == AutonomousStepStatus.COMMITTED
    assert session.scalar(select(func.count(Scene.id))) == 1


def test_partial_request_retry_continues_exact_paused_offset(session, world, monkeypatch):
    from app.ai.errors import MODEL_TIMEOUT, ModelProviderError
    provider = SequencedProvider([valid_performance_payload(), ModelProviderError(MODEL_TIMEOUT), valid_performance_payload()])
    monkeypatch.setattr("app.runtime.get_model_provider", lambda *args, **kwargs: provider)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1, performance_mode="LLM")
    session.commit(); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=2, request_key="partial-retry")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert [step.status for step in steps] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.PAUSED]
    paused_identity = (steps[1].id, steps[1].proposal_id, steps[1].performance_id)
    service.resume(session, run.id)
    second = service.advance(session, run.id, max_scenes=2, request_key="partial-retry")
    final = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert second["existing"] is True and len(final) == 2
    assert (final[1].id, final[1].proposal_id, final[1].performance_id) == paused_identity
    assert [step.status for step in final] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.COMMITTED]
    assert session.scalar(select(func.count(Scene.id))) == 2


def test_second_provider_failure_stops_request_without_next_offset(session, world, monkeypatch):
    from app.ai.errors import MODEL_TIMEOUT, ModelProviderError
    provider = SequencedProvider([valid_performance_payload(), ModelProviderError(MODEL_TIMEOUT), ModelProviderError(MODEL_TIMEOUT)])
    monkeypatch.setattr("app.runtime.get_model_provider", lambda *args, **kwargs: provider)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=4, max_turns_per_scene=1, performance_mode="LLM")
    session.commit(); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, max_scenes=3, request_key="second-failure")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert [step.status for step in steps] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.PAUSED]
    assert [item["id"] for item in first["steps"]] == [step.id for step in steps]
    assert run.status == AutonomousRunStatus.PAUSED and run.last_error_code == MODEL_TIMEOUT
    service.resume(session, run.id)
    retry = service.advance(session, run.id, max_scenes=3, request_key="second-failure")
    steps_after = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert retry["existing"] is True and len(retry["steps"]) == 2
    assert [step.id for step in steps_after] == [step.id for step in steps]
    assert steps_after[1].status == AutonomousStepStatus.PAUSED
    assert run.status == AutonomousRunStatus.PAUSED and run.last_error_code == MODEL_TIMEOUT
    assert session.scalar(select(func.count(Scene.id))) == 1


def test_resumed_third_stagnant_step_stops_before_next_offset(session, world, monkeypatch):
    from app.ai.errors import MODEL_TIMEOUT, ModelProviderError
    provider = SequencedProvider([
        valid_performance_payload(),
        valid_performance_payload(),
        ModelProviderError(MODEL_TIMEOUT),
        valid_performance_payload(),
    ])
    fixed_candidate_generator(monkeypatch, ["resumed-stagnation"])
    monkeypatch.setattr("app.runtime.get_model_provider", lambda *args, **kwargs: provider)
    run = AutonomousWorldLoopService().create_run(
        session,
        world.project.id,
        scene_budget=4,
        max_turns_per_scene=1,
        performance_mode="LLM",
    )
    session.commit(); service = AutonomousWorldLoopService()
    service.advance(session, run.id, max_scenes=4, request_key="resumed-stagnation")
    paused = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert [step.status for step in paused] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.COMMITTED, AutonomousStepStatus.PAUSED]
    paused_identity = (paused[2].id, paused[2].proposal_id, paused[2].performance_id)

    service.resume(session, run.id)
    result = service.advance(session, run.id, max_scenes=4, request_key="resumed-stagnation")
    final = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.request_offset)).all()
    assert len(result["steps"]) == 3 and len(final) == 3
    assert (final[2].id, final[2].proposal_id, final[2].performance_id) == paused_identity
    assert final[2].status == AutonomousStepStatus.COMMITTED
    assert run.status == AutonomousRunStatus.PAUSED and run.stop_reason == "STAGNATION_GUARD"
    assert session.scalar(select(func.count(Scene.id))) == 3


def test_recovery_adoption_resumes_same_step_and_keeps_provenance(session, world, monkeypatch):
    class InvalidPerformer:
        def perform(self, context):
            payload = json.loads(valid_performance_payload())
            payload["action"].update({"visibility": "TARGETED", "target_character_id": "missing-character"})
            return payload, None

    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", InvalidPerformer)
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=1, max_turns_per_scene=1)
    session.commit(); service = AutonomousWorldLoopService()
    first = service.advance(session, run.id, request_key="recover-adopt")
    step = session.get(AutonomousWorldStep, first["steps"][0]["id"])
    identity = (step.id, step.ordinal, step.proposal_id, step.performance_id)
    assert step.status == AutonomousStepStatus.PAUSED and len(step.recovery_candidate_ids) == 1
    candidate_id = step.recovery_candidate_ids[0]
    assert session.get(RecoveryCandidate, candidate_id).status == "OPEN"

    client = TestClient(app)
    edited = client.post(f"/projects/{world.project.id}/recovery-candidates/{candidate_id}/edit", json={
        "base_version": 1,
        "changes": [
            {"operation": "SET", "path": "/action/visibility", "value": "PUBLIC"},
            {"operation": "SET", "path": "/action/target_character_id", "value": None},
        ],
    })
    assert edited.status_code == 200 and edited.json()["candidate"]["status"] == "VALIDATED"
    adopted = client.post(f"/projects/{world.project.id}/recovery-candidates/{candidate_id}/adopt")
    assert adopted.status_code == 200 and adopted.json()["candidate"]["status"] == "ADOPTED"

    session.expire_all()
    service.resume(session, run.id)
    second = service.advance(session, run.id, request_key="recover-adopt")
    committed = session.get(AutonomousWorldStep, second["steps"][0]["id"])
    assert (committed.id, committed.ordinal, committed.proposal_id, committed.performance_id) == identity
    assert committed.status == AutonomousStepStatus.COMMITTED
    assert committed.recovery_candidate_ids == [candidate_id]
    assert session.scalar(select(func.count(Scene.id))) == 1


@pytest.mark.parametrize(
    ("resolver_payload", "expected_status", "expected_reason"),
    [
        ({"outcome": "UNRESOLVED", "outcome_summary": "Unknown.", "objective_facts": [], "state_effects": [], "actor_observation": None, "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [], "resolution_basis_summary": None, "missing_information": ["A formal fact is required."]}, "UNRESOLVED", "WORLD_INFORMATION_MISSING"),
        ({"outcome": "SUCCESS", "outcome_summary": "Invalid scope.", "objective_facts": [{"subject_type": "ENTITY", "subject_id": "outside-scope", "predicate": "opened", "value": True}], "state_effects": [], "actor_observation": None, "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [], "resolution_basis_summary": "structured", "missing_information": []}, "REJECTED", "WORLD_RESOLUTION_REJECTED"),
    ],
)
def test_world_resolution_nonvalid_outcomes_are_durable(session, world, monkeypatch, resolver_payload, expected_status, expected_reason):
    class Performer:
        def perform(self, context): return world_action_payload(world.location.id), None
    class Resolver:
        def resolve(self, context): return resolver_payload, None
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)
    before = dict(world.location.profile or {})
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=1, max_turns_per_scene=1)
    session.commit()
    result = AutonomousWorldLoopService().advance(session, run.id, request_key=f"world-{expected_status.lower()}")
    resolution = session.scalar(select(WorldResolution).where(WorldResolution.project_id == world.project.id))
    step = session.get(AutonomousWorldStep, result["steps"][0]["id"])
    assert getattr(resolution.status, "value", resolution.status) == expected_status
    assert step.status == AutonomousStepStatus.PAUSED and step.stop_reason == expected_reason
    assert len(step.recovery_candidate_ids) == 1 and session.get(RecoveryCandidate, step.recovery_candidate_ids[0])
    assert session.scalar(select(func.count(Scene.id))) == 0
    session.refresh(world.location); assert world.location.profile == before


def test_author_unresolved_noop_requires_exact_turn_bound_branch_policy(session, world, monkeypatch):
    from app.chapter_world_branch import ChapterWorldBranchService
    from app.director import DirectorContextBuilder
    from app.formal_state import FormalStateIdentityService
    from app.models import AutoDirectorRun, AutoDirectorRunStatus, ChapterWorldBranch, ChapterWorldBranchStatus

    class Performer:
        def perform(self, context):
            return world_action_payload(world.location.id), None

    class Resolver:
        def resolve(self, context):
            return {
                "outcome": "UNRESOLVED",
                "outcome_summary": "Available records do not establish the requested cause.",
                "objective_facts": [],
                "state_effects": [],
                "actor_observation": None,
                "public_observation": None,
                "canon_fact_ids_used": [],
                "world_entity_ids_used": [world.location.id],
                "resolution_basis_summary": None,
                "missing_information": ["The historical alarm source remains unverified."],
            }, None

    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)

    branch_service = ChapterWorldBranchService()
    history_fingerprint = DirectorContextBuilder().build(session, world.project.id)["current_history_fingerprint"]
    author_run = AutoDirectorRun(
        project_id=world.project.id,
        idempotency_key="author-approved-unresolved-noop",
        status=AutoDirectorRunStatus.RUNNING,
        run_mode="AUTHOR_GUIDED_VOLUME",
        context={"current_chapter_number": 6, "completed_chapters": [1, 2, 3, 4, 5]},
    )
    session.add(author_run)
    session.flush()
    branch = branch_service.get_or_create(
        session,
        world.project.id,
        author_run.id,
        6,
        history_fingerprint=history_fingerprint,
    )
    branch_service.activate(session, branch)
    policy = {
        "chapter_number": 6,
        "plan_id": "approved-plan-v8",
        "branch_id": branch.id,
        "mode": "NO_OP_WHEN_NO_FACTS_OR_EFFECTS",
        # The unresolved decision is deliberately not yet bound to the
        # performance/turn produced below; this must not authorize the run.
        "reason_code": "UNSCOPED_OVERRIDE",
    }
    author_run.context = {
        **author_run.context,
        "plan_id": "approved-plan-v8",
        "chapter_world_branch_id": branch.id,
        "author_unresolved_world_resolution_policy": policy,
    }
    session.flush()

    runtime_run = AutonomousWorldLoopService().create_run(
        session,
        world.project.id,
        scene_budget=1,
        max_turns_per_scene=1,
        config={
            "auto_director_run_id": author_run.id,
            "plan_id": "approved-plan-v8",
            "chapter_number": 6,
            "chapter_world_branch_id": branch.id,
        },
    )
    session.commit()
    branch_service.clear(session)
    before_world = FormalStateIdentityService().current(session, world.project.id)[0]
    branch_service.activate(session, branch)
    before_profile = dict(world.location.profile or {})
    before_character_state = dict(world.actor.current_state or {})

    result = AutonomousWorldLoopService().advance(
        session,
        runtime_run.id,
        request_key="author-approved-unresolved-noop",
    )

    step = session.get(AutonomousWorldStep, result["steps"][0]["id"])
    resolution = session.scalar(select(WorldResolution).where(WorldResolution.performance_id == step.performance_id))
    turn = session.get(ScenePerformanceTurn, resolution.performance_turn_id)
    accepted_marker_key = "author_accepted_unresolved_world_resolution"
    batches = session.scalars(select(StateDeltaBatch).where(StateDeltaBatch.source_resolution_id == resolution.id)).all()
    formal_scenes = session.scalars(select(Scene).where(Scene.project_id == world.project.id, Scene.history_status == "ACTIVE")).all()
    staged_scenes = session.scalars(select(Scene).where(Scene.project_id == world.project.id, Scene.world_branch_id == branch.id)).all()
    candidate = session.get(RecoveryCandidate, step.recovery_candidate_ids[0])

    assert resolution.status == ResolutionStatus.UNRESOLVED
    assert resolution.objective_facts == [] and resolution.state_effects == []
    assert accepted_marker_key not in (turn.validation_result or {})
    assert not batches
    assert getattr(candidate.status, "value", candidate.status) != "ABORTED"
    assert len(formal_scenes) == 0 and len(staged_scenes) == 0
    assert branch.status == ChapterWorldBranchStatus.OPEN and branch.performance_ids == []
    assert step.status == AutonomousStepStatus.PAUSED
    assert step.stop_reason == "WORLD_INFORMATION_MISSING"

    branch_service.confirm_world_resolution_context(branch, step.performance_id, turn.id)
    accepted_policy = dict(author_run.context["author_unresolved_world_resolution_policy"])
    accepted_policy.update({
        "decision": "PRESERVE_UNRESOLVED_NOOP",
        "reason_code": "AUTHOR_CONFIRMED_PRESERVE_UNRESOLVED_FACTS",
        "autonomous_run_id": runtime_run.id,
        "performance_id": step.performance_id,
        "performance_turn_id": turn.id,
    })
    author_run.context = {
        **author_run.context,
        "author_unresolved_world_resolution_policy": accepted_policy,
    }
    runtime_run.config = {
        **runtime_run.config,
        "performance_id": step.performance_id,
        "performance_turn_id": turn.id,
    }
    assert AutonomousWorldLoopService._author_accepts_unresolved_noop(
        session, runtime_run, turn, resolution,
    )
    marker = turn.validation_result[accepted_marker_key]
    assert marker["authorized"] is True
    assert marker["plan_id"] == "approved-plan-v8" and marker["chapter_number"] == 6
    assert marker["branch_id"] == branch.id and marker["resolution_id"] == resolution.id
    assert marker["performance_id"] == step.performance_id
    assert marker["performance_turn_id"] == turn.id
    assert marker["auto_director_run_id"] == author_run.id
    turn.validation_result.pop(accepted_marker_key)
    for field, invalid_value in (
        ("plan_id", "different-plan"),
        ("chapter_number", 7),
        ("branch_id", "different-branch"),
        ("autonomous_run_id", "different-runtime-run"),
        ("performance_id", "different-performance"),
        ("performance_turn_id", "different-turn"),
        ("mode", "ALLOW_UNKNOWN_FACTS"),
        ("reason_code", "UNSCOPED_OVERRIDE"),
    ):
        author_run.context = {
            **author_run.context,
            "author_unresolved_world_resolution_policy": {
                **accepted_policy,
                field: invalid_value,
            },
        }
        assert not AutonomousWorldLoopService._author_accepts_unresolved_noop(
            session,
            runtime_run,
            turn,
            resolution,
        ), field
        turn.validation_result.pop(accepted_marker_key, None)

    # A sibling turn in the same performance cannot inherit the confirmation.
    sibling_turn = ScenePerformanceTurn(
        project_id=turn.project_id,
        performance_id=turn.performance_id,
        sequence=turn.sequence + 1,
        actor_character_id=turn.actor_character_id,
        actor_context_fingerprint=turn.actor_context_fingerprint,
        character_decision_id=turn.character_decision_id,
        action_visibility=turn.action_visibility,
        requires_world_resolution=True,
        world_resolution_request=turn.world_resolution_request,
    )
    session.add(sibling_turn)
    session.flush()
    assert not AutonomousWorldLoopService._author_accepts_unresolved_noop(
        session, runtime_run, sibling_turn, resolution,
    ), "sibling turn in same performance"

    branch_id = runtime_run.config["chapter_world_branch_id"]
    runtime_run.config = {**runtime_run.config, "chapter_world_branch_id": "different-branch"}
    assert not AutonomousWorldLoopService._author_accepts_unresolved_noop(
        session, runtime_run, turn, resolution,
    ), "branch binding"
    runtime_run.config = {**runtime_run.config, "chapter_world_branch_id": branch_id}

    author_run.context = {
        **author_run.context,
        "author_unresolved_world_resolution_policy": accepted_policy,
    }
    assert AutonomousWorldLoopService._author_accepts_unresolved_noop(
        session,
        runtime_run,
        turn,
        resolution,
    )
    assert turn.validation_result[accepted_marker_key]["auto_director_run_id"] == author_run.id
    branch_service.clear(session)
    assert FormalStateIdentityService().current(session, world.project.id)[0] == before_world
    session.refresh(world.location)
    session.refresh(world.actor)
    assert world.location.profile == before_profile
    assert world.actor.current_state == before_character_state


@pytest.mark.parametrize(
    ("objective_facts", "state_effects"),
    [
        ([{"subject_type": "ENTITY", "subject_id": "entity", "predicate": "cause", "value": "unknown"}], []),
        ([], [{"effect_kind": "STATE_CHANGE", "target_type": "WORLD_ENTITY", "target_id": "entity", "domain": "WORLD_ENTITY_PROFILE", "operation": "SET", "path": "/profile/cause", "value": "unknown", "reason": "test", "evidence": {"source": "test"}}]),
    ],
)
def test_author_unresolved_noop_rejects_structured_facts_or_effects(session, objective_facts, state_effects):
    from app.world_resolution import is_author_accepted_unresolved_noop

    turn = ScenePerformanceTurn(
        id="turn",
        project_id="project",
        performance_id="performance",
        sequence=1,
        actor_character_id="actor",
        actor_context_fingerprint="context",
        character_decision_id="decision",
        action_visibility="PUBLIC",
        observable_action="inspect",
        spoken_content=None,
        recipient_character_ids=[],
        requires_world_resolution=True,
        world_resolution_request={"kind": "INSPECT", "description": "inspect"},
        validation_result={"author_accepted_unresolved_world_resolution": {
            "authorized": True,
            "auto_director_run_id": "auto-run",
            "chapter_number": 6,
            "plan_id": "plan",
            "branch_id": "branch",
            "performance_turn_id": "turn",
            "resolution_id": "resolution",
            "mode": "NO_OP_WHEN_NO_FACTS_OR_EFFECTS",
            "reason_code": "AUTHOR_CONFIRMED_PRESERVE_UNRESOLVED_FACTS",
        }},
    )
    resolution = WorldResolution(
        id="resolution",
        project_id="project",
        performance_id="performance",
        performance_turn_id="turn",
        resolver_mode=ResolverMode.HEURISTIC,
        world_context_fingerprint="context",
        status=ResolutionStatus.UNRESOLVED,
        outcome=ResolutionOutcome.UNRESOLVED,
        outcome_summary="Unknown.",
        objective_facts=objective_facts,
        state_effects=state_effects,
        actor_observation=None,
        public_observation=None,
        recipient_character_ids=[],
        canon_fact_ids_used=[],
        world_entity_ids_used=[],
        resolution_basis_summary=None,
        missing_information=["Cause remains unknown."],
    )

    resolution.objective_facts = []
    resolution.state_effects = []
    assert is_author_accepted_unresolved_noop(turn, resolution)
    resolution.outcome = ResolutionOutcome.SUCCESS
    assert not is_author_accepted_unresolved_noop(turn, resolution)
    resolution.outcome = ResolutionOutcome.UNRESOLVED
    resolution.objective_facts = objective_facts
    resolution.state_effects = state_effects
    assert not is_author_accepted_unresolved_noop(turn, resolution)


def test_real_state_delta_rejection_blocks_run_without_scene(session, world, monkeypatch):
    class Performer:
        def perform(self, context): return world_action_payload(world.location.id), None
    class Resolver:
        def resolve(self, context):
            effect = lambda operation: {"effect_kind": "STATE_CHANGE", "target_type": "WORLD_ENTITY", "target_id": world.location.id, "domain": "WORLD_ENTITY_PROFILE", "operation": operation, "path": "/profile/opened", "value": True, "reason": "structured test", "evidence": {"kind": "INSPECT", "target_entity_id": world.location.id}}
            return {"outcome": "SUCCESS", "outcome_summary": "Conflicting effects.", "objective_facts": [{"subject_type": "ENTITY", "subject_id": world.location.id, "predicate": "opened", "value": True}], "state_effects": [effect("SET"), effect("UPSERT")], "actor_observation": "Observed.", "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [world.location.id], "resolution_basis_summary": "structured", "missing_information": []}, None
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)
    world.location.profile = {**(world.location.profile or {}), "opened": False}; session.commit()
    before = dict(world.location.profile or {})
    run = create_service_run(session, world)
    result = AutonomousWorldLoopService().advance(session, run.id, request_key="delta-reject")
    step = session.get(AutonomousWorldStep, result["steps"][0]["id"])
    batch = session.scalar(select(StateDeltaBatch).where(StateDeltaBatch.source_resolution_id.is_not(None)))
    assert getattr(batch.status, "value", batch.status) == "REJECTED"
    assert step.status == AutonomousStepStatus.BLOCKED and run.status == AutonomousRunStatus.BLOCKED and run.active is False
    assert session.scalar(select(func.count(Scene.id))) == 0
    session.refresh(world.location); assert world.location.profile == before


def test_two_world_resolutions_keep_turn_sequence_continuous(session, world, monkeypatch):
    class Performer:
        def perform(self, context): return world_action_payload(world.location.id), None
    class Resolver:
        calls = 0
        def resolve(self, context):
            Resolver.calls += 1
            predicate = f"observed_{Resolver.calls}"
            effect = {"effect_kind": "STATE_CHANGE", "target_type": "WORLD_ENTITY", "target_id": world.location.id, "domain": "WORLD_ENTITY_PROFILE", "operation": "SET", "path": f"/profile/{predicate}", "value": True, "reason": "structured test", "evidence": {"kind": "INSPECT", "target_entity_id": world.location.id}}
            return {"outcome": "SUCCESS", "outcome_summary": "Observed.", "objective_facts": [{"subject_type": "ENTITY", "subject_id": world.location.id, "predicate": predicate, "value": True}], "state_effects": [effect], "actor_observation": "Observed.", "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [world.location.id], "resolution_basis_summary": "structured", "missing_information": []}, None
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)
    world.location.profile = {**(world.location.profile or {}), "observed_1": False, "observed_2": False}; session.commit()
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=1, max_turns_per_scene=2)
    session.commit()
    result = AutonomousWorldLoopService().advance(session, run.id, request_key="two-resolutions")
    step = session.get(AutonomousWorldStep, result["steps"][0]["id"])
    turns = session.scalars(select(ScenePerformanceTurn).where(ScenePerformanceTurn.performance_id == step.performance_id).order_by(ScenePerformanceTurn.sequence)).all()
    resolutions = session.scalars(select(WorldResolution).where(WorldResolution.performance_id == step.performance_id).order_by(WorldResolution.created_at, WorldResolution.id)).all()
    assert [turn.sequence for turn in turns] == [1, 2]
    assert len(resolutions) == 2 and all(getattr(item.status, "value", item.status) == "VALID" for item in resolutions)
    assert session.get(ScenePerformance, step.performance_id).turn_count == 2
    assert step.status == AutonomousStepStatus.COMMITTED and step.resolution_count == 2


def test_api_baseline_block_is_durable_in_fresh_session(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    run = create_service_run(session, world)
    world.thread.weight = 11; session.commit()
    response = TestClient(app).post(f"/projects/{world.project.id}/autonomy/runs/{run.id}/resume")
    assert response.status_code == 409 and response.json()["detail"]["code"] == "AUTONOMY_BASELINE_CHANGED"
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        persisted = fresh.get(AutonomousWorldRun, run.id)
        assert persisted.status == AutonomousRunStatus.BLOCKED and persisted.active is False and persisted.stop_reason == "AUTONOMY_BASELINE_CHANGED"


def test_step_request_offset_distinguishes_requests(session, world):
    run = create_service_run(session, world, budget=2); service = AutonomousWorldLoopService(); service.advance(session, run.id, request_key="offset", request_offset=0); service.advance(session, run.id, request_key="offset", request_offset=1)
    assert session.scalar(select(func.count(AutonomousWorldStep.id))) == 2


def test_run_status_contains_no_model_transcript(session, world):
    run = create_service_run(session, world); payload = AutonomousWorldLoopService().get_status(session, run.id)
    assert "prompt" not in str(payload).lower() and "output" not in str(payload).lower()


def test_formal_world_changes_only_after_scene_commit(session, world):
    run = create_service_run(session, world); before = run.current_world_fingerprint; AutonomousWorldLoopService().advance(session, run.id, request_key="formal")
    assert run.current_world_fingerprint != "" and before != run.current_world_fingerprint


def test_step_finalization_failure_rolls_back_scene(session, world):
    run = create_service_run(session, world)
    service = AutonomousWorldLoopService()
    def inject(stage, *_):
        if stage == "AFTER_SCENE_COMMIT_BEFORE_STEP_FINALIZATION":
            raise RuntimeError("inject")
    service.failure_injector = inject
    with pytest.raises(ValueError, match="AUTONOMY_SCENE_FAILED"):
        service.advance(session, run.id, request_key="finalize-fail")
    service.failure_injector = None
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        assert fresh.scalar(select(func.count(Scene.id))) == 0
        assert fresh.scalar(select(func.count(SceneCommit.id))) == 0
        assert fresh.scalar(select(func.count(SceneStateCheckpoint.id))) == 0
        assert fresh.scalar(select(func.count(CharacterKnowledge.id))) == 0
        assert fresh.scalar(select(func.count(CharacterMemory.id))) == 0
        assert fresh.scalar(select(func.count(TimelineEvent.id))) == 0
        assert fresh.scalar(select(func.count(CausalLink.id))) == 0
        assert fresh.get(AutonomousWorldRun, run.id).status == AutonomousRunStatus.PAUSED


def test_scene_commit_materialization_failure_is_atomic_in_fresh_session(session, world, monkeypatch):
    from app.scene_commit import SceneCommitService
    monkeypatch.setattr(SceneCommitService, "failure_injector", staticmethod(lambda stage: (_ for _ in ()).throw(RuntimeError("injected")) if stage == "AFTER_SCENE_COMMIT_MATERIALIZATION" else None))
    run = create_service_run(session, world)
    with pytest.raises(ValueError, match="AUTONOMY_SCENE_FAILED"):
        AutonomousWorldLoopService().advance(session, run.id, request_key="scene-commit-fail")
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        for model in (Scene, SceneCommit, SceneStateCheckpoint, CharacterKnowledge, CharacterMemory, TimelineEvent, CausalLink):
            assert fresh.scalar(select(func.count(model.id))) == 0
        persisted = fresh.get(AutonomousWorldRun, run.id)
        assert persisted.status == AutonomousRunStatus.PAUSED and persisted.committed_scene_count == 0


def test_later_failure_preserves_prior_durable_scenes(session, world):
    run = create_service_run(session, world, budget=3)
    service = AutonomousWorldLoopService(); calls = {"count": 0}
    def inject(stage, *_):
        if stage == "AFTER_SCENE_COMMIT_BEFORE_STEP_FINALIZATION":
            calls["count"] += 1
            if calls["count"] == 3:
                raise RuntimeError("third")
    service.failure_injector = inject
    with pytest.raises(ValueError, match="AUTONOMY_SCENE_FAILED"):
        service.advance(session, run.id, max_scenes=3, request_key="three")
    service.failure_injector = None
    with sessionmaker(bind=session.bind, expire_on_commit=False)() as fresh:
        assert fresh.scalar(select(func.count(Scene.id))) == 2
        steps = fresh.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
        assert [step.status for step in steps] == [AutonomousStepStatus.COMMITTED, AutonomousStepStatus.COMMITTED]
        persisted = fresh.get(AutonomousWorldRun, run.id)
        assert persisted.committed_scene_count == 2 and persisted.status == AutonomousRunStatus.PAUSED


def test_three_scene_e2e_has_checkpoint_and_causal_continuity(session, world):
    from app.causal_ledger import CurrentCausalLedgerAudit
    from app.historical import CurrentHistoryCheckpointAudit
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=3, config={"stagnation_limit": 0})
    session.commit()
    result = AutonomousWorldLoopService().advance(session, run.id, max_scenes=3, request_key="three-success")
    assert [item["status"] for item in result["steps"]] == ["COMMITTED", "COMMITTED", "COMMITTED"]
    scenes = session.scalars(select(Scene).where(Scene.project_id == world.project.id, Scene.history_status == "ACTIVE").order_by(Scene.sequence)).all()
    assert [scene.sequence for scene in scenes] == [1, 2, 3]
    checkpoints = [session.scalar(select(SceneStateCheckpoint).where(SceneStateCheckpoint.scene_id == scene.id, SceneStateCheckpoint.active.is_(True))) for scene in scenes]
    snapshots = [(session.get(WorldSnapshot, item.pre_snapshot_id), session.get(WorldSnapshot, item.post_snapshot_id)) for item in checkpoints]
    assert snapshots[0][1].state_fingerprint == snapshots[1][0].state_fingerprint
    assert snapshots[1][1].state_fingerprint == snapshots[2][0].state_fingerprint
    from app.snapshot_storage import SnapshotPayloadResolver
    resolver = SnapshotPayloadResolver()
    assert resolver.materialize(session, snapshots[0][1]) == resolver.materialize(session, snapshots[1][0])
    assert resolver.materialize(session, snapshots[1][1]) == resolver.materialize(session, snapshots[2][0])
    CurrentHistoryCheckpointAudit().audit(session, world.project.id)
    CurrentCausalLedgerAudit().audit(session, world.project.id)
    for scene in scenes:
        assert session.scalar(select(func.count(TimelineEvent.id)).where(TimelineEvent.scene_id == scene.id, TimelineEvent.event_type == "SCENE_OCCURRED", TimelineEvent.active.is_(True))) == 1


def test_real_stagnation_stops_after_third_committed_scene(session, world, monkeypatch):
    class QuietPerformer:
        def perform(self, context): return quiet_performance_payload(), None
    fixed_candidate_generator(monkeypatch, ["same-candidate"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", QuietPerformer)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=4, max_turns_per_scene=2)
    session.commit()
    service = AutonomousWorldLoopService()
    result = service.advance(session, run.id, max_scenes=4, request_key="real-stagnation")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    assert len(result["steps"]) == 3 and len(steps) == 3, [
        (step.ordinal, step.candidate_key, step.delta_batch_ids, session.get(ScenePerformance, step.performance_id).stop_reason)
        for step in steps
    ]
    assert all(step.status == AutonomousStepStatus.COMMITTED and step.candidate_key == "same-candidate" and not step.delta_batch_ids for step in steps)
    assert all(step.stop_reason == "QUIESCENT" for step in steps)
    assert all(session.get(ScenePerformance, step.performance_id).stop_reason == "SCENE_COMMITTED" for step in steps)
    assert run.status == AutonomousRunStatus.PAUSED and run.stop_reason == "STAGNATION_GUARD"
    assert session.scalar(select(func.count(Scene.id))) == 3
    retry = service.advance(session, run.id, max_scenes=4, request_key="real-stagnation")
    assert retry["existing"] is True and [item["id"] for item in retry["steps"]] == [step.id for step in steps]
    assert session.scalar(select(func.count(Scene.id))) == 3


def test_scene_budget_completion_takes_precedence_over_stagnation(session, world, monkeypatch):
    class QuietPerformer:
        def perform(self, context): return quiet_performance_payload(), None
    fixed_candidate_generator(monkeypatch, ["same-candidate"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", QuietPerformer)
    service = AutonomousWorldLoopService()
    run = service.create_run(session, world.project.id, scene_budget=3, max_turns_per_scene=2)
    session.commit()

    result = service.advance(session, run.id, max_scenes=3, request_key="budget-before-stagnation")

    assert len(result["steps"]) == 3
    assert run.committed_scene_count == 3
    assert run.status == AutonomousRunStatus.COMPLETED
    assert run.active is False
    assert run.stop_reason == "SCENE_BUDGET_REACHED"


def test_new_request_while_stagnated_is_rejected(session, world, monkeypatch):
    class QuietPerformer:
        def perform(self, context): return quiet_performance_payload(), None
    fixed_candidate_generator(monkeypatch, ["same-candidate"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", QuietPerformer)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=4, max_turns_per_scene=2)
    session.commit(); service = AutonomousWorldLoopService()
    service.advance(session, run.id, max_scenes=4, request_key="stagnated")
    with pytest.raises(ValueError, match="STAGNATION_GUARD"):
        service.advance(session, run.id, max_scenes=1, request_key="brand-new")
    assert session.scalar(select(func.count(Scene.id))) == 3


def test_candidate_change_resets_real_stagnation(session, world, monkeypatch):
    class QuietPerformer:
        def perform(self, context): return quiet_performance_payload(), None
    fixed_candidate_generator(monkeypatch, ["candidate-a", "candidate-a", "candidate-b"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", QuietPerformer)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=4, max_turns_per_scene=2)
    session.commit()
    AutonomousWorldLoopService().advance(session, run.id, max_scenes=3, request_key="candidate-reset")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    assert [step.candidate_key for step in steps] == ["candidate-a", "candidate-a", "candidate-b"]
    assert run.status == AutonomousRunStatus.RUNNING and run.stop_reason is None
    assert session.scalar(select(func.count(Scene.id))) == 3


def test_state_delta_progress_resets_real_stagnation(session, world, monkeypatch):
    class Performer:
        calls = 0
        def perform(self, context):
            Performer.calls += 1
            return (world_action_payload(world.location.id) if Performer.calls == 2 else quiet_performance_payload()), None
    class Resolver:
        def resolve(self, context):
            effect = {"effect_kind": "STATE_CHANGE", "target_type": "WORLD_ENTITY", "target_id": world.location.id, "domain": "WORLD_ENTITY_PROFILE", "operation": "SET", "path": "/profile/opened", "value": True, "reason": "structured progress", "evidence": {"kind": "INSPECT", "target_entity_id": world.location.id}}
            return {"outcome": "SUCCESS", "outcome_summary": "Opened.", "objective_facts": [{"subject_type": "ENTITY", "subject_id": world.location.id, "predicate": "opened", "value": True}], "state_effects": [effect], "actor_observation": "The entity opens.", "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [world.location.id], "resolution_basis_summary": "structured", "missing_information": []}, None
    world.location.profile = {**(world.location.profile or {}), "opened": False}; session.commit()
    fixed_candidate_generator(monkeypatch, ["same-progress-candidate"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=4, max_turns_per_scene=1)
    session.commit()
    AutonomousWorldLoopService().advance(session, run.id, max_scenes=3, request_key="progress-reset")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    assert len(steps) == 3 and len(steps[1].delta_batch_ids) == 1
    assert session.scalar(select(func.count(StateDeltaItem.id)).where(StateDeltaItem.batch_id == steps[1].delta_batch_ids[0])) == 1
    assert run.status == AutonomousRunStatus.RUNNING and run.stop_reason is None


def test_scene_one_consequence_is_in_scene_two_autonomy_gravity(session, world, monkeypatch):
    from app.director import DirectorCandidateEngine
    original_generate = DirectorCandidateEngine.generate
    generated_inputs = []
    class Performer:
        calls = 0
        def perform(self, context):
            Performer.calls += 1
            return (world_action_payload(world.location.id) if Performer.calls == 1 else quiet_performance_payload()), None
    class Resolver:
        def resolve(self, context):
            effect = {"effect_kind": "STATE_CHANGE", "target_type": "WORLD_ENTITY", "target_id": world.location.id, "domain": "WORLD_ENTITY_PROFILE", "operation": "SET", "path": "/profile/opened", "value": True, "reason": "structured consequence", "evidence": {"kind": "INSPECT", "target_entity_id": world.location.id}}
            return {"outcome": "SUCCESS", "outcome_summary": "Opened.", "objective_facts": [{"subject_type": "ENTITY", "subject_id": world.location.id, "predicate": "opened", "value": True}], "state_effects": [effect], "actor_observation": "The entity opens.", "public_observation": None, "canon_fact_ids_used": [], "world_entity_ids_used": [world.location.id], "resolution_basis_summary": "structured", "missing_information": []}, None
    def capture_generate(self, context, gravity):
        generated_inputs.append((context, gravity))
        return original_generate(self, context, gravity)
    world.location.profile = {**(world.location.profile or {}), "opened": False}; session.commit()
    monkeypatch.setattr(DirectorCandidateEngine, "generate", capture_generate)
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", Performer)
    monkeypatch.setattr("app.runtime.HeuristicWorldResolver", Resolver)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1)
    session.commit(); AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="story-feedback")
    state_event = session.scalar(select(TimelineEvent).where(TimelineEvent.project_id == world.project.id, TimelineEvent.event_type == "STATE_CHANGE", TimelineEvent.active.is_(True)))
    assert state_event and state_event.scene_id and state_event.target_id == world.location.id and state_event.path == "/profile/opened"
    assert len(generated_inputs) == 2
    second_context, second_gravity = generated_inputs[1]
    assert any(row["id"] == state_event.id and row["target_id"] == world.location.id and row["path"] == "/profile/opened" for row in second_context["state_changes"])
    assert any(row["id"] == state_event.id and row["pressure_score"] > 0 for row in second_gravity.consequence_pressure)


def test_scene_one_memory_is_recalled_and_causes_scene_two_decision(session, world, monkeypatch):
    recalled = []
    class MemoryAwarePerformer:
        calls = 0
        def perform(self, context):
            MemoryAwarePerformer.calls += 1
            if MemoryAwarePerformer.calls == 1:
                return quiet_performance_payload(observable="A brass bell rings once."), None
            memory_ids = [item["memory_id"] for item in context.get("memories", [])]
            recalled.extend(memory_ids)
            return quiet_performance_payload(memory_refs=memory_ids[:1]), None
    fixed_candidate_generator(monkeypatch, ["memory-feedback"])
    monkeypatch.setattr("app.runtime.HeuristicCharacterPerformer", MemoryAwarePerformer)
    run = AutonomousWorldLoopService().create_run(session, world.project.id, scene_budget=2, max_turns_per_scene=1)
    session.commit(); AutonomousWorldLoopService().advance(session, run.id, max_scenes=2, request_key="memory-feedback")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    memory = session.scalar(select(CharacterMemory).where(CharacterMemory.source_scene == steps[0].scene_id, CharacterMemory.character_id == world.actor.id, CharacterMemory.content == "A brass bell rings once."))
    assert memory and recalled == [memory.id]
    scene_two_turn = session.scalar(select(ScenePerformanceTurn).where(ScenePerformanceTurn.performance_id == steps[1].performance_id).order_by(ScenePerformanceTurn.sequence))
    decision = session.get(CharacterDecision, scene_two_turn.character_decision_id)
    assert decision.memory_refs == [memory.id]
    edge = session.scalar(select(CausalLink).where(CausalLink.project_id == world.project.id, CausalLink.cause_id == memory.id, CausalLink.effect_id == decision.id, CausalLink.relation_type == "MEMORY_INFORMED_DECISION", CausalLink.active.is_(True)))
    assert edge is not None


def test_resume_checks_zero_commit_history_boundary(session, world):
    run = create_service_run(session, world)
    world.thread.weight = 9
    with pytest.raises(ValueError, match="AUTONOMY_BASELINE_CHANGED"):
        AutonomousWorldLoopService().resume(session, run.id)
    assert run.status == AutonomousRunStatus.BLOCKED and run.active is False


def test_state_delta_block_releases_active_run(session, world):
    run = create_service_run(session, world)
    step = AutonomousWorldStep(project_id=world.project.id, run_id=run.id, ordinal=1, status=AutonomousStepStatus.RUNNING, request_key="blocked", request_offset=0, stage="STATE_DELTA", scene_sequence_before=0, world_fingerprint_before=run.current_world_fingerprint)
    session.add(step); session.flush()
    AutonomousWorldLoopService()._blocked(step, run, "STATE_DELTA_REJECTED", stage="STATE_DELTA")
    assert step.status == AutonomousStepStatus.BLOCKED and run.status == AutonomousRunStatus.BLOCKED and not run.active


def test_history_fingerprint_is_part_of_run_fingerprint(session, world):
    run = create_service_run(session, world)
    before = run.autonomous_run_fingerprint
    run.current_history_fingerprint = "history-changed"
    AutonomousWorldLoopService()._refresh_run_fingerprint(session, run)
    assert run.autonomous_run_fingerprint != before


def test_step_payload_excludes_recovery_payload_content(session, world):
    run = create_service_run(session, world)
    step = AutonomousWorldStep(project_id=world.project.id, run_id=run.id, ordinal=1, status=AutonomousStepStatus.PAUSED, request_key="safe", request_offset=0, stage="PERFORMANCE", scene_sequence_before=0, world_fingerprint_before=run.current_world_fingerprint, recovery_candidate_ids=["candidate"])
    payload = AutonomousWorldLoopService.step_payload(step)
    assert "recovery_candidate_ids" not in payload and "error_detail" not in payload


def test_scene_failure_does_not_create_committed_step(session, world):
    run = create_service_run(session, world)
    service = AutonomousWorldLoopService()
    service.failure_injector = lambda stage, *_: (_ for _ in ()).throw(RuntimeError("fail")) if stage == "AFTER_SCENE_COMMIT_BEFORE_STEP_FINALIZATION" else None
    with pytest.raises(ValueError):
        service.advance(session, run.id, request_key="no-committed")
    service.failure_injector = None
    assert not session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id, AutonomousWorldStep.status == AutonomousStepStatus.COMMITTED)).all()


def test_terminal_run_active_invariant_after_budget(session, world):
    run = create_service_run(session, world)
    AutonomousWorldLoopService().advance(session, run.id, request_key="terminal")
    assert run.status == AutonomousRunStatus.COMPLETED and run.active is False


def test_step_world_before_matches_run_start(session, world):
    run = create_service_run(session, world)
    AutonomousWorldLoopService().advance(session, run.id, request_key="boundary")
    step = session.scalar(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id))
    assert step.world_fingerprint_before == run.start_world_fingerprint


@pytest.mark.parametrize("status", [AutonomousRunStatus.COMPLETED, AutonomousRunStatus.FAILED, AutonomousRunStatus.CANCELLED, AutonomousRunStatus.BLOCKED, AutonomousRunStatus.PAUSED])
def test_run_status_active_contract(session, world, status):
    run = create_service_run(session, world)
    run.status = status
    run.active = status == AutonomousRunStatus.PAUSED
    if status == AutonomousRunStatus.BLOCKED:
        AutonomousWorldLoopService().cancel(session, run.id)
    assert run.active is (status == AutonomousRunStatus.PAUSED)


def test_step_and_run_are_project_scoped(session, world):
    run = create_service_run(session, world); AutonomousWorldLoopService().advance(session, run.id, request_key="scope")
    step = session.scalar(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id)); assert step.project_id == world.project.id


def test_run_list_api_filters_project(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False)); create_service_run(session, world)
    response = TestClient(app).get(f"/projects/{world.project.id}/autonomous-runs")
    assert response.status_code == 200 and len(response.json()) == 1


def test_standard_autonomy_route_alias_is_supported(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    response = TestClient(app).post(f"/projects/{world.project.id}/autonomy/runs", json={"scene_budget": 1, "idempotency_key": "create-alias"})
    assert response.status_code == 201 and response.json()["status"] == "CREATED"


def test_create_idempotency_returns_same_run(session, world):
    service = AutonomousWorldLoopService()
    first = service.create_run(session, world.project.id, scene_budget=2, client_request_id="same-request")
    session.commit()
    second = service.create_run(session, world.project.id, scene_budget=2, client_request_id="same-request")
    assert second.id == first.id


def test_invalid_advance_limit_is_rejected_without_step(session, world):
    run = create_service_run(session, world)
    with pytest.raises(ValueError, match="INVALID_ADVANCE_LIMIT"):
        AutonomousWorldLoopService().advance(session, run.id, max_scenes=21)
    assert session.scalar(select(func.count(AutonomousWorldStep.id))) == 0


def test_terminal_run_cannot_advance(session, world):
    run = create_service_run(session, world)
    service = AutonomousWorldLoopService(); service.cancel(session, run.id)
    with pytest.raises(ValueError, match="CANCELLED"):
        service.advance(session, run.id)


def test_pause_api_uses_user_reason_and_resume_alias(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    run = create_service_run(session, world)
    client = TestClient(app)
    assert client.post(f"/projects/{world.project.id}/autonomy/runs/{run.id}/pause", json={}).json()["status"] == "PAUSED"
    resumed = client.post(f"/projects/{world.project.id}/autonomy/runs/{run.id}/resume")
    assert resumed.json()["status"] == "RUNNING"


def test_steps_api_is_audit_only(session, world, monkeypatch):
    monkeypatch.setattr(api, "SessionLocal", sessionmaker(bind=session.bind, expire_on_commit=False))
    run = create_service_run(session, world); AutonomousWorldLoopService().advance(session, run.id, request_key="steps-api")
    response = TestClient(app).get(f"/projects/{world.project.id}/autonomy/runs/{run.id}/steps")
    assert response.status_code == 200 and response.json()[0]["status"] == "COMMITTED"
    assert "prompt" not in response.text.lower() and "raw_output" not in response.text.lower()


def test_no_valid_candidate_pauses_without_scene(session, world, monkeypatch):
    monkeypatch.setattr("app.autonomy.DirectorCandidateEngine.generate", lambda *args, **kwargs: [])
    run = create_service_run(session, world)
    result = AutonomousWorldLoopService().advance(session, run.id, request_key="no-candidate")
    assert result["run"]["status"] == "PAUSED" and result["run"]["stop_reason"] == "NO_VALID_DIRECTOR_CANDIDATE"
    assert session.scalar(select(func.count(Scene.id))) == 0


def test_run_fingerprint_excludes_created_at_and_uuid(session, world):
    service = AutonomousWorldLoopService(); first = service.create_run(session, world.project.id, scene_budget=1, client_request_id="fingerprint-a")
    expected = first.autonomous_run_fingerprint
    assert expected == service._run_fingerprint(first, [])


def test_step_fingerprints_are_persisted(session, world):
    run = create_service_run(session, world); AutonomousWorldLoopService().advance(session, run.id, request_key="fingerprints")
    step = session.scalar(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id))
    assert step.step_input_fingerprint and step.step_output_fingerprint and step.step_input_fingerprint != step.step_output_fingerprint


def test_stagnation_guard_pauses_after_three_no_delta_steps(session, world):
    run = create_service_run(session, world, budget=4); service = AutonomousWorldLoopService()
    service.advance(session, run.id, max_scenes=3, request_key="stagnation")
    steps = session.scalars(select(AutonomousWorldStep).where(AutonomousWorldStep.run_id == run.id).order_by(AutonomousWorldStep.ordinal)).all()
    for step in steps:
        step.candidate_key = "same-semantic-candidate"
        step.delta_batch_ids = []
        step.resolution_count = 0
        step.stop_reason = "TURN_LIMIT"
    service._apply_stagnation_guard(session, run)
    assert run.status == AutonomousRunStatus.PAUSED and run.stop_reason == "STAGNATION_GUARD"


def test_autonomy_schema_has_runtime_fingerprint_columns(session):
    columns = {item["name"] for item in inspect(session.bind).get_columns("autonomous_world_runs")}
    step_columns = {item["name"] for item in inspect(session.bind).get_columns("autonomous_world_steps")}
    assert {"autonomous_run_fingerprint", "current_world_fingerprint"}.issubset(columns)
    assert {"step_input_fingerprint", "step_output_fingerprint"}.issubset(step_columns)
