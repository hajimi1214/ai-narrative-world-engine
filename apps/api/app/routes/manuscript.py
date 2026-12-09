"""Download current manuscript text, never unadopted generation candidates."""
import hashlib
import io
import json
import re
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import quote
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..authoring import volume_chapter_ranges
from ..models import (
    BookCompletionProposal, BookCompletionProposalStatus, BookContract, Chapter,
    CanonFact, Character, ChapterQualityAssessment, ChapterWriterDraft,
    ExecutionTrace, ForeshadowingLedger, StoryPlan, StoryPlanArc,
    StoryPlanChapter, StoryPlanStatus, StoryPlanVolume, StoryThread,
    TimelineEvent, TimelineEventType, VolumeContract, WorldEntity,
)
from ..planning import approved_plan
from ..quality import QualityAssessmentAudit, QualityAssessmentFreshnessChecker, QualityDomainError
from .common import get_db, require_project

router = APIRouter(tags=["manuscript"])


def _delivery_json_bytes(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2, default=str).encode("utf-8")


def _render_manuscript_bytes(title: str, chapters: list[tuple[int, str | None, str]], format: str) -> bytes:
    heading = "# " if format == "md" else ""
    parts = [f"{heading}{title}"]
    for number, chapter_title, content in chapters:
        label = chapter_title or f"第 {number} 章"
        if chapter_title and not chapter_title.startswith(f"第{number}章") and not chapter_title.startswith(f"第 {number} 章"):
            label = f"第 {number} 章 {chapter_title}"
        parts.append(f"{'## ' if format == 'md' else ''}{label}\n\n{content.strip()}")
    return ("\n\n".join(parts) + "\n").encode("utf-8-sig")


def _enum_value(value: object) -> object:
    return getattr(value, "value", value)


_DELIVERY_PRIVATE_FIELDS = {
    "apikey",
    "accesstoken",
    "refreshtoken",
    "authtoken",
    "authorization",
    "secret",
    "secretkey",
    "secretciphertext",
    "privatekey",
    "password",
    "passphrase",
    "passwd",
    "credential",
    "credentials",
    "prompt",
    "prompttext",
    "responsetext",
    "requestid",
    "modelrequestid",
    "criticrequestid",
    "callid",
    "traceid",
    "validation",
    "rawledger",
    "authorizationreference",
    "headers",
    "cookie",
    "sessioncookie",
}


def _safe_delivery_value(value: object) -> object:
    """Redact private operational fields from nested project JSON before packaging."""
    if isinstance(value, dict):
        return {
            key: _safe_delivery_value(item)
            for key, item in value.items()
            if not (
                isinstance(key, str)
                and re.sub(r"[^a-z0-9]", "", key.casefold()) in _DELIVERY_PRIVATE_FIELDS
            )
        }
    if isinstance(value, list):
        return [_safe_delivery_value(item) for item in value]
    return value


def _story_bible(db: Session, project_id: str) -> dict[str, object]:
    characters = db.scalars(select(Character).where(
        Character.project_id == project_id, Character.active.is_(True),
    ).order_by(Character.name, Character.id)).all()
    entities = db.scalars(select(WorldEntity).where(
        WorldEntity.project_id == project_id, WorldEntity.active.is_(True),
    ).order_by(WorldEntity.name, WorldEntity.id)).all()
    facts = db.scalars(select(CanonFact).where(
        CanonFact.project_id == project_id,
    ).order_by(CanonFact.created_at, CanonFact.id)).all()
    threads = db.scalars(select(StoryThread).where(
        StoryThread.project_id == project_id,
    ).order_by(StoryThread.id)).all()
    return {
        "schema_version": "tidal-echo-story-bible.v1",
        "characters": [{
            "name": item.name, "profile": item.profile, "personality": item.personality,
            "core_values": item.core_values, "boundaries": item.boundaries,
            "goals": item.goals, "current_state": item.current_state,
            "physical_state": item.physical_state, "emotional_state": item.emotional_state,
            "abilities": item.abilities, "voice_profile": item.voice_profile,
            "relationships": item.relationships, "inventory": item.inventory,
            "secrets": item.secrets, "narrative_relevance": item.narrative_relevance,
        } for item in characters],
        "world_entities": [{
            "entity_type": _enum_value(item.entity_type), "name": item.name,
            "profile": item.profile,
        } for item in entities],
        "canon_facts": [{
            "fact_type": _enum_value(item.fact_type), "proposition": item.proposition,
            "data": item.data, "locked": item.locked,
        } for item in facts],
        "story_threads": [{
            "title": item.title, "type": item.type, "status": _enum_value(item.status),
            "weight": item.weight, "goal": item.goal, "progress": item.progress,
            "state": item.state,
        } for item in threads],
    }


def _approved_plan_export(db: Session, project_id: str) -> dict[str, object] | None:
    plan = approved_plan(db, project_id)
    if not plan:
        return None
    chapters = db.scalars(select(StoryPlanChapter).where(
        StoryPlanChapter.project_id == project_id,
        StoryPlanChapter.plan_id == plan.id,
    ).order_by(StoryPlanChapter.number)).all()
    arcs = db.scalars(select(StoryPlanArc).where(
        StoryPlanArc.plan_id == plan.id,
    ).order_by(StoryPlanArc.volume_number, StoryPlanArc.number)).all()
    volumes = db.scalars(select(StoryPlanVolume).where(
        StoryPlanVolume.plan_id == plan.id,
    ).order_by(StoryPlanVolume.number)).all()
    return {
        "schema_version": "approved-story-plan.v1",
        "version": plan.version,
        "status": _enum_value(plan.status),
        "source_fingerprint": plan.source_fingerprint,
        "framing": plan.framing,
        "premise": plan.premise,
        "macro_plan": plan.macro_plan,
        "style_guide": plan.style_guide,
        "anti_ai_rules": plan.anti_ai_rules,
        "volumes": [{
            "number": item.number, "title": item.title, "summary": item.summary,
            "start_chapter": item.start_chapter, "end_chapter": item.end_chapter,
            "arc_numbers": item.arc_numbers, "turning_points": item.turning_points,
            "theme": item.theme, "core_question": item.core_question,
            "major_conflict": item.major_conflict, "start_state": item.start_state,
            "end_state": item.end_state, "main_thread": item.main_thread,
            "ending_turn": item.ending_turn, "foreshadowing": item.foreshadowing,
        } for item in volumes],
        "arcs": [{
            "volume_number": item.volume_number, "number": item.number,
            "title": item.title, "goal": item.goal, "summary": item.summary,
            "turning_points": item.turning_points, "thread_refs": item.thread_refs,
            "core_question": item.core_question, "start_state": item.start_state,
            "end_state": item.end_state,
        } for item in arcs],
        "chapters": [{
            "number": item.number, "volume_number": item.volume_number,
            "arc_number": item.arc_number, "title": item.title,
            "summary": item.summary, "pov_mode": item.pov_mode,
            "pov_character_ref": item.pov_character_ref, "cast_refs": item.cast_refs,
            "location": item.location, "time_anchor": item.time_anchor,
            "objective": item.objective, "conflict": item.conflict,
            "must_events": item.must_events, "forbidden_events": item.forbidden_events,
            "allowed_reveals": item.allowed_reveals,
            "forbidden_reveals": item.forbidden_reveals,
            "foreshadow_create": item.foreshadow_create,
            "foreshadow_payoff": item.foreshadow_payoff,
            "character_changes": item.character_changes,
            "consequences": item.consequences, "scene_beats": item.scene_beats,
            "target_words": item.target_words, "pace": item.pace,
        } for item in chapters],
    }


def _literary_evidence(db: Session, project_id: str, chapters: list[Chapter]) -> dict[str, object]:
    chapter_ids = [chapter.id for chapter in chapters]
    assessment_ids = [chapter.current_quality_assessment_id for chapter in chapters if chapter.current_quality_assessment_id]
    assessments = db.scalars(select(ChapterQualityAssessment).where(
        ChapterQualityAssessment.project_id == project_id,
        ChapterQualityAssessment.chapter_id.in_(chapter_ids),
        ChapterQualityAssessment.id.in_(assessment_ids),
        ChapterQualityAssessment.active.is_(True),
    ).order_by(ChapterQualityAssessment.chapter_id)).all() if chapter_ids and assessment_ids else []
    rows = []
    for assessment in assessments:
        critic = assessment.critic_report if isinstance(assessment.critic_report, dict) else {}
        scores = critic.get("scores") if isinstance(critic.get("scores"), dict) else {}
        safe_scores = {
            key: value for key, value in scores.items()
            if isinstance(key, str) and type(value) in {int, float}
        }
        rows.append({
            "chapter_id": assessment.chapter_id,
            "writer_draft_id": assessment.writer_draft_id,
            "content_fingerprint": assessment.content_fingerprint,
            "version": assessment.version,
            "status": _enum_value(assessment.status),
            "freshness": "VERIFIED_CURRENT_PASS",
            "overall_score": assessment.overall_score,
            "decision_reason_codes": assessment.decision_reason_codes,
            "deterministic_metrics": (assessment.deterministic_report or {}).get("metrics", {}),
            "critic_decision": critic.get("decision") if isinstance(critic.get("decision"), str) else None,
            "critic_scores": safe_scores,
            "created_at": assessment.created_at,
            "approved_at": assessment.approved_at,
        })
    return {
        "schema_version": "literary-quality-evidence.v1",
        "interpretation": "Critic 与确定性规则证据仅作辅助，不代表真实读者评分。正文审校状态已在全书导出门槛中复核。",
        "assessments": rows,
    }


def _chapter_versions(db: Session, project_id: str, chapters: list[Chapter]) -> dict[str, object]:
    chapter_ids = [chapter.id for chapter in chapters]
    drafts = db.scalars(select(ChapterWriterDraft).where(
        ChapterWriterDraft.project_id == project_id,
        ChapterWriterDraft.chapter_id.in_(chapter_ids),
    ).order_by(ChapterWriterDraft.chapter_id, ChapterWriterDraft.version)).all() if chapter_ids else []
    return {
        "schema_version": "chapter-version-history.v1",
        "chapters": [{"chapter_number": item.number, "chapter_id": item.id, "title": item.title} for item in chapters],
        "drafts": [{
            "chapter_id": item.chapter_id, "version": item.version,
            "status": _enum_value(item.status), "origin": _enum_value(item.origin),
            "word_count": item.word_count, "content_fingerprint": item.content_fingerprint,
            "writer_context_fingerprint": item.writer_context_fingerprint,
            "created_at": item.created_at, "completed_at": item.completed_at,
            "adopted_at": item.adopted_at, "stale_at": item.stale_at,
        } for item in drafts],
    }


def _continuity_export(db: Session, project_id: str) -> dict[str, object]:
    events = db.scalars(select(TimelineEvent).where(
        TimelineEvent.project_id == project_id,
    ).order_by(TimelineEvent.sequence, TimelineEvent.ordinal, TimelineEvent.id)).all()
    active_events = [item for item in events if item.active is True]
    scene_timeline_events = [item for item in active_events if _enum_value(item.event_type) in {
        TimelineEventType.SCENE_OCCURRED.value, TimelineEventType.STATE_CHANGE.value,
    }]
    active_event_count = len(scene_timeline_events)
    events_with_world_time = sum(item.world_time is not None for item in scene_timeline_events)
    events_missing_world_time = active_event_count - events_with_world_time
    foreshadowings = db.scalars(select(ForeshadowingLedger).where(
        ForeshadowingLedger.project_id == project_id,
    ).order_by(ForeshadowingLedger.id)).all()
    return {
        "schema_version": "narrative-ledger-export.v1",
        "timeline_world_time_coverage": {
            "status": "UNVERIFIABLE" if active_event_count == 0 else "INCOMPLETE" if events_missing_world_time else "COMPLETE",
            "scope": "active_scene_timeline_events",
            "count_unit": "scene_timeline_ledger_events",
            "active_scene_timeline_event_count": active_event_count,
            "active_non_scene_event_count": len(active_events) - active_event_count,
            "events_with_world_time": events_with_world_time,
            "events_missing_world_time": events_missing_world_time,
            "coverage_percent": round(events_with_world_time / active_event_count * 100) if active_event_count else None,
            "semantics": "仅统计 active=true 且类型为 SCENE_OCCURRED 或 STATE_CHANGE 的场景时间线事件；RETCON_APPLIED、REPLAY_COMMITTED 等其他活动账本事件单列且不适用世界时间。此字段覆盖不代表场景数量、时间顺序或整书连续性验收通过。",
        },
        "timeline": [{
            "event_type": _enum_value(item.event_type), "source_type": item.source_type,
            "sequence": item.sequence, "ordinal": item.ordinal,
            "world_time": item.world_time, "origin": _enum_value(item.origin),
            "active": item.active, "target_type": item.target_type,
            "path": item.path, "event_fingerprint": item.event_fingerprint,
        } for item in events],
        "foreshadowings": [{
            "foreshadow_ref": item.foreshadow_ref, "title": item.title,
            "description": item.description, "status": _enum_value(item.status),
            "earliest_payoff_volume": item.earliest_payoff_volume,
            "target_payoff_volume": item.target_payoff_volume,
            "allowed_reveal_level": item.allowed_reveal_level,
            "related_character_ids": item.related_character_ids,
            "related_fact_ids": item.related_fact_ids, "aliases": item.aliases,
        } for item in foreshadowings],
    }


def _safe_execution_summary(db: Session, project_id: str) -> tuple[dict[str, object], dict[str, int]]:
    traces = db.scalars(select(ExecutionTrace).where(
        ExecutionTrace.project_id == project_id,
    ).order_by(ExecutionTrace.created_at.desc(), ExecutionTrace.id.desc())).all()
    stage_counts: dict[str, int] = {}
    status_counts: dict[str, int] = {}
    failures: dict[str, int] = {}
    def safe_code(value: object) -> str | None:
        return value if isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", value) else None

    for item in traces:
        stage = str(_enum_value(item.stage))
        status = str(_enum_value(item.status))
        stage_counts[stage] = stage_counts.get(stage, 0) + 1
        status_counts[status] = status_counts.get(status, 0) + 1
        if status in {"FAILED", "BLOCKED", "ERROR"}:
            code = safe_code(item.error_code) or safe_code(item.error_type) or "UNCLASSIFIED"
            failures[code] = failures.get(code, 0) + 1
    summary = {
        "schema_version": "real-model-execution-summary.v1",
        "source": "project_scoped_execution_trace_metadata",
        "provider_billed_cost_status": "UNKNOWN",
        "trace_count": len(traces), "status_counts": status_counts,
        "stage_counts": stage_counts,
        "recent_traces": [{
            "stage": _enum_value(item.stage), "status": _enum_value(item.status),
            "provider": item.provider, "model": item.model, "reported_model": item.reported_model,
            "latency_ms": item.latency_ms, "error_type": safe_code(item.error_type),
            "error_code": safe_code(item.error_code), "upstream_status": item.upstream_status,
            "attempt_number": item.attempt_number, "created_at": item.created_at,
        } for item in traces[:200]],
        "semantics": "仅包含项目级调用元数据；model 是请求模型，reported_model 是供应商自报值，不能单独证明真实执行身份或正文来源。不包含原始账本、凭据、提示词、响应正文、请求标识或供应商账单金额。",
    }
    return summary, failures


@router.get("/projects/{project_id}/manuscript/delivery-package")
def export_phase07_delivery_package(
    project_id: str,
    format: Literal["txt", "md"] = "md",
    db: Session = Depends(get_db),
):
    """Bundle the complete approved manuscript with project-scoped evidence."""
    project = require_project(db, project_id)
    # Reuse the single source of truth for completion, freshness, and quality gates.
    manuscript_response = export_manuscript(project_id, format, None, False, True, db)
    with ZipFile(io.BytesIO(manuscript_response.body), "r") as manuscript_archive:
        manuscript_bytes = manuscript_archive.read(f"manuscript.{format}")
        source_manifest = json.loads(manuscript_archive.read("manifest.json"))

    source_chapters = source_manifest.get("chapters")
    chapter_ids = [row.get("chapter_id") for row in source_chapters if isinstance(row, dict)] if isinstance(source_chapters, list) else []
    if (
        not isinstance(source_chapters, list)
        or len(chapter_ids) != len(source_chapters)
        or len(chapter_ids) != source_manifest.get("chapter_count")
        or any(
            not isinstance(row.get("chapter_id"), str)
            or type(row.get("chapter_number")) is not int
            or not isinstance(row.get("draft_id"), str)
            or not isinstance(row.get("assessment_id"), str)
            or not isinstance(row.get("sha256"), str)
            for row in source_chapters if isinstance(row, dict)
        )
        or len(set(chapter_ids)) != len(chapter_ids)
    ):
        raise HTTPException(status_code=409, detail={
            "code": "MANUSCRIPT_EXPORT_SNAPSHOT_INVALID",
            "message": "完整导出缺少有效的章节快照元数据。",
        })
    selected_chapters = db.scalars(select(Chapter).where(
        Chapter.project_id == project_id,
        Chapter.id.in_(chapter_ids),
    )).all()
    chapters_by_id = {chapter.id: chapter for chapter in selected_chapters}
    if len(chapters_by_id) != len(chapter_ids):
        raise HTTPException(status_code=409, detail={
            "code": "MANUSCRIPT_EXPORT_SNAPSHOT_CHANGED",
            "message": "完整导出期间章节集合发生变化，请重新导出。",
        })
    chapters = [chapters_by_id[chapter_id] for chapter_id in chapter_ids]
    source_specs: list[tuple[int, str | None, str]] = []
    for source_row, chapter in zip(source_chapters, chapters, strict=True):
        content = chapter.content.strip() if isinstance(chapter.content, str) else ""
        content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
        if (
            not chapter.active
            or chapter.number != source_row.get("chapter_number")
            or chapter.current_writer_draft_id != source_row.get("draft_id")
            or chapter.current_quality_assessment_id != source_row.get("assessment_id")
            or chapter.quality_status != "PASS"
            or content_hash != source_row.get("sha256")
        ):
            raise HTTPException(status_code=409, detail={
                "code": "MANUSCRIPT_EXPORT_SNAPSHOT_CHANGED",
                "message": "完整导出期间章节正文、审核版本或批准状态发生变化，请重新导出。",
            })
        source_specs.append((chapter.number, chapter.title, content))
    if _render_manuscript_bytes(project.name, source_specs, format) != manuscript_bytes:
        raise HTTPException(status_code=409, detail={
            "code": "MANUSCRIPT_EXPORT_SNAPSHOT_CHANGED",
            "message": "完整导出期间正文标题或内容发生变化，请重新导出。",
        })
    alternate_format = "txt" if format == "md" else "md"
    alternate_manuscript_bytes = _render_manuscript_bytes(project.name, source_specs, alternate_format)

    plan = _approved_plan_export(db, project_id)
    versions = _chapter_versions(db, project_id, chapters)
    literary = _literary_evidence(db, project_id, chapters)
    continuity = _continuity_export(db, project_id)
    story_bible = _story_bible(db, project_id)
    model_summary, engineering_failures = _safe_execution_summary(db, project_id)

    generated_at = datetime.now(timezone.utc).isoformat()
    chapter_source_fingerprint = hashlib.sha256(_delivery_json_bytes([
        {
            "chapter_number": row["chapter_number"], "chapter_id": row["chapter_id"],
            "draft_id": row["draft_id"], "assessment_id": row["assessment_id"],
            "sha256": row["sha256"],
        }
        for row in source_chapters
    ])).hexdigest()
    artifacts: dict[str, tuple[object, str, str | None]] = {
        "planning/approved-plan.json": (
            plan if plan is not None else {"status": "UNAVAILABLE", "reason": "NO_APPROVED_PLAN"},
            "AVAILABLE" if plan is not None else "UNAVAILABLE",
            plan.get("source_fingerprint") if plan else None,
        ),
        "planning/chapter-summaries.json": ({
            "schema_version": "chapter-summaries.v1",
            "chapters": [{
                "number": item.get("number"), "title": item.get("title"),
                "summary": item.get("summary"),
            } for item in (plan.get("chapters") or [])],
        } if plan else {"status": "UNAVAILABLE", "reason": "NO_APPROVED_PLAN"},
            "AVAILABLE" if plan is not None else "UNAVAILABLE",
            plan.get("source_fingerprint") if plan else None,
        ),
        "setting/story-bible.json": (story_bible, "AVAILABLE", None),
        "continuity/timeline-and-foreshadowings.json": (continuity, "AVAILABLE", None),
        "chapters/version-history.json": (
            versions, "AVAILABLE" if versions["drafts"] else "UNAVAILABLE",
            None,
        ),
        "review/literary-quality-evidence.json": (
            literary, "AVAILABLE" if literary["assessments"] else "UNAVAILABLE",
            None,
        ),
        "reports/real-model-execution.json": (
            model_summary, "AVAILABLE" if model_summary["trace_count"] else "UNAVAILABLE",
            None,
        ),
        "engineering/issues.json": ({
            "schema_version": "engineering-issues-summary.v1",
            "source": "project_scoped_execution_trace_errors",
            "failure_code_counts": engineering_failures,
            "trace_count": model_summary["trace_count"],
            "semantics": "这是项目执行记录中的失败类别摘要，不等同于完整工程测试报告、部署验收或优先级评估。",
        }, "AVAILABLE" if model_summary["trace_count"] else "UNAVAILABLE", None),
        "engineering/roadmap.json": ({
            "schema_version": "engineering-roadmap.v1",
            "status": "UNAVAILABLE",
            "reason": "NO_REVIEWED_ROADMAP_SOURCE",
            "message": "没有独立的已审阅升级路线图来源；未从执行错误摘要推测路线或优先级。",
        }, "UNAVAILABLE", None),
    }

    assessments = literary.get("assessments") if isinstance(literary.get("assessments"), list) else []
    verified_assessment_count = sum(
        item.get("freshness") == "VERIFIED_CURRENT_PASS"
        and _enum_value(item.get("status")) == "PASS"
        for item in assessments if isinstance(item, dict)
    )
    word_counts = [chapter.word_count for chapter in chapters]
    word_counts_valid = all(type(count) is int and count >= 0 for count in word_counts)
    total_word_count = sum(word_counts) if word_counts_valid else None
    draft_threshold_met = len(chapters) == 12 and total_word_count is not None and total_word_count >= 30000
    continuity_coverage = continuity.get("timeline_world_time_coverage")
    continuity_coverage = continuity_coverage if isinstance(continuity_coverage, dict) else {}
    foreshadowings = continuity.get("foreshadowings")
    foreshadowings = foreshadowings if isinstance(foreshadowings, list) else []
    foreshadowing_status_counts: dict[str, int] = {}
    for item in foreshadowings:
        if isinstance(item, dict):
            status = str(_enum_value(item.get("status") or "UNKNOWN"))
            foreshadowing_status_counts[status] = foreshadowing_status_counts.get(status, 0) + 1
    roadmap_data = artifacts["engineering/roadmap.json"][0]
    roadmap_data = roadmap_data if isinstance(roadmap_data, dict) else {}
    unavailable_artifacts = [
        path for path, (_, status, _) in artifacts.items() if status != "AVAILABLE"
    ]
    final_acceptance = {
        "schema_version": "phase07-final-acceptance.v1",
        "ENGINEERING_STATUS": {
            "status": "PARTIAL",
            "evidence": {
                "execution_trace_count": model_summary["trace_count"],
                "recorded_failure_code_count": len(engineering_failures),
                "reviewed_roadmap_status": roadmap_data.get("status", "UNAVAILABLE"),
            },
            "pending": ["NO_REVIEWED_ROADMAP_SOURCE", "NO_FINAL_ENGINEERING_TEST_OR_DEPLOYMENT_ACCEPTANCE"],
        },
        "REAL_MODEL_STATUS": {
            "status": "UNVERIFIED",
            "evidence": {
                "execution_trace_summary_available": model_summary["trace_count"] > 0,
                "execution_trace_summary_proves_real_model_identity_or_content_provenance": False,
                "provider_billed_cost_status": model_summary.get("provider_billed_cost_status", "UNKNOWN"),
            },
            "pending": ["VERIFIED_REAL_MODEL_IDENTITY_AND_CAPABILITY_EVIDENCE_MISSING", "CONTENT_TO_MODEL_PROVENANCE_MISSING"],
        },
        "NOVEL_COMPLETION_STATUS": {
            "status": "PARTIAL",
            "scope": "DRAFT_COMPLETENESS_THRESHOLD_ONLY",
            "evidence": {
                "exported_chapter_count": len(chapters),
                "total_stored_word_count": total_word_count,
                "required_chapter_count": 12,
                "minimum_word_count": 30000,
                "draft_threshold_met": draft_threshold_met,
                "complete_export_quality_gate_passed": True,
            },
            "pending": ["VERIFIED_REAL_MODEL_CONTENT_PROVENANCE_MISSING", "RECORDED_LITERARY_REVISION_EVIDENCE_MISSING"],
        },
        "NARRATIVE_CONSISTENCY_STATUS": {
            "status": "PARTIAL",
            "evidence": {
                "timeline_world_time_coverage_status": continuity_coverage.get("status", "UNVERIFIABLE"),
                "active_scene_timeline_event_count": continuity_coverage.get("active_scene_timeline_event_count", 0),
                "foreshadowing_status_counts": foreshadowing_status_counts,
                "complete_export_quality_gate_passed": True,
            },
            "pending": ["WHOLE_BOOK_HUMAN_CONTINUITY_REVIEW_MISSING", "FORESHADOWING_PAYOFF_EVIDENCE_REVIEW_MISSING"],
        },
        "LITERARY_QUALITY_STATUS": {
            "status": "PARTIAL" if verified_assessment_count else "UNVERIFIED",
            "evidence": {
                "current_pass_assessment_count": verified_assessment_count,
                "exported_chapter_count": len(chapters),
                "assessments_are_reader_scores": False,
            },
            "pending": ["HUMAN_LITERARY_REVIEW_MISSING", "RECORDED_BEFORE_AFTER_REVISION_EVIDENCE_MISSING"],
        },
        "EXPORT_STATUS": {
            "status": "PARTIAL" if unavailable_artifacts else "COMPLETE",
            "evidence": {
                "complete_export_quality_gate_passed": True,
                "included_manuscript_formats": ["md", "txt"],
                "unavailable_artifact_paths": unavailable_artifacts,
            },
            "pending": ["REQUIRED_DELIVERY_ARTIFACTS_UNAVAILABLE"] if unavailable_artifacts else [],
        },
    }
    artifacts["reports/final-acceptance.json"] = (final_acceptance, "AVAILABLE", None)

    archive = io.BytesIO()
    manifest_files: dict[str, dict[str, object]] = {}
    missing_files: list[str] = []
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as output:
        for manuscript_format, payload in (
            (format, manuscript_bytes), (alternate_format, alternate_manuscript_bytes),
        ):
            manuscript_path = f"manuscript/manuscript.{manuscript_format}"
            output.writestr(manuscript_path, payload)
            manifest_files[manuscript_path] = {
                "status": "AVAILABLE",
                "generated_at": generated_at,
                "source_freshness": "READ_AT_EXPORT",
                "sha256": hashlib.sha256(payload).hexdigest(),
                "source_fingerprint": chapter_source_fingerprint,
            }
        for path, (data, status, fingerprint) in artifacts.items():
            payload = _delivery_json_bytes(_safe_delivery_value(data))
            output.writestr(path, payload)
            manifest_files[path] = {
                "status": status,
                "generated_at": generated_at,
                "source_freshness": "READ_AT_EXPORT" if status == "AVAILABLE" else "UNAVAILABLE",
                "sha256": hashlib.sha256(payload).hexdigest(),
                "source_fingerprint": fingerprint,
            }
            if status != "AVAILABLE":
                missing_files.append(path)
        manifest = {
            "schema_version": "tidal-echo-phase07-delivery.v1",
            "exported_at": generated_at,
            "project_id": project_id,
            "project_name": project.name,
            "manuscript_format": format,
            "requested_format": format,
            "included_manuscript_formats": ["md", "txt"],
            "chapter_count": len(chapters),
            "manuscript_quality_gate": "PASSED_CURRENT_ASSESSMENT_FOR_ALL_SELECTED_CHAPTERS",
            "consistency": "independent_api_reads",
            "manuscript_format_consistency": "single_gate_checked_chapter_snapshot",
            "freshness_semantics": "每项是在打包时独立读取；不保证跨来源原子快照。",
            "source_manuscript_manifest": source_manifest,
            "files": manifest_files,
            "missing_files": missing_files,
            "sensitive_data_policy": "仅导出字段白名单和脱敏摘要；模型运行报告不包含账本、凭据、提示词、响应正文、请求标识或供应商账单金额。",
        }
        output.writestr("manifest.json", _delivery_json_bytes(manifest))

    return Response(
        content=archive.getvalue(),
        media_type="application/zip",
        headers={
            "Content-Disposition": "attachment; filename=phase07-delivery.zip",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Manuscript-Chapters": str(len(chapters)),
        },
    )


def _author_guided_task_matches_draft(db: Session, draft: ChapterWriterDraft | None, project_id: str, chapter_number: int) -> bool:
    task_context = (draft.source_manifest or {}).get("planning_task") or {} if draft else {}
    if not isinstance(task_context, dict):
        return False
    task_id = task_context.get("chapter_plan_id")
    task = db.get(StoryPlanChapter, task_id) if task_id else None
    plan = db.get(StoryPlan, task.plan_id) if task else None
    return bool(
        task
        and task.project_id == project_id
        and task.number == chapter_number
        and task.plan_id == task_context.get("plan_id")
        and plan
        and plan.project_id == project_id
        and plan.status in {StoryPlanStatus.APPROVED, StoryPlanStatus.ARCHIVED}
    )


@router.get("/projects/{project_id}/manuscript")
def export_manuscript(
    project_id: str,
    format: Literal["txt", "md"] = "txt",
    volume_id: str | None = None,
    approved_only: bool = False,
    complete: bool = False,
    db: Session = Depends(get_db),
):
    project = require_project(db, project_id)
    if complete and volume_id:
        raise HTTPException(status_code=422, detail={"code": "MANUSCRIPT_COMPLETE_SCOPE_UNSUPPORTED", "message": "完整导出仅支持全书范围。"})
    volume = db.get(VolumeContract, volume_id) if volume_id else None
    if volume_id and (not volume or volume.project_id != project_id):
        raise HTTPException(status_code=404, detail="Volume not found")
    if complete:
        book_contract = db.scalar(select(BookContract).where(BookContract.project_id == project_id))
        plan = None
        if book_contract:
            proposal = db.scalar(select(BookCompletionProposal).where(
                BookCompletionProposal.project_id == project_id,
                BookCompletionProposal.book_contract_id == book_contract.id,
                BookCompletionProposal.status == BookCompletionProposalStatus.COMPLETED,
            ).order_by(BookCompletionProposal.generated_at.desc(), BookCompletionProposal.id.desc()).limit(1))
            validation = ((proposal.main_conflict_status or {}).get("_validation") or {}) if proposal else {}
            final_volume = db.get(VolumeContract, validation.get("volume_id")) if validation.get("volume_id") else None
            from ..author_guided_volume import AuthorGuidedVolumeService

            completion_service = AuthorGuidedVolumeService()
            boundary_error = completion_service.book_completion_boundary_error(db, book_contract, final_volume) if final_volume else None
            if (
                str(getattr(book_contract.status, "value", book_contract.status)) != "COMPLETED"
                or not proposal
                or not final_volume
                or boundary_error
                or not completion_service.completion_proposal_is_current(db, book_contract, proposal)
            ):
                raise HTTPException(status_code=409, detail={
                    "code": "MANUSCRIPT_INCOMPLETE",
                    "message": "作者引导全书导出要求合同完结并有当前有效的完结提案。",
                    "chapters": [],
                    "plan_reason": boundary_error or ("BOOK_COMPLETION_PROPOSAL_MISSING" if not proposal else "COMPLETION_PROPOSAL_STALE"),
                })
            target_chapters = final_volume.actual_chapter_end
            if type(target_chapters) is not int or target_chapters < 1:
                raise HTTPException(status_code=409, detail={
                    "code": "MANUSCRIPT_INCOMPLETE",
                    "message": "作者引导全书的实际终章范围无效。",
                    "chapters": [],
                    "plan_reason": "BOOK_COMPLETION_CHAPTER_RANGE_INVALID",
                })
            plan_numbers = None
        else:
            plan = approved_plan(db, project_id)
            if not plan:
                raise HTTPException(status_code=409, detail={
                    "code": "MANUSCRIPT_INCOMPLETE",
                    "message": "完整导出要求存在当前已审批的章节规划。",
                    "chapters": [],
                })
            framing = plan.framing if isinstance(plan.framing, dict) else {}
            target_chapters = framing.get("target_chapters")
            if type(target_chapters) is not int or not 3 <= target_chapters <= 500:
                raise HTTPException(status_code=409, detail={
                    "code": "MANUSCRIPT_INCOMPLETE",
                    "message": "完整导出要求已审批计划中的 target_chapters 为 3 至 500 的整数。",
                    "chapters": [],
                    "plan_reason": "PLAN_TARGET_CHAPTERS_INVALID",
                })
            plan_numbers = set(db.scalars(
                select(StoryPlanChapter.number).where(StoryPlanChapter.plan_id == plan.id),
            ).all())
        required_numbers = range(1, target_chapters + 1)
        chapters = db.scalars(select(Chapter).where(
            Chapter.project_id == project_id, Chapter.active.is_(True),
        ).order_by(Chapter.number, Chapter.id)).all()
        by_number: dict[int, list[Chapter]] = {}
        for chapter in chapters:
            by_number.setdefault(chapter.number, []).append(chapter)
        if target_chapters > len(by_number):
            next_missing = 1
            for number in sorted(by_number):
                if number == next_missing:
                    next_missing += 1
                elif number > next_missing:
                    break
                if next_missing > target_chapters:
                    break
            raise HTTPException(status_code=409, detail={
                "code": "MANUSCRIPT_INCOMPLETE",
                "message": "完整导出要求实际章节连续覆盖全书范围。",
                "chapters": [{"chapter_number": next_missing, "reasons": ["CHAPTER_MISSING"]}],
            })
        failures: list[dict[str, object]] = []
        for number in required_numbers:
            matches = by_number.get(number, [])
            has_plan_task = number in plan_numbers if plan_numbers is not None else True
            reasons = [] if has_plan_task else ["PLAN_CHAPTER_MISSING"]
            if not matches:
                reasons.append("CHAPTER_MISSING")
                failures.append({"chapter_number": number, "reasons": reasons})
                continue
            if len(matches) != 1:
                reasons.append("CHAPTER_DUPLICATE")
                failures.append({"chapter_number": number, "reasons": reasons})
                continue
            chapter = matches[0]
            if not chapter.content or not chapter.content.strip():
                reasons.append("CHAPTER_CONTENT_EMPTY")
            draft = db.get(ChapterWriterDraft, chapter.current_writer_draft_id) if chapter.current_writer_draft_id else None
            if not draft:
                reasons.append("CURRENT_DRAFT_MISSING")
            elif (
                draft.project_id != project_id
                or draft.chapter_id != chapter.id
                or str(getattr(draft.status, "value", draft.status)) != "ADOPTED"
                or draft.content != chapter.content
                or draft.content_fingerprint != chapter.writer_content_fingerprint
                or draft.writer_context_fingerprint != chapter.writer_context_fingerprint
                or draft.word_count != chapter.word_count
            ):
                reasons.append("CURRENT_DRAFT_MISMATCH")
            if book_contract and not _author_guided_task_matches_draft(db, draft, project_id, number):
                reasons.append("PLAN_CHAPTER_MISSING")
            assessment = db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id) if chapter.current_quality_assessment_id else None
            if chapter.quality_status != "PASS" or not assessment:
                reasons.append("CURRENT_PASS_ASSESSMENT_MISSING")
            elif (
                assessment.project_id != project_id
                or assessment.chapter_id != chapter.id
                or not assessment.active
                or str(getattr(assessment.status, "value", assessment.status)) != "PASS"
                or not draft
                or assessment.writer_draft_id != draft.id
                or assessment.content_fingerprint != draft.content_fingerprint
                or chapter.quality_content_fingerprint != assessment.content_fingerprint
            ):
                reasons.append("CURRENT_PASS_ASSESSMENT_MISMATCH")
            else:
                if not QualityAssessmentFreshnessChecker().check(db, assessment, require_current=True)["fresh"]:
                    reasons.append("CURRENT_PASS_ASSESSMENT_STALE")
                else:
                    try:
                        QualityAssessmentAudit().audit(db, assessment.id)
                    except QualityDomainError:
                        reasons.append("CURRENT_PASS_ASSESSMENT_INVALID")
            if reasons:
                failures.append({"chapter_number": number, "reasons": reasons})
        for number in sorted(number for number in by_number if number not in required_numbers):
            failures.append({"chapter_number": number, "reasons": ["CHAPTER_OUT_OF_RANGE"]})
        if failures:
            raise HTTPException(status_code=409, detail={
                "code": "MANUSCRIPT_INCOMPLETE",
                "message": "完整导出要求当前已审批规划中的每章均有当前正文和有效通过审校。",
                "chapters": failures,
            })
        selected = [by_number[number][0] for number in required_numbers]
    else:
        chapters = db.scalars(select(Chapter).where(
            Chapter.project_id == project_id, Chapter.active.is_(True),
            Chapter.content.is_not(None),
        ).order_by(Chapter.number, Chapter.id)).all()
        ranges = volume_chapter_ranges(db, volume) if volume else None
        selected = []
        for chapter in chapters:
            if not chapter.content.strip() or (ranges is not None and not any(start <= chapter.number <= end for start, end in ranges)):
                continue
            if approved_only:
                assessment = db.get(ChapterQualityAssessment, chapter.current_quality_assessment_id) if chapter.current_quality_assessment_id else None
                if assessment and (assessment.project_id != project_id or assessment.chapter_id != chapter.id):
                    continue
                if chapter.quality_status != "PASS" or not assessment or str(getattr(assessment.status, "value", assessment.status)) != "PASS" or not assessment.active:
                    continue
                if not QualityAssessmentFreshnessChecker().check(db, assessment, require_current=True)["fresh"]:
                    continue
                try:
                    QualityAssessmentAudit().audit(db, assessment.id)
                except QualityDomainError:
                    continue
            selected.append(chapter)
    if not selected:
        raise HTTPException(status_code=409, detail={"code": "MANUSCRIPT_EMPTY", "message": "当前范围没有可导出的正文，请先保存正文或调整批准稿筛选。"})
    title = project.name + (f" · {volume.title or f'第 {volume.volume_number} 卷'}" if volume else "")
    manuscript_bytes = _render_manuscript_bytes(
        title,
        [(chapter.number, chapter.title, chapter.content) for chapter in selected],
        format,
    )
    if complete:
        manifest = {
            "manifest_version": 1,
            "chapter_count": target_chapters,
            "format": format,
            "manuscript_sha256": hashlib.sha256(manuscript_bytes).hexdigest(),
            "chapters": [
                {
                    "chapter_number": chapter.number,
                    "chapter_id": chapter.id,
                    "draft_id": chapter.current_writer_draft_id,
                    "assessment_id": chapter.current_quality_assessment_id,
                    "sha256": hashlib.sha256(chapter.content.strip().encode("utf-8")).hexdigest(),
                }
                for chapter in selected
            ],
        }
        archive = io.BytesIO()
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as output:
            output.writestr(f"manuscript.{format}", manuscript_bytes)
            output.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2).encode("utf-8"))
        title = project.name
        filename = title.replace("\r", " ").replace("\n", " ")[:120] + ".zip"
        return Response(
            content=archive.getvalue(), media_type="application/zip",
            headers={
                "Content-Disposition": f"attachment; filename=manuscript.zip; filename*=UTF-8''{quote(filename, safe='')}",
                "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                "X-Manuscript-Chapters": str(target_chapters),
            },
        )
    filename = title.replace("\r", " ").replace("\n", " ")[:120] + f".{format}"
    return Response(
        content=manuscript_bytes, media_type="text/markdown" if format == "md" else "text/plain",
        headers={
            "Content-Disposition": f"attachment; filename=manuscript.{format}; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "X-Manuscript-Chapters": str(len(selected)),
        },
    )
