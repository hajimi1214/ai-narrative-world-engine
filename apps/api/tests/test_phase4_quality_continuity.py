from datetime import datetime

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.models import CharacterKnowledge, KnowledgeStatus, Project, ScenePerformanceTurn, WorldResolution
from app.quality import NovelContinuityQualityChecker
from app.performance import PerformanceActionConstraintChecker, PerformanceActionPayload
from app.models import ActionVisibility
from app.planning import event_spec


def test_phase4_continuity_checker_catches_task_timeline_location_and_knowledge_errors():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        project = Project(name="continuity")
        db.add(project); db.flush()
        db.add(CharacterKnowledge(character_id="char-a", proposition="秘密", status=KnowledgeStatus.UNKNOWN)); db.commit()
        context = {
            "chapter": type("Chapter", (), {"number": 2})(),
            "prose": "揭示真相",
            "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": [], "task_forbidden_hits": ["揭示真相"]}})(),
            "writer_safe_context": {
                "planning_task": {"must_events": ["接案"], "forbidden_events": ["揭示真相"], "forbidden_reveals": ["揭示真相"]},
                "source_manifest": {"scenes": [
                    {"scene_id": "s1", "world_time": "2041-03-01T10:00:00", "location": "港口", "participants": ["char-a"], "turns": []},
                    {"scene_id": "s2", "world_time": "2041-03-01T10:00:00", "location": "档案馆", "participants": ["char-a"], "turns": [{"actor_character_id": "char-a", "decision": {"character_id": "char-a", "knowledge_used": [{"knowledge_id": "missing", "accepted_statuses": ["KNOWN"]}]}}]},
                    {"scene_id": "s3", "world_time": "2041-03-01T09:00:00", "location": "档案馆", "participants": [], "turns": []},
                ]},
            },
        }
        report = NovelContinuityQualityChecker().evaluate(db, context)
        codes = {item["rule_code"] for item in report["findings"]}
        assert {"PLAN_REQUIRED_EVENT_REVIEW_REQUIRED", "PLAN_FORBIDDEN_EVENT_PRESENT", "PLAN_FORBIDDEN_REVEAL_PRESENT", "TIMELINE_ORDER_INVALID", "LOCATION_CONFLICT", "KNOWLEDGE_LEAK"}.issubset(codes)


def test_continuity_checker_accepts_only_recipient_visible_world_observation_refs():
    observation = "A-611 uses TIDE-11."

    class ReadOnlySession:
        @staticmethod
        def get(_model, _resource_id):
            return None

    context = {
        "chapter": type("Chapter", (), {"number": 1})(),
        "prose": "A-611 uses TIDE-11.",
        "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": [], "task_forbidden_hits": []}})(),
        "writer_safe_context": {
            "planning_task": {"must_events": [], "forbidden_events": []},
            "source_manifest": {"scenes": [{
                "scene_id": "scene-1",
                "world_time": None,
                "location": "Control room",
                "participants": ["char-a"],
                "turns": [{
                    "id": "turn-1",
                    "actor_character_id": "char-a",
                    "decision": {
                        "id": "decision-1",
                        "character_id": "char-a",
                        "knowledge_used": [{
                            "knowledge_id": "world_observation:resolution-1:actor",
                            "proposition": observation,
                            "accepted_statuses": ["KNOWN"],
                        }],
                    },
                    "resolution_id": "resolution-1",
                    "requires_world_resolution": True,
                }],
                "resolutions": [{
                    "id": "resolution-1",
                    "actor_character_id": "char-a",
                    "performance_id": "performance-1",
                    "recipient_character_ids": ["char-a"],
                    "actor_observation": observation,
                    "public_observation": None,
                }],
            }]},
        },
    }

    report = NovelContinuityQualityChecker().evaluate(ReadOnlySession(), context)

    assert "KNOWLEDGE_LEAK" not in {item["rule_code"] for item in report["findings"]}


def test_continuity_checker_uses_persisted_private_observation_when_writer_projection_redacts_it():
    observation = "林静承认认识七短一长的节奏。"
    character_id = "mother-character"

    class PersistedObservationSession:
        def get(self, model, resource_id):
            if model is WorldResolution and resource_id == "resolution-1":
                return type("Resolution", (), {
                    "project_id": "project-1",
                    "performance_id": "performance-1",
                    "performance_turn_id": "prior-turn",
                    "recipient_character_ids": [character_id],
                    "actor_observation": observation,
                    "public_observation": None,
                })()
            if model is ScenePerformanceTurn and resource_id == "prior-turn":
                return type("Turn", (), {"actor_character_id": character_id})()
            return None

    context = {
        "chapter": type("Chapter", (), {"number": 3, "project_id": "project-1"})(),
        "prose": "林静说她认识这个节奏。",
        "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": [], "task_forbidden_hits": []}})(),
        "writer_safe_context": {
            "planning_task": {"must_events": [], "forbidden_events": []},
            "source_manifest": {"scenes": [{
                "scene_id": "scene-1",
                "performance_id": "performance-1",
                "sequence": 1,
                "world_time": None,
                "location": "旧港务档案馆",
                "participants": [character_id],
                "turns": [{
                    "id": "turn-2",
                    "actor_character_id": character_id,
                    "decision": {
                        "id": "decision-1",
                        "character_id": character_id,
                        "knowledge_used": [{
                            "knowledge_id": "world_observation:resolution-1:actor",
                            "proposition": observation,
                            "accepted_statuses": ["KNOWN"],
                        }],
                    },
                    "resolution_id": "resolution-1",
                    "requires_world_resolution": True,
                }],
                "resolutions": [{
                    "id": "resolution-1",
                    "actor_character_id": character_id,
                    "recipient_character_ids": [character_id],
                    "actor_observation": None,
                    "public_observation": None,
                }],
            }]},
        },
    }

    report = NovelContinuityQualityChecker().evaluate(PersistedObservationSession(), context)

    assert "KNOWLEDGE_LEAK" not in {item["rule_code"] for item in report["findings"]}


def test_phase4_checker_is_disabled_for_legacy_projects():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as db:
        report = NovelContinuityQualityChecker().evaluate(db, {"chapter": type("Chapter", (), {"number": 1})(), "writer_safe_context": {}, "writer_draft": None, "prose": ""})
        assert report["enabled"] is False
        assert report["findings"] == []


def test_scene_beats_must_flow_from_action_to_continuity_gate():
    context = {
        "chapter": type("Chapter", (), {"number": 4})(),
        "prose": "人物检查档案并决定离开。",
        "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": ["检查档案"], "task_forbidden_hits": []}})(),
        "writer_safe_context": {"planning_task": {"must_events": ["检查档案"], "forbidden_events": [], "scene_beats": ["检查档案", "决定离开"]}, "source_manifest": {"scenes": [{"scene_id": "s1", "sequence": 1, "world_time": "2041-01-01T10:00:00", "location": "档案馆", "participants": ["char-a"], "turns": [{"id": "turn-1", "actor_character_id": "char-a", "decision": {"id": "decision-1", "character_id": "char-a"}, "scene_beat_refs": ["检查档案", "决定离开"], "requires_world_resolution": False}]}]}},
    }
    report = NovelContinuityQualityChecker().evaluate(None, context)
    assert not {item["rule_code"] for item in report["findings"]}.intersection({"SCENE_BEAT_NOT_EXECUTED", "SCENE_BEAT_REFERENCE_INVALID"})


def test_continuity_gate_matches_stable_scene_beat_refs_and_reports_only_missing_or_unknown_refs():
    beats = ["监测曲线抬升", "要求合并广播", "发现旧时间戳"]
    beat_specs = [event_spec(beat, "scene_beats") for beat in beats]
    context = {
        "chapter": type("Chapter", (), {"number": 1})(),
        "prose": "林遥检查监测曲线，许峤要求合并广播。",
        "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": [], "task_forbidden_hits": []}})(),
        "writer_safe_context": {
            "planning_task": {"scene_beats": beats, "event_contracts": {"scene_beats": beat_specs}},
            "source_manifest": {"scenes": [{"turns": [{"scene_beat_refs": [beat_specs[0]["event_ref"], beat_specs[1]["label"], "scene_beats:unknown"]}]}]},
        },
    }

    report = NovelContinuityQualityChecker().evaluate(None, context)

    findings = [item for item in report["findings"] if item["rule_code"].startswith("SCENE_BEAT_")]
    assert [(item["rule_code"], item["metadata"].get("scene_beat")) for item in findings] == [
        ("SCENE_BEAT_NOT_EXECUTED", "发现旧时间戳"),
        ("SCENE_BEAT_REFERENCE_INVALID", "scene_beats:unknown"),
    ]


def test_legacy_continuity_protocol_retains_its_original_scene_beat_audit_semantics():
    beat = "许峤要求合并广播"
    spec = event_spec(beat, "scene_beats")
    context = {
        "chapter": type("Chapter", (), {"number": 1})(),
        "prose": "许峤要求合并广播。",
        "writer_draft": type("Draft", (), {"validation_report": {"task_coverage": [], "task_forbidden_hits": []}})(),
        "writer_safe_context": {
            "planning_task": {"scene_beats": [beat], "event_contracts": {"scene_beats": [spec]}},
            "source_manifest": {"scenes": [{"turns": [{"scene_beat_refs": [spec["event_ref"]]}]}]},
        },
    }

    report = NovelContinuityQualityChecker().evaluate(None, context, protocol="novel-continuity-v1")

    assert report["protocol"] == "novel-continuity-v1"
    codes = {item["rule_code"] for item in report["findings"]}
    assert {"SCENE_BEAT_NOT_EXECUTED", "SCENE_BEAT_REFERENCE_INVALID"}.issubset(codes)


def test_scene_beat_action_reference_is_required_and_must_be_planned():
    context = {"character": {"id": "c1"}, "scene": {"other_participants": [], "location": None}, "planning_task": {"scene_beats": ["检查档案"]}, "knowledge": {}, "memories": [], "abilities": [], "inventory": {}}
    action = PerformanceActionPayload(visibility=ActionVisibility.PUBLIC, observable_action="检查", spoken_content=None, requires_world_resolution=False, world_resolution_request=None, disclosure_knowledge_ids=[], scene_beat_refs=[])
    class EmptySession:
        def scalars(self, *_args, **_kwargs):
            return self
        def where(self, *_args, **_kwargs):
            return self
        def all(self):
            return []
    report = PerformanceActionConstraintChecker().validate(EmptySession(), context, type("Proposal", (), {"forbidden_reveals": []})(), type("Decision", (), {"target_character_id": None, "character_id": "c1", "project_id": "p"})(), action)
    assert any(item.code == "SCENE_BEAT_REFERENCE_MISSING" for item in report.issues)


def test_scene_action_must_reference_a_beat_currently_in_director_focus():
    beats = ["监测曲线抬升", "许峤要求合并广播"]
    specs = [event_spec(beat, "scene_beats") for beat in beats]
    context = {
        "character": {"id": "c1"},
        "scene": {"other_participants": [], "location": None},
        "planning_task": {
            "scene_beats": [beats[1]],
            "event_contracts": {"scene_beats": specs},
            "focus_scene_beat_refs": [specs[1]["event_ref"]],
        },
        "knowledge": {}, "memories": [], "abilities": [], "inventory": {},
    }
    action = PerformanceActionPayload(
        visibility=ActionVisibility.PUBLIC,
        observable_action="检查监测曲线",
        spoken_content=None,
        requires_world_resolution=False,
        world_resolution_request=None,
        disclosure_knowledge_ids=[],
        scene_beat_refs=[specs[0]["event_ref"]],
    )

    class EmptySession:
        def scalars(self, *_args, **_kwargs): return self
        def where(self, *_args, **_kwargs): return self
        def all(self): return []

    report = PerformanceActionConstraintChecker().validate(
        EmptySession(),
        context,
        type("Proposal", (), {"forbidden_reveals": []})(),
        type("Decision", (), {"target_character_id": None, "character_id": "c1", "project_id": "p"})(),
        action,
    )

    focus_issues = [item for item in report.issues if item.code == "SCENE_BEAT_REFERENCE_MISSING"]
    assert len(focus_issues) == 1
    assert focus_issues[0].related_entity_ids == [specs[1]["event_ref"]]


def test_scene_action_requires_no_beat_reference_when_director_focus_is_empty():
    beat = "检查档案"
    spec = event_spec(beat, "scene_beats")
    context = {
        "character": {"id": "c1"},
        "scene": {"other_participants": [], "location": None},
        "planning_task": {
            "scene_beats": [beat],
            "event_contracts": {"scene_beats": [spec]},
            "focus_scene_beat_refs": [],
        },
        "knowledge": {}, "memories": [], "abilities": [], "inventory": {},
    }
    action = PerformanceActionPayload(
        visibility=ActionVisibility.PUBLIC,
        observable_action="等待其他角色给出回应",
        spoken_content=None,
        requires_world_resolution=False,
        world_resolution_request=None,
        disclosure_knowledge_ids=[],
        scene_beat_refs=[],
    )

    class EmptySession:
        def scalars(self, *_args, **_kwargs): return self
        def where(self, *_args, **_kwargs): return self
        def all(self): return []

    report = PerformanceActionConstraintChecker().validate(
        EmptySession(),
        context,
        type("Proposal", (), {"forbidden_reveals": []})(),
        type("Decision", (), {"target_character_id": None, "character_id": "c1", "project_id": "p"})(),
        action,
    )

    assert not any(item.code.startswith("SCENE_BEAT_REFERENCE_") for item in report.issues)
