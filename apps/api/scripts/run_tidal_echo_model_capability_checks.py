"""Run serial real-provider capability checks in the isolated Tidal Echo workspace."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
API_ROOT = REPOSITORY_ROOT / "apps/api"
sys.path.insert(0, str(API_ROOT))


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def _fingerprint(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _cjk_characters(value: str) -> int:
    return len(re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", value))


class RecordedProvider:
    """Track every actual provider call and keep its output in the private run directory."""

    def __init__(self, provider, *, workspace: Path, project_id: str):
        self.provider = provider
        self.name = getattr(provider, "name", None)
        self.workspace = workspace
        self.project_id = project_id
        self.capability_id: str | None = None
        self.results: list[dict[str, Any]] = []
        self.messages_by_capability: dict[str, list[list[dict[str, str]]]] = {}

    @contextmanager
    def capability(self, capability_id: str):
        if self.capability_id is not None:
            raise RuntimeError("TIDAL_ECHO_CAPABILITY_NESTED_CALL")
        self.capability_id = capability_id
        self.results = []
        try:
            yield self
        finally:
            self.capability_id = None

    def generate(self, messages: list[dict[str, str]], model: str):
        if self.capability_id is None:
            raise RuntimeError("TIDAL_ECHO_CAPABILITY_ID_REQUIRED")
        self.messages_by_capability.setdefault(self.capability_id, []).append(messages)

        from app.ai.errors import ModelProviderError
        from app.ai.provider import classify_usage
        from app.tidal_echo_connection import (
            enforce_tidal_echo_output_limit,
            finish_capability_call,
            start_capability_call,
        )
        from app.character_mind import ContextBudgetController

        config = getattr(self.provider, "max_retries", 0)
        output_limit = enforce_tidal_echo_output_limit(self.provider)
        prompt_fingerprint = _fingerprint(messages)
        call = start_capability_call(
            self.workspace,
            project_id=self.project_id,
            capability_id=self.capability_id,
            provider=self.name or "openai_compatible",
            base_url=getattr(self.provider, "base_url", None),
            model=model,
            provider_retry_limit=int(config or 0),
            prompt_fingerprint=prompt_fingerprint,
            estimated_input_tokens=ContextBudgetController.estimate_tokens(messages),
            max_output_tokens=output_limit,
        )
        started = time.perf_counter()
        try:
            result = self.provider.generate(messages, model)
        except ModelProviderError as exc:
            elapsed_ms = exc.latency_ms
            if elapsed_ms is None:
                elapsed_ms = int((time.perf_counter() - started) * 1000)
            saved = finish_capability_call(
                self.workspace,
                project_id=self.project_id,
                call_id=call["call_id"],
                status="FAILED",
                provider_calls=exc.accounted_calls,
                usage=classify_usage(exc.usage, exc.accounted_calls),
                elapsed_ms=elapsed_ms,
                request_id=exc.request_id,
                failure_code=exc.code,
                upstream_status=exc.upstream_status,
                provider_error_code=exc.provider_error_code,
                provider_error_type=exc.provider_error_type,
                provider_error_message=exc.provider_error_message,
            )
            self.results.append(saved)
            raise

        saved = finish_capability_call(
            self.workspace,
            project_id=self.project_id,
            call_id=call["call_id"],
            status="SUCCEEDED",
            provider_calls=result.attempts,
            usage=classify_usage(result.usage, result.attempts),
            elapsed_ms=result.latency_ms,
            request_id=result.request_id,
            response_text=result.content,
            reported_model=getattr(result, "reported_model", None),
        )
        self.results.append(saved)
        return result


def _record_result(workspace: Path, project_id: str, capability_id: str, status: str, **verification: Any) -> None:
    from app.tidal_echo_connection import record_capability_result

    record_capability_result(
        workspace,
        project_id=project_id,
        capability_id=capability_id,
        status=status,
        verification=verification,
    )


def _completed_capability(workspace: Path, capability_id: str) -> dict[str, Any] | None:
    ledger_path = workspace / "provider-call-ledger.json"
    if not ledger_path.exists():
        return None
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    matches = [
        item for item in ledger.get("capability_results", [])
        if item.get("capability_id") == capability_id
    ]
    return matches[-1] if matches else None


def _next_capability_attempt(workspace: Path, capability_id: str) -> int:
    ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    return 1 + sum(
        call.get("capability_id") == capability_id
        for call in ledger.get("capability_calls", [])
    )


def _save_source_route(workspace: Path, source_project_id: str):
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import sessionmaker

    from app.models import ProjectModelConfig, ProjectProviderCredential, ProviderCredentialPurpose

    database_path = workspace / "tidal-echo.sqlite"
    source_engine = create_engine("sqlite:///" + database_path.as_posix())
    source_session = sessionmaker(bind=source_engine, expire_on_commit=False)()
    try:
        config = source_session.scalar(
            select(ProjectModelConfig).where(ProjectModelConfig.project_id == source_project_id)
        )
        credential = source_session.scalar(
            select(ProjectProviderCredential).where(
                ProjectProviderCredential.project_id == source_project_id,
                ProjectProviderCredential.purpose == ProviderCredentialPurpose.GENERATION,
            )
        )
        if not config or config.provider != "openai_compatible" or not credential:
            raise ValueError("TIDAL_ECHO_MODEL_ROUTE_NOT_READY")
        route = {
            "provider": config.provider,
            "base_url": config.base_url,
            "model": config.shared_model or config.writer_model,
            "credential_ciphertext": credential.secret_ciphertext,
            "credential_fingerprint": credential.secret_fingerprint,
            "credential_hint": credential.secret_hint,
            "request_timeout_seconds": config.request_timeout_seconds,
            "rate_limit_per_minute": config.rate_limit_per_minute,
        }
    finally:
        source_session.close()
        source_engine.dispose()
    return route


def _prepare_writer_fixture(workspace: Path, source_project_id: str):
    from datetime import datetime, timezone
    from sqlalchemy import create_engine, select
    from sqlalchemy import event
    from sqlalchemy.orm import sessionmaker

    from app.db import Base
    from app.literary_experiment_runner import task_cast_and_location
    from app.models import (
        Character,
        Chapter,
        Project,
        ProjectModelConfig,
        ProjectProviderCredential,
        ProjectWorldSnapshotHead,
        ProviderCredentialPurpose,
        StoryPlanStatus,
        CharacterDecision,
        SceneExecutionBinding,
        ScenePerformance,
        ScenePerformanceTurn,
        SceneProposal,
        Scene,
        SceneStateCheckpoint,
        SnapshotType,
        WorldEntity,
        WorldSnapshot,
    )
    from app.narrative_structure import NarrativeStructureService

    route = _save_source_route(workspace, source_project_id)
    database_path = workspace / "capability-checks.sqlite"
    database_url = "sqlite:///" + database_path.as_posix()
    environment = os.environ.copy()
    environment.update({
        "DATABASE_URL": database_url,
        "AI_PROVIDER": "disabled",
        "AI_API_KEY": "",
        "AI_EMBEDDING_PROVIDER": "disabled",
        "AI_EMBEDDING_API_KEY": "",
    })
    environment.pop("AI_CREDENTIAL_MASTER_KEY", None)
    environment["PYTHONPATH"] = str(API_ROOT)
    subprocess.run(
        [sys.executable, "-m", "app.local_db"],
        cwd=REPOSITORY_ROOT,
        env=environment,
        check=True,
        capture_output=True,
        text=True,
    )

    engine = create_engine(database_url, connect_args={"check_same_thread": False})
    @event.listens_for(engine, "connect")
    def register_sqlite_now(connection, _record):
        connection.create_function(
            "now",
            0,
            lambda: datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
        )
    Session = sessionmaker(bind=engine, expire_on_commit=False)
    session = Session()
    character_names, location_name = ["林遥", "方岑"], "旧港务档案馆"
    project = Project(
        name="《潮汐回声》Writer 与 Critic 能力验收夹具",
        story_seed="隔离能力验收夹具，不属于《潮汐回声》正式章节。林遥和方岑在旧港务档案馆核对一段潮位记录。",
        target_chapter_words=3200,
        min_chapter_words=2700,
        max_chapter_words=3600,
        autonomy_settings={"quality_gate": {"require_critic": True}},
    )
    session.add(project)
    session.flush()
    location = WorldEntity(
        project_id=project.id,
        entity_type="LOCATION",
        name=location_name,
        profile={"role": "synthetic model capability fixture"},
    )
    session.add(location)
    session.flush()
    characters = [
        Character(
            project_id=project.id,
            name=character_names[0],
            goals={"current": "检查档案室记录仪的三次校准读数"},
            current_state={"location_id": location.id},
            voice_profile={"rhythm": "简洁，先陈述证据再下结论"},
        ),
        Character(
            project_id=project.id,
            name=character_names[1],
            goals={"current": "避免未经核实的记录外传"},
            current_state={"location_id": location.id},
            voice_profile={"rhythm": "谨慎，倾向追问证据来源"},
        ),
    ]
    session.add_all(characters)
    session.flush()
    proposal = SceneProposal(
        project_id=project.id,
        context_fingerprint="tidal-capability-proposal-v1",
        proposal_type="CONTINUE_THREAD",
        participants=[character.id for character in characters],
        scene_goal="两名工作人员共同核实记录仪的原始校准数据",
        character_motivations={character.id: character.goals for character in characters},
        entry_state={},
        expected_progress={"observable_action": "方岑把原始读数放到桌面上"},
        allowed_reveals=[],
        forbidden_reveals=[],
        required_canon=[],
        possible_outcomes=[],
        new_entity_requests=[],
        risk_flags=[],
        director_reasoning_summary="隔离 Writer/Critic 能力验收夹具",
        status="EXECUTED",
    )
    session.add(proposal)
    session.flush()
    action_specs = [
        (characters[0], "OBSERVE", "核对三份潮位读数", "她先确认记录时间和传感器编号，再比较数值。", "林遥不在未确认仪器编号前讨论原因。", None, "林遥核对仪器编号和记录时间"),
        (characters[1], "ACT", "把原始纸带与复印件并排放到桌面", "方岑要求分开检查原件、复印件和迁移目录。", "他拒绝把目录里的日期直接称为生成时间。", characters[0].id, "方岑把原始纸带与迁移复印件并排放置"),
        (characters[0], "INVESTIGATE", "用校准尺逐项比对纸带的刻度间隔", "林遥对照三次读数和两种时钟来源。", "第三次读数偏高，但误差来源还不确定。", None, "两人逐项比较三次潮位读数"),
        (characters[1], "ASK", "追问林遥准备如何记录未确定的误差", "方岑询问她会不会把暂定差异写成设备故障。", "他坚持将观察事实与推断分开存档。", characters[0].id, "方岑指出目录时间不等同于信号生成时间"),
        (characters[0], "ACT", "在记录表上把来源、时点和结论拆成三栏", "林遥把观测值、设备时间和迁移时间分别登记。", "她暂不填写原因栏，并签下自己的复核时间。", None, "林遥把观测值、时间来源和推断分栏登记"),
        (characters[1], "ACT", "签署副本移交记录并把原件放回封套", "方岑同意提供校验副本，同时保留原件保管链。", "他在移交记录上注明尚有一处时间来源未核。", characters[0].id, "方岑签署副本移交记录并保管原件"),
    ]
    turn_rows = []
    for sequence, (actor, decision_type, intent, action, summary, recipient_id, beat_ref) in enumerate(action_specs, 1):
        decision = CharacterDecision(
            project_id=project.id,
            scene_proposal_id=proposal.id,
            character_id=actor.id,
            context_fingerprint=f"tidal-capability-context-{sequence:02d}",
            decision_type=decision_type,
            intent=intent,
            chosen_action=action,
            motivation=summary,
            goal_refs=[],
            knowledge_used=[],
            memory_refs=[],
            ability_refs=[],
            inventory_refs=[],
            relationship_factors={},
            uncertainties=["记录原因未确认"],
            refused_options=[],
            decision_summary=summary,
            status="VALID",
        )
        session.add(decision)
        session.flush()
        turn = ScenePerformanceTurn(
            project_id=project.id,
            performance_id="pending",
            sequence=sequence,
            actor_character_id=actor.id,
            actor_context_fingerprint=f"tidal-capability-context-{sequence:02d}",
            character_decision_id=decision.id,
            action_visibility="PUBLIC",
            observable_action=action,
            spoken_content=intent if sequence % 2 == 0 else None,
            recipient_character_ids=[recipient_id] if recipient_id else [],
            requires_world_resolution=False,
            world_resolution_request=None,
            scene_beat_refs=[beat_ref],
            validation_result={},
        )
        turn_rows.append(turn)
    scene = Scene(
        project_id=project.id,
        sequence=1,
        world_time=datetime(2062, 9, 17, 8, 0),
        location=location_name,
        participants=[character.id for character in characters],
        intent="核对档案室记录仪上的校准差异",
        facts=[
            {"subject": "instrument-12", "predicate": "reading-1", "value": "4.81"},
            {"subject": "instrument-12", "predicate": "reading-2", "value": "4.83"},
            {"subject": "instrument-12", "predicate": "reading-3", "value": "5.02"},
            {"subject": "archive-tape", "predicate": "source", "value": "纸带原件与迁移副本"},
            {"subject": characters[0].id, "predicate": "recording_decision", "value": "把数值、时点和推断分栏登记"},
            {"subject": characters[1].id, "predicate": "custody_decision", "value": "原件留馆，提供有移交记录的副本"},
        ],
        result={"outcome": "读数差异被确认，成因尚未确认，原件与副本保管链均已登记"},
        summary="林遥和方岑在旧港务档案馆逐项核对记录仪纸带、三次潮位读数和设备时钟。" + "两人完成来源登记后仍未给出读数偏差的原因。",
        story_threads=[],
        status="OCCURRED",
        history_status="ACTIVE",
    )
    session.add(scene)
    session.flush()
    from app.versioning import WorldSnapshotBuilder
    pre_snapshot = WorldSnapshotBuilder().create(session, project.id, SnapshotType.PRE_SCENE_STATE)
    post_snapshot = WorldSnapshotBuilder().create(session, project.id, SnapshotType.POST_SCENE_STATE)
    performance = ScenePerformance(
        project_id=project.id,
        scene_proposal_id=proposal.id,
        take_number=1,
        proposal_context_fingerprint=proposal.context_fingerprint,
        mode="HEURISTIC",
        status="COMPLETED",
        participant_order=[character.id for character in characters],
        active_participant_ids=[character.id for character in characters],
        max_turns=len(turn_rows),
        turn_count=len(turn_rows),
    )
    session.add(performance)
    session.flush()
    for turn in turn_rows:
        turn.performance_id = performance.id
        session.add(turn)
    session.add(SceneExecutionBinding(
        project_id=project.id,
        scene_id=scene.id,
        performance_id=performance.id,
        active=True,
    ))
    session.add(SceneStateCheckpoint(
        project_id=project.id,
        scene_id=scene.id,
        sequence=1,
        pre_snapshot_id=pre_snapshot.id,
        post_snapshot_id=post_snapshot.id,
        current_scene_id=scene.id,
        capture_protocol_version=3,
        version=1,
        active=True,
        origin="NORMAL_COMMIT",
        pre_state_fingerprint=pre_snapshot.state_fingerprint,
        post_state_fingerprint=post_snapshot.state_fingerprint,
        checkpoint_fingerprint=_fingerprint((pre_snapshot.state_fingerprint, post_snapshot.state_fingerprint)),
    ))
    session.flush()
    NarrativeStructureService().sync(session, project.id)
    from app.planning import persist_plan
    plan = persist_plan(
        session,
        project,
        {
            "framing": {
                "target_chapters": 1,
                "target_words_per_chapter": 3200,
                "pov": "THIRD_PERSON_LIMITED",
                "genre": "科幻悬疑能力验收",
            },
            "premise": "隔离Writer验收：林遥和方岑在旧港务档案馆核对三份潮位读数与原始纸带。",
            "style_guide": {"tone": "具体、克制，依据场景中的已记录动作展开"},
            "anti_ai_rules": {},
            "chapters": [{
                "number": 1,
                "volume_number": 1,
                "arc_number": 1,
                "title": "档案室读数复核（能力验收夹具）",
                "summary": "林遥和方岑逐项核对记录仪纸带，分辨读数、设备时间和迁移时间。",
                "pov_mode": "THIRD_PERSON_LIMITED",
                "pov_character_ref": characters[0].id,
                "cast_refs": [character.id for character in characters],
                "location": location_name,
                "time_anchor": "2062-09-17 08:00",
                "objective": "完成三次读数和纸带来源复核，保留暂时无法解释的偏差。",
                "conflict": "林遥希望尽快形成技术判断，方岑要求原件、复印件和目录分别校验。",
                "start_state": {"readings": ["4.81", "4.83", "5.02"], "source": "未核"},
                "end_state": {"readings": "记录完成", "cause": "未知", "archive_custody": "已登记"},
                "scene_beats": [
                    "林遥核对仪器编号和记录时间",
                    "方岑把原始纸带与迁移复印件并排放置",
                    "两人逐项比较三次潮位读数",
                    "方岑指出目录时间不等同于信号生成时间",
                    "林遥把观测值、时间来源和推断分栏登记",
                    "方岑签署副本移交记录并保管原件",
                ],
                "must_events": [],
                "forbidden_events": [],
                "allowed_reveals": [],
                "forbidden_reveals": ["不得在没有证据时断言读数偏差的原因"],
                "foreshadow_create": [],
                "foreshadow_payoff": [],
                "character_changes": ["林遥愿意把暂时无法解释的误差明确留空"],
                "consequences": ["异常保留为待复核事项，不触发公开警报"],
                "target_words": 3100,
                "pace": "MEDIUM",
                "status": "READY",
                "locked": True,
            }],
        },
        provider="human-authored-capability-fixture",
        model="none",
        request_id="tidal-echo-writer-capability-plan-v1",
        report={"capability_fixture": True},
        archive_latest=False,
    )
    plan.status = StoryPlanStatus.APPROVED
    session.commit()

    source_engine = create_engine("sqlite:///" + (workspace / "tidal-echo.sqlite").as_posix())
    source_session = sessionmaker(bind=source_engine, expire_on_commit=False)()
    try:
        source_config = source_session.scalar(
            select(ProjectModelConfig).where(ProjectModelConfig.project_id == source_project_id)
        )
        source_credential = source_session.scalar(
            select(ProjectProviderCredential).where(
                ProjectProviderCredential.project_id == source_project_id,
                ProjectProviderCredential.purpose == ProviderCredentialPurpose.GENERATION,
            )
        )
        test_config = ProjectModelConfig(
            project_id=project.id,
            provider=route["provider"],
            base_url=route["base_url"],
            single_model_mode=True,
            shared_model=route["model"],
            character_model=route["model"],
            world_model=route["model"],
            director_model=route["model"],
            repair_model=route["model"],
            writer_model=route["model"],
            critic_model=route["model"],
            auto_failover=False,
            max_repair_attempts=0,
            request_timeout_seconds=route["request_timeout_seconds"],
            max_retries=1,
            rate_limit_per_minute=route["rate_limit_per_minute"],
            embedding_enabled=False,
            embedding_use_main_connection=True,
            embedding_provider="disabled",
        )
        session.add(test_config)
        session.add(ProjectProviderCredential(
            project_id=project.id,
            purpose=ProviderCredentialPurpose.GENERATION,
            secret_ciphertext=source_credential.secret_ciphertext,
            secret_fingerprint=source_credential.secret_fingerprint,
            secret_hint=source_credential.secret_hint,
        ))
    finally:
        source_session.close()
        source_engine.dispose()
    session.commit()
    chapter = session.scalar(
        select(Chapter).where(Chapter.project_id == project.id, Chapter.active.is_(True))
    )
    if not chapter:
        session.close()
        engine.dispose()
        raise ValueError("TIDAL_ECHO_CAPABILITY_WRITER_FIXTURE_INVALID")
    return session, engine, project, characters[0], characters[1], chapter


def _prepare_workspace(workspace: Path) -> tuple[Path, dict[str, Any]]:
    workspace = workspace.resolve()
    summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
    os.environ["DATABASE_URL"] = "sqlite:///" + (workspace / "tidal-echo.sqlite").as_posix()
    os.environ["AI_PROVIDER"] = "disabled"
    os.environ["AI_API_KEY"] = ""
    os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
    os.environ["AI_EMBEDDING_API_KEY"] = ""
    os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
    from app.settings import Settings, get_settings

    Settings.model_config["env_file"] = str(workspace / ".env")
    get_settings.cache_clear()
    os.chdir(workspace)
    return workspace, summary


def run_checks(workspace: Path) -> list[dict[str, Any]]:
    workspace, summary = _prepare_workspace(workspace)
    project_id = summary["project_id"]

    from app.settings import get_settings
    from app.ai.factory import get_model_provider
    from app.ai.errors import ModelProviderError
    from app.ai.provider import classify_usage
    from app.db import SessionLocal
    from app.model_router import ModelRouter, ProviderCredentialResolver
    from app.models import Chapter, Project, ProjectModelConfig
    from app.quality import QualityDomainError, QualityGateService
    from app.tidal_echo_connection import record_capability_result
    from app.writer import (
        WriterProjectionService,
    )
    from sqlalchemy import func, select

    settings = get_settings()
    main_db = SessionLocal()
    route = ModelRouter().resolve(main_db, project_id, settings, "WRITER")
    novel_project = main_db.get(Project, project_id)
    chapters_created = 0
    if novel_project:
        chapters_created = main_db.scalar(select(func.count(Chapter.id)).where(
            Chapter.project_id == project_id,
            Chapter.active.is_(True),
        )) or 0
    novel_project_seed_present = bool(novel_project and novel_project.story_seed)
    config = main_db.scalar(
        select(ProjectModelConfig).where(ProjectModelConfig.project_id == project_id)
    )
    key = ProviderCredentialResolver().generation_key(main_db, project_id, settings)
    if not key:
        main_db.close()
        raise ValueError("TIDAL_ECHO_GENERATION_CREDENTIAL_REQUIRED")
    provider = get_model_provider(
        settings,
        route.provider,
        route.base_url,
        key,
        timeout_seconds=config.request_timeout_seconds,
        max_retries=config.max_retries,
        rate_limit_per_minute=config.rate_limit_per_minute,
        include_sampling=True,
        max_tokens=None,
    )
    recorder = RecordedProvider(provider, workspace=workspace, project_id=project_id)
    results: list[dict[str, Any]] = []

    plain_id = "plain-chinese"
    previous = _completed_capability(workspace, plain_id)
    if previous and previous["status"] == "PASSED":
        results.append({"capability_id": plain_id, "status": previous["status"], **previous["verification"], "reused_checkpoint": True})
    else:
        with recorder.capability(plain_id):
            plain = recorder.generate(
                [
                    {"role": "system", "content": "用自然、准确的简体中文作答。"},
                    {"role": "user", "content": "写两句话，描述海上气象站发现潮位传感器出现异常。不要引入已经确认的原因。"},
                ],
                route.model,
            )
        plain_valid = bool(plain.content.strip()) and _cjk_characters(plain.content) >= 12
        verification = {"cjk_characters": _cjk_characters(plain.content), "reported_model": plain.reported_model}
        _record_result(workspace, project_id, plain_id, "PASSED" if plain_valid else "FAILED", **verification)
        results.append({"capability_id": plain_id, "status": "PASSED" if plain_valid else "FAILED", "characters": len(plain.content), **verification})

    long_id = "long-chinese-generation"
    previous = _completed_capability(workspace, long_id)
    if previous and previous["status"] in {"PASSED", "FAILED"}:
        cjk_characters = int(previous["verification"].get("cjk_characters") or 0)
        long_status = "PASSED" if cjk_characters >= 1500 else "FAILED"
        verification = {
            **previous["verification"],
            "target_cjk_characters": 1800,
            "minimum_acceptance_cjk_characters": 1500,
            "meets_length_acceptance": long_status == "PASSED",
        }
        if previous["status"] != long_status or previous["verification"] != verification:
            _record_result(workspace, project_id, long_id, long_status, **verification)
        results.append({"capability_id": long_id, "status": long_status, **verification, "reused_checkpoint": True})
    else:
        with recorder.capability(long_id):
            long_result = recorder.generate(
                [
                    {"role": "system", "content": "写原创简体中文小说场景，语言自然，细节具体。不要引用或仿写已知作品。"},
                    {"role": "user", "content": "写一段发生在海上气象站的完整调查场景，约1800个中文字符。工程师林遥核对三次互相矛盾的潮位传感器读数。守馆人方岑要求先保留原始记录。两人因是否公开尚未核实的数据发生分歧，最终决定一起复核校准日志。只写场景，不加标题或解释。"},
                ],
                route.model,
            )
        long_cjk = _cjk_characters(long_result.content)
        long_valid = long_cjk >= 1500
        verification = {
            "cjk_characters": long_cjk,
            "target_cjk_characters": 1800,
            "minimum_acceptance_cjk_characters": 1500,
            "meets_length_acceptance": long_valid,
            "reported_model": long_result.reported_model,
        }
        _record_result(workspace, project_id, long_id, "PASSED" if long_valid else "FAILED", **verification)
        results.append({"capability_id": long_id, "status": "PASSED" if long_valid else "FAILED", "characters": len(long_result.content), **verification})

    context_id = "long-context-recall"
    context_rows = [
        f"档案编号{index:03d}：站区记录编号为{index:03d}，值班人按时完成例行检查，仪表状态记录为稳定。"
        for index in range(1, 161)
    ]
    context_rows.append("第161条追加记录：只在第三次复核后写下的潮位校准短语是‘七号灯向北’。")
    context_text = "\n".join(context_rows)
    previous = _completed_capability(workspace, context_id)
    if previous and previous["status"] == "PASSED":
        results.append({"capability_id": context_id, "status": previous["status"], **previous["verification"], "reused_checkpoint": True})
    else:
        with recorder.capability(context_id):
            context_result = recorder.generate(
                [
                    {"role": "system", "content": "只依据用户提供的档案内容回答。未提供的信息回答‘未提供’。"},
                    {"role": "user", "content": f"请只返回JSON对象，字段为 final_marker。\n档案内容如下：\n{context_text}\n问题：第161条追加记录中的校准短语是什么？"},
                ],
                route.model,
            )
        try:
            context_json = json.loads(context_result.content)
            context_valid = context_json.get("final_marker") == "七号灯向北"
            context_parsed = True
        except (json.JSONDecodeError, AttributeError):
            context_valid = "七号灯向北" in context_result.content
            context_parsed = False
        verification = {"input_characters": len(context_text), "json_parsed": context_parsed, "marker_found": context_valid, "reported_model": context_result.reported_model}
        _record_result(workspace, project_id, context_id, "PASSED" if context_valid else "FAILED", **verification)
        results.append({"capability_id": context_id, "status": "PASSED" if context_valid else "FAILED", **verification})

    structured_id = "writer-output-json-contract"
    schema_prompt = (
        "按 Narrative World Engine Writer JSON 协议返回且只返回一个 JSON 对象。"
        "必须有 chapter_title、prose、scene_coverage、source_refs、pov_character_id 字段。"
        "source_refs 的元素必须有 source_type 和 source_id。"
        "章节任务：写林遥在气象站发现第三次潮位读数与前两次相矛盾，并让她谨慎地保留原始记录。"
        "POV 角色 ID 是 capability-character-01，场景 ID 是 capability-scene-01。"
    )
    previous = _completed_capability(workspace, structured_id)
    if previous and previous["status"] == "PASSED":
        results.append({"capability_id": structured_id, "status": previous["status"], **previous["verification"], "reused_checkpoint": True})
    else:
        with recorder.capability(structured_id):
            structured = recorder.generate(
                [
                    {"role": "system", "content": "遵循精确 JSON 契约，不输出 Markdown 围栏或其他文字。"},
                    {"role": "user", "content": schema_prompt},
                ],
                route.model,
            )
        try:
            parsed_payload = WriterProjectionService._parse(structured.content)
            contract_valid = bool(parsed_payload.get("prose")) and parsed_payload.get("pov_character_id") == "capability-character-01"
            parse_error = None
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            parsed_payload = {}
            contract_valid = False
            parse_error = str(exc)[:160]
        verification = {"json_parsed": bool(parsed_payload), "contract_valid": contract_valid, "parse_error": parse_error, "prose_characters": len(parsed_payload.get("prose", "")) if parsed_payload else 0, "reported_model": structured.reported_model}
        _record_result(workspace, project_id, structured_id, "PASSED" if contract_valid else "FAILED", **verification)
        results.append({"capability_id": structured_id, "status": "PASSED" if contract_valid else "FAILED", **verification})

    main_db.close()
    test_db, test_engine, test_project, protagonist, other_character, chapter = _prepare_writer_fixture(workspace, project_id)
    test_settings = Settings(_env_file=workspace / ".env")
    test_route = ModelRouter().resolve(test_db, test_project.id, test_settings, "WRITER")
    test_provider = get_model_provider(
        test_settings,
        test_route.provider,
        test_route.base_url,
        ProviderCredentialResolver().generation_key(test_db, test_project.id, test_settings),
        timeout_seconds=120,
        max_retries=1,
        include_sampling=True,
        max_tokens=None,
    )
    writer_recorder = RecordedProvider(test_provider, workspace=workspace, project_id=project_id)
    writer_id = "writer-service-projection"
    writer_attempt = _next_capability_attempt(workspace, writer_id)
    with writer_recorder.capability(writer_id):
        writer_draft = WriterProjectionService().render(
            test_db,
            chapter.id,
            {
                "pov_mode": "THIRD_PERSON_LIMITED",
                "pov_character_id": protagonist.id,
                "target_words": 3200,
                "min_words": 2700,
                "max_words": 3600,
                "client_request_id": f"tidal-echo-capability-writer-{writer_attempt:03d}",
            },
            provider=writer_recorder,
            model=test_route.model,
            settings=test_settings,
        )
    test_db.commit()
    writer_status = getattr(writer_draft.status, "value", writer_draft.status)
    writer_cjk_characters = _cjk_characters(writer_draft.content or "")
    writer_json_valid = writer_status in {"VALIDATED", "ADOPTED"} and 2500 <= writer_cjk_characters <= 3500
    prompt_parts = []
    for messages in writer_recorder.messages_by_capability.get(writer_id, []):
        for message in messages:
            content = message.get("content", "")
            try:
                prompt_parts.append(json.dumps(json.loads(content), ensure_ascii=False))
            except (json.JSONDecodeError, TypeError):
                prompt_parts.append(content)
    prompt_text = "\n".join(prompt_parts)
    writer_id_present = protagonist.name in prompt_text
    other_id_present = other_character.name in prompt_text
    writer_verification = {
        "draft_status": writer_status,
        "writer_schema_validation_passed": writer_json_valid,
        "pov_mode": getattr(writer_draft.pov_mode, "value", writer_draft.pov_mode),
        "protagonist_context_present": writer_id_present,
        "supporting_character_context_present": other_id_present,
        "word_count": writer_draft.word_count,
        "chinese_character_count": writer_cjk_characters,
        "chinese_character_range_passed": 2500 <= writer_cjk_characters <= 3500,
        "content_sha256": writer_draft.content_fingerprint,
        "prompt_fingerprint": writer_draft.prompt_fingerprint,
        "model": writer_draft.model,
    }
    _record_result(workspace, project_id, writer_id, "PASSED" if writer_json_valid else "FAILED", **writer_verification)
    results.append({"capability_id": writer_id, "status": "PASSED" if writer_json_valid else "FAILED", **writer_verification})

    critic_id = "critic-service-assessment"
    if not writer_json_valid:
        test_db.rollback()
        critic_verification = {
            "assessment_status": "NOT_VERIFIED",
            "reason_code": "WRITER_DRAFT_NOT_VALIDATED",
            "writer_draft_status": writer_status,
        }
        _record_result(workspace, project_id, critic_id, "NOT_VERIFIED", **critic_verification)
        results.append({"capability_id": critic_id, "status": "NOT_VERIFIED", **critic_verification})
    else:
        critic_attempt = _next_capability_attempt(workspace, critic_id)
        try:
            with writer_recorder.capability(critic_id):
                assessment = QualityGateService().assess(
                    test_db,
                    chapter.id,
                    {"client_request_id": f"tidal-echo-capability-critic-{critic_attempt:03d}"},
                    provider=writer_recorder,
                    model=test_route.model,
                    settings=test_settings,
                    draft=writer_draft,
                    require_current=False,
                )
            test_db.commit()
            assessment_status = getattr(assessment.status, "value", assessment.status)
            critic_report = assessment.critic_report or {}
            critic_passed = bool(critic_report) and assessment_status not in {"FAILED", "CRITIC_FAILED"}
            critic_verification = {
                "assessment_status": assessment_status,
                "critic_report_present": bool(critic_report),
                "critic_report_protocol": critic_report.get("protocol"),
                "finding_count": len(critic_report.get("findings", [])) if isinstance(critic_report.get("findings"), list) else None,
                "overall_score_is_auxiliary": assessment.overall_score is not None,
                "model": assessment.critic_model,
            }
            _record_result(workspace, project_id, critic_id, "PASSED" if critic_passed else "FAILED", **critic_verification)
            results.append({"capability_id": critic_id, "status": "PASSED" if critic_passed else "FAILED", **critic_verification})
        except QualityDomainError as exc:
            test_db.rollback()
            critic_verification = {
                "assessment_status": "FAILED",
                "reason_code": exc.code,
                "writer_draft_status": writer_status,
            }
            _record_result(workspace, project_id, critic_id, "FAILED", **critic_verification)
            results.append({"capability_id": critic_id, "status": "FAILED", **critic_verification})

    test_db.close()
    test_engine.dispose()
    saved_ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    real_model_calls = sum(
        int(call.get("provider_calls") or 0)
        for call in [*saved_ledger.get("attempts", []), *saved_ledger.get("capability_calls", [])]
    )
    report = {
        "generated_at": datetime.now().astimezone().isoformat(),
        "workspace": str(workspace),
        "novel_project_id": project_id,
        "novel_project_seed_present": novel_project_seed_present,
        "chapters_created_in_novel_project": chapters_created,
        "provider": route.provider,
        "base_url": route.base_url,
        "model": route.model,
        "provider_retry_limit_for_capability_calls": 1,
        "max_output_tokens": None,
        "results": results,
        "real_model_calls": real_model_calls,
    }
    report_path = workspace / "capability-checks" / "phase-2-model-capability-report.json"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (workspace / "workspace-summary.json").write_text(
        json.dumps({**summary, "chapters_created": chapters_created, "capability_report": str(report_path)}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return report


def retry_failed_long_generation(workspace: Path) -> dict[str, Any]:
    """Retry only the failed raw-generation check using a longer request."""
    workspace, summary = _prepare_workspace(workspace)
    project_id = summary["project_id"]
    capability_id = "long-chinese-generation"
    previous = _completed_capability(workspace, capability_id)
    if not previous or previous.get("status") != "FAILED":
        raise ValueError("TIDAL_ECHO_LONG_GENERATION_RETRY_NOT_REQUIRED")

    from sqlalchemy import func, select

    from app.ai.factory import get_model_provider
    from app.db import SessionLocal
    from app.model_router import ModelRouter, ProviderCredentialResolver
    from app.models import Chapter, Project, ProjectModelConfig
    from app.settings import get_settings

    settings = get_settings()
    with SessionLocal() as db:
        project = db.get(Project, project_id)
        if not project:
            raise ValueError("TIDAL_ECHO_PROJECT_NOT_FOUND")
        route = ModelRouter().resolve(db, project_id, settings, "WRITER")
        config = db.scalar(
            select(ProjectModelConfig).where(
                ProjectModelConfig.project_id == project_id,
            )
        )
        key = ProviderCredentialResolver().generation_key(
            db,
            project_id,
            settings,
        )
        if not key:
            raise ValueError("TIDAL_ECHO_GENERATION_CREDENTIAL_REQUIRED")
        chapters_created = db.scalar(
            select(func.count(Chapter.id)).where(
                Chapter.project_id == project_id,
                Chapter.active.is_(True),
            )
        ) or 0
        novel_project_seed_present = bool(project.story_seed)

    provider = get_model_provider(
        settings,
        route.provider,
        route.base_url,
        key,
        timeout_seconds=config.request_timeout_seconds,
        max_retries=config.max_retries,
        rate_limit_per_minute=config.rate_limit_per_minute,
        include_sampling=True,
        max_tokens=None,
    )
    recorder = RecordedProvider(
        provider,
        workspace=workspace,
        project_id=project_id,
    )
    with recorder.capability(capability_id):
        result = recorder.generate(
            [
                {
                    "role": "system",
                    "content": "写原创简体中文小说调查场景，语言自然，细节具体。不要引用或仿写已知作品。",
                },
                {
                    "role": "user",
                    "content": (
                        "写一段发生在海上气象站的完整调查场景，正文约2400个中文字符，"
                        "不少于1800个汉字。工程师林遥核对三次互相矛盾的潮位传感器读数。"
                        "守馆人方岑要求先保留原始记录。两人因是否公开尚未核实的数据发生分歧，"
                        "之后一起复核校准日志，并明确标出仍无法确认的部分。"
                        "只写场景，不加标题或解释。"
                    ),
                },
            ],
            route.model,
        )

    cjk_characters = _cjk_characters(result.content)
    passed = cjk_characters >= 1500
    verification = {
        "cjk_characters": cjk_characters,
        "target_cjk_characters": 2400,
        "minimum_acceptance_cjk_characters": 1500,
        "meets_length_acceptance": passed,
        "reported_model": result.reported_model,
        "prompt_version": "long-chinese-generation-v2",
    }
    status = "PASSED" if passed else "FAILED"
    _record_result(
        workspace,
        project_id,
        capability_id,
        status,
        **verification,
    )

    report_path = workspace / "capability-checks" / "phase-2-model-capability-report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    results = list(report.get("results") or [])
    replacement = {
        "capability_id": capability_id,
        "status": status,
        "characters": len(result.content),
        **verification,
    }
    for index, item in enumerate(results):
        if item.get("capability_id") == capability_id:
            results[index] = replacement
            break
    else:
        results.append(replacement)
    ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    calls = [*(ledger.get("attempts") or []), *(ledger.get("capability_calls") or [])]
    report.update({
        "generated_at": datetime.now().astimezone().isoformat(),
        "provider": route.provider,
        "base_url": route.base_url,
        "model": route.model,
        "novel_project_seed_present": novel_project_seed_present,
        "chapters_created_in_novel_project": chapters_created,
        "results": results,
        "real_model_calls": sum(int(item.get("provider_calls") or 0) for item in calls),
    })
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    latest_capabilities: dict[str, str] = {}
    for item in ledger.get("capability_results", []):
        latest_capabilities[item["capability_id"]] = item["status"]
    summary["base_url"] = route.base_url
    summary["chapters_created"] = chapters_created
    summary["confirmed_capability_tokens"] = sum(
        int(item.get("usage", {}).get("total_tokens") or 0)
        for item in calls
    )
    summary["unknown_usage_calls"] = sum(
        int(item.get("usage", {}).get("unknown_usage_calls") or 0)
        for item in calls
    )
    summary["provider_calls_recorded"] = sum(
        int(item.get("provider_calls") or 0)
        for item in calls
    )
    summary["capability_results"] = latest_capabilities
    summary["provider_cost_status"] = "UNKNOWN"
    summary["capability_report"] = str(report_path)
    summary["last_capability_retry"] = {
        "capability_id": capability_id,
        "status": status,
        "cjk_characters": cjk_characters,
        "updated_at": report["generated_at"],
    }
    (workspace / "workspace-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return replacement


def retry_failed_critic_assessment(workspace: Path) -> dict[str, Any]:
    """Retry only Critic against an existing isolated synthetic Writer draft."""
    workspace, summary = _prepare_workspace(workspace)
    project_id = summary["project_id"]
    capability_id = "critic-service-assessment"
    previous = _completed_capability(workspace, capability_id)
    if not previous or previous.get("status") != "FAILED":
        raise ValueError("TIDAL_ECHO_CRITIC_RETRY_NOT_REQUIRED")

    capability_database = workspace / "capability-checks.sqlite"
    os.environ["DATABASE_URL"] = "sqlite:///" + capability_database.as_posix()

    from sqlalchemy import select

    from app.ai.factory import get_model_provider
    from app.db import SessionLocal
    from app.model_router import ModelRouter, ProviderCredentialResolver
    from app.models import (
        Chapter,
        ChapterWriterDraft,
        Project,
        ProjectModelConfig,
        WriterDraftStatus,
    )
    from app.quality import QualityDomainError, QualityGateService
    from app.settings import get_settings

    settings = get_settings()
    with SessionLocal() as db:
        project = db.scalar(select(Project).where(
            Project.name == "《潮汐回声》Writer 与 Critic 能力验收夹具",
        ).order_by(Project.created_at.desc()))
        if not project:
            raise ValueError("TIDAL_ECHO_CRITIC_FIXTURE_NOT_FOUND")
        draft = db.scalar(
            select(ChapterWriterDraft)
            .join(Chapter, Chapter.id == ChapterWriterDraft.chapter_id)
            .where(
                Chapter.project_id == project.id,
                Chapter.active.is_(True),
                ChapterWriterDraft.status == WriterDraftStatus.VALIDATED,
            )
            .order_by(ChapterWriterDraft.created_at.desc(), ChapterWriterDraft.id.desc())
        )
        if not draft or not draft.content:
            raise ValueError("TIDAL_ECHO_CRITIC_VALIDATED_DRAFT_NOT_FOUND")
        route = ModelRouter().resolve(db, project.id, settings, "CRITIC")
        config = db.scalar(
            select(ProjectModelConfig).where(
                ProjectModelConfig.project_id == project.id,
            )
        )
        key = ProviderCredentialResolver().generation_key(
            db,
            project.id,
            settings,
        )
        if not key:
            raise ValueError("TIDAL_ECHO_GENERATION_CREDENTIAL_REQUIRED")
        draft_id = draft.id

    provider = get_model_provider(
        settings,
        route.provider,
        route.base_url,
        key,
        timeout_seconds=max(float(config.request_timeout_seconds), 240.0),
        max_retries=0,
        rate_limit_per_minute=config.rate_limit_per_minute,
        include_sampling=True,
        max_tokens=None,
    )
    recorder = RecordedProvider(
        provider,
        workspace=workspace,
        project_id=project_id,
    )
    assessment_status = "FAILED"
    critic_report_present = False
    critic_report_protocol = None
    finding_count = None
    overall_score_is_auxiliary = False
    try:
        with SessionLocal() as db:
            draft = db.get(ChapterWriterDraft, draft_id)
            if not draft:
                raise ValueError("TIDAL_ECHO_CRITIC_VALIDATED_DRAFT_NOT_FOUND")
            with recorder.capability(capability_id):
                assessment = QualityGateService().assess(
                    db,
                    draft.chapter_id,
                    {
                        "client_request_id": (
                            f"tidal-echo-capability-critic-retry-"
                            f"{_next_capability_attempt(workspace, capability_id):03d}"
                        ),
                    },
                    provider=recorder,
                    model=route.model,
                    settings=settings,
                    draft=draft,
                    require_current=False,
                )
            db.commit()
            assessment_status = getattr(
                assessment.status,
                "value",
                assessment.status,
            )
            critic_report = assessment.critic_report or {}
            critic_report_present = bool(critic_report)
            critic_report_protocol = critic_report.get("protocol")
            finding_count = (
                len(critic_report["findings"])
                if isinstance(critic_report.get("findings"), list)
                else None
            )
            overall_score_is_auxiliary = assessment.overall_score is not None
    except QualityDomainError as exc:
        assessment_status = "FAILED"
        reason_code = exc.code
    else:
        reason_code = None

    passed = bool(critic_report_present and assessment_status not in {"FAILED", "CRITIC_FAILED"})
    status = "PASSED" if passed else "FAILED"
    verification = {
        "assessment_status": assessment_status,
        "critic_report_present": critic_report_present,
        "critic_report_protocol": critic_report_protocol,
        "finding_count": finding_count,
        "overall_score_is_auxiliary": overall_score_is_auxiliary,
        "model": route.model,
        **({"reason_code": reason_code} if reason_code else {}),
    }
    _record_result(workspace, project_id, capability_id, status, **verification)

    report_path = workspace / "capability-checks" / "phase-2-model-capability-report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    results = list(report.get("results") or [])
    replacement = {"capability_id": capability_id, "status": status, **verification}
    for index, item in enumerate(results):
        if item.get("capability_id") == capability_id:
            results[index] = replacement
            break
    else:
        results.append(replacement)
    ledger = json.loads((workspace / "provider-call-ledger.json").read_text(encoding="utf-8"))
    calls = [*(ledger.get("attempts") or []), *(ledger.get("capability_calls") or [])]
    report.update({
        "generated_at": datetime.now().astimezone().isoformat(),
        "provider": route.provider,
        "base_url": route.base_url,
        "model": route.model,
        "results": results,
        "real_model_calls": sum(int(item.get("provider_calls") or 0) for item in calls),
    })
    report_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    latest_capabilities: dict[str, str] = {}
    for item in ledger.get("capability_results", []):
        latest_capabilities[item["capability_id"]] = item["status"]
    summary["capability_results"] = latest_capabilities
    summary["provider_calls_recorded"] = sum(
        int(item.get("provider_calls") or 0)
        for item in calls
    )
    summary["confirmed_capability_tokens"] = sum(
        int(item.get("usage", {}).get("total_tokens") or 0)
        for item in calls
    )
    summary["unknown_usage_calls"] = sum(
        int(item.get("usage", {}).get("unknown_usage_calls") or 0)
        for item in calls
    )
    summary["provider_cost_status"] = "UNKNOWN"
    summary["capability_report"] = str(report_path)
    summary["last_capability_retry"] = {
        "capability_id": capability_id,
        "status": status,
        "updated_at": report["generated_at"],
    }
    (workspace / "workspace-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return replacement


def main() -> None:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument(
        "--retry-failed-long-generation",
        action="store_true",
        help="Retry only the failed long-generation check with its expanded prompt.",
    )
    parser.add_argument(
        "--retry-failed-critic-assessment",
        action="store_true",
        help="Retry only the failed Critic check on its saved synthetic Writer fixture.",
    )
    args = parser.parse_args()
    if args.retry_failed_long_generation and args.retry_failed_critic_assessment:
        parser.error("Choose at most one capability retry.")
    if args.retry_failed_long_generation:
        report = retry_failed_long_generation(args.workspace)
    elif args.retry_failed_critic_assessment:
        report = retry_failed_critic_assessment(args.workspace)
    else:
        report = run_checks(args.workspace)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    from app.settings import Settings, get_settings
    raise SystemExit(main())
