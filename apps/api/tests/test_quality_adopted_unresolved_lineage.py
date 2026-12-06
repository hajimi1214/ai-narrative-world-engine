"""Synthetic regression coverage for durable author-preserved unknowns."""
from copy import deepcopy
from datetime import datetime
from types import SimpleNamespace

import pytest

from app.models import AutoDirectorRun, ChapterWorldBranch, ScenePerformanceTurn
from app.quality import NovelContinuityQualityChecker
from app.world_resolution import (
    AUTHOR_ACCEPTED_UNRESOLVED_MARKER,
    AUTHOR_ACCEPTED_UNRESOLVED_MODE,
    AUTHOR_ACCEPTED_UNRESOLVED_REASON,
)


@pytest.fixture()
def adopted_lineage():
    chapter = SimpleNamespace(
        id="chapter-6", project_id="project", number=6,
        source_world_branch_id="branch-6",
    )
    turn = SimpleNamespace(
        id="turn-6", project_id="project", performance_id="performance-6",
        validation_result={AUTHOR_ACCEPTED_UNRESOLVED_MARKER: {
            "authorized": True, "auto_director_run_id": "run",
            "plan_id": "plan", "chapter_number": 6, "branch_id": "branch-6",
            "performance_turn_id": "turn-6", "resolution_id": "resolution-6",
            "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
            "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
        }},
    )
    resolution = SimpleNamespace(
        id="resolution-6", project_id="project", performance_id="performance-6",
        performance_turn_id=turn.id, status="UNRESOLVED", outcome="UNRESOLVED",
        missing_information=["Synthetic unresolved input"], objective_facts=[],
        state_effects=[],
    )
    scene = {
        "scene_id": "scene-6", "performance_id": "performance-6", "sequence": 6,
        "participants": [], "turns": [{
            "id": turn.id, "requires_world_resolution": True,
            "decision": {"id": "decision-6"}, "resolution_id": None,
        }],
    }
    manifest = {
        "world_branch_id": "branch-6", "world_branch_fingerprint": "branch-fp",
        "source_fingerprint": "source-fp", "scenes": [scene],
    }
    branch = SimpleNamespace(
        id="branch-6", project_id="project", chapter_id=chapter.id,
        chapter_number=6, run_id="run", status=SimpleNamespace(value="ADOPTED"),
        adopted_at=datetime(2026, 1, 1), current_fingerprint="branch-fp",
        source_fingerprint="source-fp", writer_source_manifest=deepcopy(manifest),
        scene_ids=[scene["scene_id"]], performance_ids=[scene["performance_id"]],
    )
    run = SimpleNamespace(
        id="run", project_id="project", run_mode="AUTHOR_GUIDED_VOLUME",
        context={"plan_id": "plan", "current_chapter_number": 8},
    )
    records = {
        (ScenePerformanceTurn, turn.id): turn,
        (ChapterWorldBranch, branch.id): branch,
        (AutoDirectorRun, run.id): run,
    }

    class SessionView:
        def get(self, model, record_id):
            return records.get((model, record_id))

        def scalar(self, _statement):
            return resolution

    context = {
        "chapter": chapter, "prose": "She leaves the answer unknown.",
        "writer_safe_context": {
            "planning_task": {"must_events": [], "scene_beats": []},
            "source_manifest": manifest,
        },
    }
    return SimpleNamespace(
        db=SessionView(), context=context, chapter=chapter, branch=branch,
        run=run, turn=turn, resolution=resolution, manifest=manifest, scene=scene,
    )


def lineage_report(case, **kwargs):
    return NovelContinuityQualityChecker().evaluate(case.db, case.context, **kwargs)


@pytest.mark.parametrize("policy_state", ["removed", "next_chapter"])
@pytest.mark.parametrize("legacy_marker", [False, True])
def test_adopted_lineage_survives_director_advancing(
    adopted_lineage, policy_state, legacy_marker,
):
    case = adopted_lineage
    if policy_state == "next_chapter":
        case.run.context["author_unresolved_world_resolution_policy"] = {
            "chapter_number": 8, "branch_id": "branch-8", "plan_id": "plan",
            "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
            "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
        }
    if legacy_marker:
        case.turn.validation_result[AUTHOR_ACCEPTED_UNRESOLVED_MARKER].pop("reason_code")
    report = lineage_report(case)
    assert report["metrics"]["author_accepted_unresolved_noop_count"] == 1
    assert report["protocol"] == "novel-continuity-v4"
    assert "WORLD_RESOLUTION_LINEAGE_MISSING" not in {
        finding["rule_code"] for finding in report["findings"]
    }


@pytest.mark.parametrize("protocol", ["novel-continuity-v1", "novel-continuity-v2", "novel-continuity-v3"])
def test_historical_protocol_retains_original_report_semantics(adopted_lineage, protocol):
    report = lineage_report(adopted_lineage, protocol=protocol)
    assert report["protocol"] == protocol
    assert report["metrics"]["author_accepted_unresolved_noop_count"] == 0
    assert any(item["rule_code"] == "WORLD_RESOLUTION_LINEAGE_MISSING" for item in report["findings"])


@pytest.mark.parametrize(("target", "field", "value"), [
    ("chapter", "source_world_branch_id", "other-branch"),
    ("branch", "adopted_at", None),
    ("branch", "current_fingerprint", "changed"),
    ("branch", "source_fingerprint", "changed"),
    ("branch", "project_id", "other-project"),
    ("branch", "chapter_id", "other-chapter"),
    ("branch", "chapter_number", 7),
    ("branch", "run_id", "other-run"),
    ("branch", "scene_ids", []),
    ("branch", "performance_ids", []),
    ("run", "project_id", "other-project"),
    ("run", "run_mode", "READ_ONLY"),
    ("turn", "project_id", "other-project"),
    ("turn", "performance_id", "other-performance"),
    ("resolution", "project_id", "other-project"),
    ("resolution", "performance_id", "other-performance"),
    ("resolution", "performance_turn_id", "other-turn"),
    ("resolution", "objective_facts", [{"unsupported": True}]),
    ("resolution", "state_effects", [{"unsupported": True}]),
    ("resolution", "missing_information", []),
    ("resolution", "status", "VALID"),
    ("resolution", "outcome", "SUCCESS"),
])
def test_adopted_lineage_rejects_broken_binding(adopted_lineage, target, field, value):
    setattr(getattr(adopted_lineage, target), field, value)
    report = lineage_report(adopted_lineage)
    assert report["metrics"]["author_accepted_unresolved_noop_count"] == 0
    assert any(item["rule_code"] == "WORLD_RESOLUTION_LINEAGE_MISSING" for item in report["findings"])


@pytest.mark.parametrize("field", [
    "authorized", "auto_director_run_id", "plan_id", "chapter_number", "branch_id",
    "performance_turn_id", "resolution_id", "mode", "reason_code",
])
def test_adopted_lineage_rejects_changed_author_marker(adopted_lineage, field):
    adopted_lineage.turn.validation_result[AUTHOR_ACCEPTED_UNRESOLVED_MARKER][field] = "changed"
    assert lineage_report(adopted_lineage)["metrics"]["author_accepted_unresolved_noop_count"] == 0


@pytest.mark.parametrize("status", ["OPEN", "READY", "STALE", "ABORTED"])
def test_non_adopted_branch_cannot_reuse_historical_policy(adopted_lineage, status):
    adopted_lineage.branch.status = SimpleNamespace(value=status)
    assert lineage_report(adopted_lineage)["metrics"]["author_accepted_unresolved_noop_count"] == 0


@pytest.mark.parametrize("field", ["world_branch_fingerprint", "source_fingerprint"])
@pytest.mark.parametrize("target", ["manifest", "frozen_manifest"])
def test_adopted_lineage_requires_matching_frozen_source(adopted_lineage, target, field):
    manifest = (
        adopted_lineage.manifest if target == "manifest"
        else adopted_lineage.branch.writer_source_manifest
    )
    manifest[field] = "changed"
    assert lineage_report(adopted_lineage)["metrics"]["author_accepted_unresolved_noop_count"] == 0


@pytest.mark.parametrize("field", ["scene_id", "performance_id", "turn_id"])
def test_frozen_scene_performance_and_turn_must_share_one_binding(adopted_lineage, field):
    scene = adopted_lineage.branch.writer_source_manifest["scenes"][0]
    if field == "turn_id":
        scene["turns"][0]["id"] = "other-turn"
    else:
        scene[field] = "other"
    assert lineage_report(adopted_lineage)["metrics"]["author_accepted_unresolved_noop_count"] == 0


@pytest.mark.parametrize("protocol", ["novel-continuity-v3", "novel-continuity-v4"])
def test_length_contract_stays_enabled_in_both_protocols(adopted_lineage, protocol):
    adopted_lineage.manifest["rendering_config"] = {"min_words": 100, "max_words": 200}
    report = lineage_report(adopted_lineage, protocol=protocol)
    assert report["metrics"]["within_range"] is False
    assert any(item["rule_code"] == "WRITER_WORD_COUNT_OUT_OF_RANGE" for item in report["findings"])
