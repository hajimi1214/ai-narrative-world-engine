from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auto_director import AutoDirectorError, AutoDirectorOrchestrator, enum_value, fingerprint, score_direction
from ..api_types import AuthorControlReturnPayload, AutoDirectorResumePayload, AutoDirectorRunCreatePayload, DirectionSelectionPayload
from ..models import AutoDirectorRun, AutoDirectorRunStatus, AutoDirectorStage, AutoDirectorStep, AutoDirectorStepStatus, Project
from ..author_recovery import recovery_payload, revoke_claim
from ..author_recovery import budget_usage, configured_token_budget
from ..tidal_echo_connection import preview_capability_reservation
from ..world_resolution import AUTHOR_ACCEPTED_UNRESOLVED_MODE, AUTHOR_ACCEPTED_UNRESOLVED_REASON
from .common import get_db, require_author_takeover_returned, require_project, require_project_automation_control_returned, validate_pov_character

router = APIRouter(tags=["auto-director"])


def _run_or_404(db: Session, project_id: str, run_id: str, *, for_update: bool = False) -> AutoDirectorRun:
    require_project(db, project_id)
    run = (db.scalar(select(AutoDirectorRun).where(
        AutoDirectorRun.id == run_id, AutoDirectorRun.project_id == project_id,
    ).with_for_update()) if for_update else db.get(AutoDirectorRun, run_id))
    if not run or run.project_id != project_id:
        raise HTTPException(status_code=404, detail="Auto director run not found")
    return run


def _retry_checkpoint(db: Session, run: AutoDirectorRun) -> AutoDirectorStep | None:
    """Resolve one failed checkpoint, never sum unrelated historical failures."""
    recorded_id = (run.context or {}).get("failed_step_id")
    recorded = db.get(AutoDirectorStep, recorded_id) if recorded_id else None
    failed_statuses = {AutoDirectorStepStatus.FAILED, AutoDirectorStepStatus.BLOCKED}
    if recorded and recorded.run_id == run.id and recorded.status in failed_statuses:
        return recorded
    if run.status not in {AutoDirectorRunStatus.FAILED, AutoDirectorRunStatus.BLOCKED}:
        return None
    # Older runs have no recorded checkpoint ID. The most recent failure is
    # their recovery point; attempts on that row are the persisted budget.
    failures = db.scalars(select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id, AutoDirectorStep.status.in_(failed_statuses)).order_by(AutoDirectorStep.completed_at.desc(), AutoDirectorStep.updated_at.desc(), AutoDirectorStep.created_at.desc(), AutoDirectorStep.id.desc())).all()
    stage_hint = (run.context or {}).get("worker_stage") or (run.context or {}).get("failed_stage")
    hinted = next((step for step in failures if enum_value(step.stage) == stage_hint), None)
    if hinted:
        return hinted
    # SQLite's legacy timestamps have second precision. When several old
    # failures tie, a current chapter is a stronger signal than random UUIDs.
    if run.current_chapter_id:
        chapter_step = next((step for step in failures if step.stage == AutoDirectorStage.CHAPTER_EXECUTION), None)
        if chapter_step:
            return chapter_step
    return failures[0] if failures else None


def _retry_limit_reached(run: AutoDirectorRun, checkpoint: AutoDirectorStep | None) -> bool:
    configured = (run.settings or {}).get("max_retries", 2)
    maximum = int(configured if configured is not None else 2)
    # attempt 1 is the initial generation; max_retries counts recoveries.
    budget_retries = int((checkpoint.token_usage or {}).get("budget_extension_retries", 0) or 0) if checkpoint else 0
    return checkpoint is not None and checkpoint.attempt - budget_retries > maximum


def _apply_chapter_continuation_guidance(run: AutoDirectorRun, payload: AutoDirectorResumePayload | None, context: dict) -> None:
    if not payload or payload.chapter_continuation_guidance is None:
        return
    guidance = payload.chapter_continuation_guidance.strip()
    chapter_number = int(context.get("current_chapter_number") or 0)
    if not guidance:
        raise HTTPException(status_code=422, detail={"code": "CHAPTER_CONTINUATION_GUIDANCE_REQUIRED"})
    if chapter_number < 1:
        raise HTTPException(status_code=409, detail={"code": "CHAPTER_CONTINUATION_CHECKPOINT_MISSING"})
    context["chapter_continuation_guidance"] = guidance
    context["chapter_continuation_guidance_chapter"] = chapter_number


def _apply_author_unresolved_world_policy(
    run: AutoDirectorRun,
    payload: AutoDirectorResumePayload | None,
    context: dict,
) -> None:
    if not payload or payload.allow_unresolved_world_resolution is None:
        return
    if not payload.allow_unresolved_world_resolution:
        context.pop("author_unresolved_world_resolution_policy", None)
        return

    chapter_number = int(context.get("current_chapter_number") or 0)
    guidance = (payload.chapter_continuation_guidance or "").strip()
    if chapter_number < 1:
        raise HTTPException(status_code=409, detail={"code": "CHAPTER_CONTINUATION_CHECKPOINT_MISSING"})
    if not guidance or context.get("chapter_continuation_guidance_chapter") != chapter_number:
        raise HTTPException(status_code=422, detail={"code": "UNRESOLVED_WORLD_POLICY_REQUIRES_CHAPTER_GUIDANCE"})
    branch_id = context.get("chapter_world_branch_id")
    plan_id = context.get("plan_id")
    if run.run_mode not in {"AUTHOR_GUIDED_VOLUME", "FULL_AUTO"} or not branch_id or not plan_id:
        raise HTTPException(status_code=409, detail={"code": "UNRESOLVED_WORLD_POLICY_REQUIRES_CHAPTER_BRANCH"})

    context["author_unresolved_world_resolution_policy"] = {
        "chapter_number": chapter_number,
        "plan_id": plan_id,
        "branch_id": branch_id,
        "mode": AUTHOR_ACCEPTED_UNRESOLVED_MODE,
        "reason_code": AUTHOR_ACCEPTED_UNRESOLVED_REASON,
        "authorized_at": datetime.utcnow().isoformat(),
    }


def _payload(db: Session, run: AutoDirectorRun, *, step_limit: int | None = None) -> dict:
    step_query = select(AutoDirectorStep).where(AutoDirectorStep.run_id == run.id)
    if step_limit is None:
        steps = db.scalars(step_query.order_by(AutoDirectorStep.created_at, AutoDirectorStep.id)).all()
    else:
        steps = list(reversed(db.scalars(step_query.order_by(AutoDirectorStep.created_at.desc(), AutoDirectorStep.id.desc()).limit(step_limit)).all()))
    return {
        "id": run.id, "project_id": run.project_id, "status": enum_value(run.status), "current_stage": enum_value(run.current_stage),
        "current_chapter_id": run.current_chapter_id, "run_mode": run.run_mode, "pause_reason": run.pause_reason,
        "next_action": run.next_action, "idempotency_key": run.idempotency_key, "token_usage": run.token_usage or {},
        "recovery": recovery_payload(run),
        "usage_metrics": {"calls": run.total_calls, "prompt_tokens": run.prompt_tokens, "completion_tokens": run.completion_tokens, "total_tokens": run.total_tokens, "unknown_usage_calls": int((run.token_usage or {}).get("unknown_usage_calls") or 0), "reserved_tokens": int((run.context or {}).get("recovery_reserved_tokens") or 0), "usage_status": (run.token_usage or {}).get("usage_status", "NOT_SENT"), "latency_ms": run.latency_ms, "provider": ",".join(run.token_usage.get("providers", [])) or None, "model": ",".join(run.token_usage.get("models", [])) or None, "estimated_cost": run.estimated_cost, "cost_status": run.cost_status},
        "settings": run.settings or {}, "context": run.context or {}, "created_at": run.created_at.isoformat() if run.created_at else None,
        "updated_at": run.updated_at.isoformat() if run.updated_at else None, "completed_at": run.completed_at.isoformat() if run.completed_at else None,
        "steps": [{"id": s.id, "stage": enum_value(s.stage), "status": enum_value(s.status), "attempt": s.attempt, "input_fingerprint": s.input_fingerprint, "output_artifact_id": s.output_artifact_id, "output_payload": s.output_payload or {}, "error_code": s.error_code, "error_summary": s.error_summary, "token_usage": s.token_usage or {}, "usage_metrics": {"calls": s.calls, "prompt_tokens": s.prompt_tokens, "completion_tokens": s.completion_tokens, "total_tokens": s.total_tokens, "unknown_usage_calls": int((s.token_usage or {}).get("unknown_usage_calls") or 0), "usage_status": (s.token_usage or {}).get("usage_status", "NOT_SENT"), "latency_ms": s.latency_ms, "provider": s.provider, "model": s.model, "estimated_cost": s.estimated_cost, "cost_status": s.cost_status}, "started_at": s.started_at.isoformat() if s.started_at else None, "completed_at": s.completed_at.isoformat() if s.completed_at else None} for s in steps],
    }


@router.post("/projects/{project_id}/auto-director/runs", status_code=status.HTTP_201_CREATED)
def create_run(project_id: str, payload: AutoDirectorRunCreatePayload, db: Session = Depends(get_db)):
    project = require_project(db, project_id)
    idempotency_key = payload.idempotency_key or f"auto-{project_id}-{fingerprint(payload.model_dump())}"
    existing = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id, AutoDirectorRun.idempotency_key == idempotency_key))
    if existing:
        return _payload(db, existing)
    require_project_automation_control_returned(db, project_id)
    validate_pov_character(db, project_id, payload.pov_character_id)
    if payload.name and project.name == "未命名小说": project.name = payload.name
    if payload.inspiration: project.story_seed = payload.inspiration
    try:
        run = AutoDirectorOrchestrator().create(db, project, payload); db.commit(); db.refresh(run)
        return _payload(db, run)
    except Exception as exc:
        db.rollback()
        code = getattr(exc, "code", None) or "AUTO_DIRECTOR_CREATE_FAILED"
        raise HTTPException(status_code=502, detail={"code": code, "message": str(exc)}) from exc


@router.get("/projects/{project_id}/auto-director/runs/{run_id}")
def get_run(project_id: str, run_id: str, db: Session = Depends(get_db)):
    return _payload(db, _run_or_404(db, project_id, run_id))


@router.get("/projects/{project_id}/auto-director/runs")
def list_runs(project_id: str, limit: int = Query(default=20, ge=1, le=50), step_limit: int | None = Query(default=None, ge=1, le=100), db: Session = Depends(get_db)):
    require_project(db, project_id)
    return [_payload(db, run, step_limit=step_limit) for run in db.scalars(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id).order_by(AutoDirectorRun.created_at.desc(), AutoDirectorRun.id.desc()).limit(limit)).all()]


@router.get("/projects/{project_id}/auto-director/runs/{run_id}/resume-preflight")
def resume_preflight(
    project_id: str,
    run_id: str,
    provider: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    provider_retry_limit: int | None = Query(default=None, ge=0),
    estimated_input_tokens: int | None = Query(default=None, ge=0),
    max_output_tokens: int | None = Query(default=None, ge=1),
    db: Session = Depends(get_db),
):
    run = _run_or_404(db, project_id, run_id)
    resume_block_reason = None
    project_runs = db.scalars(select(AutoDirectorRun).where(AutoDirectorRun.project_id == project_id))
    for project_run in project_runs:
        context = project_run.context or {}
        if project_run.pause_reason != "AUTHOR_TAKEOVER" and not context.get("author_control_return_required"):
            continue
        try:
            require_author_takeover_returned(project_run)
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            if detail.get("code") != "AUTHOR_CONTROL_RETURN_REQUIRED":
                raise
            resume_block_reason = detail["code"]
            break
    run_status = enum_value(run.status)
    lease_until = run.worker_lease_until
    if lease_until and lease_until.tzinfo is None:
        lease_until = lease_until.replace(tzinfo=timezone.utc)
    worker_lease_active = bool(
        run.worker_claim_token
        and lease_until
        and lease_until > datetime.now(timezone.utc)
    )

    spend_preflight = {
        "eligible": False,
        "reason_code": "SPEND_CONTROL_UNAVAILABLE",
        "exact_reservation_available": False,
        "spend_control_status": "UNAVAILABLE",
        "price_schedule_fresh": False,
        "unknown_usage_reservation_held": False,
        "in_flight_call": False,
        "limit_cny": None,
        "estimated_cny": None,
        "reserved_cny": None,
        "remaining_cny": None,
        "request_reserve_cny": None,
    }
    if resume_block_reason:
        spend_preflight["reason_code"] = resume_block_reason
    workspace_value = None if resume_block_reason else os.getenv("TIDAL_ECHO_WORKSPACE_ROOT")
    if workspace_value:
        workspace = Path(workspace_value).resolve()
        try:
            summary = json.loads((workspace / "workspace-summary.json").read_text(encoding="utf-8"))
            if isinstance(summary, dict) and summary.get("project_id") == project_id:
                spend_preflight = preview_capability_reservation(
                    workspace,
                    project_id=project_id,
                    provider=provider,
                    base_url=base_url,
                    model=model,
                    provider_retry_limit=provider_retry_limit,
                    estimated_input_tokens=estimated_input_tokens,
                    max_output_tokens=max_output_tokens,
                )
        except (OSError, KeyError, TypeError, ValueError, OverflowError, AttributeError, json.JSONDecodeError):
            pass

    return {
        "run_status": run_status,
        "run_stage": enum_value(run.current_stage),
        "status_allows_resume_attempt": resume_block_reason is None and run_status not in {
            AutoDirectorRunStatus.RUNNING.value,
            AutoDirectorRunStatus.COMPLETED.value,
        },
        "resume_block_reason": resume_block_reason,
        "worker_lease_active": worker_lease_active,
        "spend_preflight": spend_preflight,
        "side_effects": "NONE; this endpoint does not resume a run or create a spend reservation.",
        "limitation": "A passing single-request preview is a point-in-time estimate only; the Recorder must reserve each real request atomically, and it does not guarantee budget for later run steps.",
    }


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/pause")
def pause_run(project_id: str, run_id: str, payload: dict | None = None, db: Session = Depends(get_db)):
    run = _run_or_404(db, project_id, run_id, for_update=True)
    if run.pause_reason == "AUTHOR_TAKEOVER":
        return _payload(db, run)
    revoke_claim(run); run.context = {**(run.context or {}), "resume_stage": enum_value(run.current_stage), "stop_requested": True}; run.status = AutoDirectorRunStatus.PAUSED; run.current_stage = AutoDirectorStage.PAUSED; run.pause_reason = (payload or {}).get("reason", "USER_PAUSED"); run.next_action = "点击继续恢复自动导演。"; db.commit(); return _payload(db, run)


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/resume")
def resume_run(project_id: str, run_id: str, payload: AutoDirectorResumePayload | None = Body(default=None), db: Session = Depends(get_db)):
    require_project_automation_control_returned(db, project_id)
    run = _run_or_404(db, project_id, run_id, for_update=True)
    require_author_takeover_returned(run)
    if run.status == AutoDirectorRunStatus.COMPLETED:
        raise HTTPException(status_code=409, detail={"code": "RUN_ALREADY_COMPLETED"})
    if run.status == AutoDirectorRunStatus.RUNNING:
        return _payload(db, run)
    if run.run_mode == "AUTHOR_GUIDED_VOLUME" and payload and payload.max_retries is not None:
        raise HTTPException(status_code=409, detail={
            "code": "AUTHOR_GUIDED_RUN_RETRY_LIMIT_MANAGED_BY_DEDICATED_ROUTE",
            "message": "作者卷级运行不能通过通用恢复接口调整重试上限。",
        })
    revoke_claim(run)
    if payload and payload.max_retries is not None:
        settings = dict(run.settings or {})
        settings["max_retries"] = payload.max_retries
        run.settings = settings
    if payload and payload.max_repairs is not None:
        repair_steps = db.scalars(select(AutoDirectorStep).where(
            AutoDirectorStep.run_id == run.id,
            AutoDirectorStep.stage == AutoDirectorStage.QUALITY_REPAIR,
            AutoDirectorStep.status == AutoDirectorStepStatus.COMMITTED,
        )).all()
        completed_repairs = sum(
            1 for step in repair_steps
            if (step.output_payload or {}).get("draft_id") or (step.output_payload or {}).get("rejected_draft_id")
        )
        if payload.max_repairs < completed_repairs:
            raise HTTPException(status_code=422, detail={
                "code": "MAX_REPAIRS_BELOW_COMPLETED_ATTEMPTS",
                "completed_repairs": completed_repairs,
            })
        settings = dict(run.settings or {})
        settings["max_repairs"] = payload.max_repairs
        run.settings = settings
    if run.pause_reason == "TOKEN_BUDGET_EXCEEDED" and (not payload or payload.max_tokens is None):
        current_budget = configured_token_budget(run)
        used_tokens = budget_usage(run)
        raise HTTPException(status_code=409, detail={
            "code": "TOKEN_BUDGET_INCREASE_REQUIRED",
            "message": "Token 预算已到上限。请填写更高的新预算后从已保存检查点继续。",
            "current_budget": current_budget,
            "used_tokens": used_tokens,
            "reserved_tokens": int((run.context or {}).get("recovery_reserved_tokens") or 0),
        })
    requested_token_budget = payload.max_tokens if payload else None
    if requested_token_budget is not None:
        current_budget = configured_token_budget(run)
        used_tokens = budget_usage(run)
        if requested_token_budget <= max(current_budget, used_tokens):
            raise HTTPException(status_code=422, detail={
                "code": "TOKEN_BUDGET_MUST_INCREASE",
                "message": "新 token 预算必须高于当前预算和已确认用量及预留量。",
                "current_budget": current_budget,
                "used_tokens": used_tokens,
            })
        settings = dict(run.settings or {})
        settings["max_tokens"] = requested_token_budget
        run.settings = settings
        if run.pause_reason == "TOKEN_BUDGET_EXCEEDED":
            run.pause_reason = None
            run.recovery_error_code = None
            run.next_action = f"Token 预算已提高到 {requested_token_budget:,}；将从已保存检查点继续。"
            budget_checkpoint = _retry_checkpoint(db, run)
            if budget_checkpoint:
                usage = dict(budget_checkpoint.token_usage or {})
                usage["budget_extension_retries"] = int(usage.get("budget_extension_retries", 0) or 0) + 1
                budget_checkpoint.token_usage = usage
    if _retry_checkpoint(db, run) is not None:
        # Preserve author-guided continuations while applying the existing retry-cap check.
        return _retry_run(project_id, run_id, db=db, payload=payload, allow_author_guided=True)
    if run.current_stage == AutoDirectorStage.PAUSED:
        run.current_stage = AutoDirectorStage(run.context.get("resume_stage", "DIRECTION_SELECTION" if not run.context.get("selected_direction") else "CAST_PREPARATION"))
    context = dict(run.context or {})
    _apply_chapter_continuation_guidance(run, payload, context)
    _apply_author_unresolved_world_policy(run, payload, context)
    context["stop_requested"] = False
    if context.get("run_budget_reached"):
        context.update({"adopted_this_run": 0, "generated_this_run": 0, "processed_this_run": 0, "run_budget_reached": False})
    run.status = AutoDirectorRunStatus.RUNNING; run.context = context; run.pause_reason = None
    run.next_action = "已加入本地自动导演队列，等待 worker 继续。"; db.commit(); return _payload(db, run)


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/retry")
def retry_run(project_id: str, run_id: str, db: Session = Depends(get_db), payload: AutoDirectorResumePayload | None = Body(default=None)):
    return _retry_run(project_id, run_id, db=db, payload=payload)


def _retry_run(
    project_id: str,
    run_id: str,
    *,
    db: Session,
    payload: AutoDirectorResumePayload | None,
    allow_author_guided: bool = False,
):
    require_project_automation_control_returned(db, project_id)
    run = db.scalar(select(AutoDirectorRun).where(AutoDirectorRun.id == run_id, AutoDirectorRun.project_id == project_id).with_for_update())
    if not run:
        raise HTTPException(status_code=404, detail="Auto director run not found")
    require_author_takeover_returned(run)
    if run.status == AutoDirectorRunStatus.COMPLETED:
        raise HTTPException(status_code=409, detail={"code": "RUN_ALREADY_COMPLETED", "message": "已采用正文的运行不可重新生成。"})
    if run.status == AutoDirectorRunStatus.RUNNING:
        return _payload(db, run)
    if run.run_mode == "AUTHOR_GUIDED_VOLUME" and not allow_author_guided:
        raise HTTPException(status_code=409, detail={
            "code": "AUTHOR_GUIDED_RUN_RETRY_REQUIRES_DEDICATED_ROUTE",
            "message": "作者卷级运行请使用作者卷级重试接口。",
        })
    if run.pause_reason == "TOKEN_BUDGET_EXCEEDED":
        raise HTTPException(status_code=409, detail={"code": "TOKEN_BUDGET_INCREASE_REQUIRED", "message": "Token 预算已到上限。请使用继续操作提交更高预算。", "used_tokens": budget_usage(run), "current_budget": configured_token_budget(run)})
    revoke_claim(run)
    if payload and payload.max_retries is not None:
        settings = dict(run.settings or {})
        settings["max_retries"] = payload.max_retries
        run.settings = settings
    checkpoint = _retry_checkpoint(db, run)
    retry_stage = checkpoint.stage if checkpoint else None
    if _retry_limit_reached(run, checkpoint):
        run.status = AutoDirectorRunStatus.BLOCKED; run.current_stage = AutoDirectorStage.BLOCKED; run.pause_reason = "MAX_RETRIES_REACHED"; run.next_action = "请接管运行或重新规划。"; db.commit(); return _payload(db, run)
    context = dict(run.context or {})
    _apply_chapter_continuation_guidance(run, payload, context)
    _apply_author_unresolved_world_policy(run, payload, context)
    context["stop_requested"] = False
    if context.get("run_budget_reached"):
        context.update({"adopted_this_run": 0, "generated_this_run": 0, "processed_this_run": 0, "run_budget_reached": False})
    run.status = AutoDirectorRunStatus.RUNNING; run.context = context; run.pause_reason = None
    if run.current_stage == AutoDirectorStage.DIRECTION_SELECTION:
        run.context = {**(run.context or {}), "directions": [], "regenerate_nonce": datetime.utcnow().isoformat()}
        run.current_stage = AutoDirectorStage.FRAMING
        run.pause_reason = None
    if run.current_stage in {AutoDirectorStage.FAILED, AutoDirectorStage.BLOCKED}:
        run.current_stage = retry_stage or (AutoDirectorStage.CHAPTER_EXECUTION if run.current_chapter_id else AutoDirectorStage.FRAMING)
    elif run.current_stage == AutoDirectorStage.PAUSED and retry_stage is not None:
        run.current_stage = retry_stage
    run.next_action = "已加入本地自动导演队列，等待 worker 重试。"; db.commit(); return _payload(db, run)


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/takeover")
def takeover_run(project_id: str, run_id: str, db: Session = Depends(get_db)):
    db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    run = _run_or_404(db, project_id, run_id, for_update=True)
    revoke_claim(run)
    context = dict(run.context or {})
    context.pop("author_control_returned_at", None)
    context.pop("author_control_return_confirmation", None)
    context["author_control_return_required"] = True
    if run.current_stage != AutoDirectorStage.PAUSED:
        context["resume_stage"] = enum_value(run.current_stage)
    run.context = {**context, "stop_requested": True}
    run.status = AutoDirectorRunStatus.PAUSED
    run.current_stage = AutoDirectorStage.PAUSED
    run.pause_reason = "AUTHOR_TAKEOVER"
    run.next_action = "作者已接管，可从现有检查点进入手动工作台。"
    db.commit()
    return _payload(db, run)


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/return-control")
def return_run_control(project_id: str, run_id: str, payload: AuthorControlReturnPayload, db: Session = Depends(get_db)):
    db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    run = _run_or_404(db, project_id, run_id, for_update=True)
    takeover_pending = run.pause_reason == "AUTHOR_TAKEOVER" or (run.context or {}).get("author_control_return_required") is True
    if run.status != AutoDirectorRunStatus.PAUSED or not takeover_pending:
        raise HTTPException(status_code=409, detail={"code": "AUTHOR_TAKEOVER_NOT_ACTIVE"})
    context = dict(run.context or {})
    if (context.get("author_control_return_required") or not context.get("author_control_returned_at")
            or context.get("author_control_return_confirmation") != payload.confirmation):
        context["author_control_returned_at"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        context["author_control_return_confirmation"] = payload.confirmation
        context["author_control_return_required"] = False
        run.context = context
        run.next_action = "作者已明确交还控制权；运行仍保持暂停，可从保存的检查点继续。"
        db.commit()
    return _payload(db, run)


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/select-direction")
def select_direction(project_id: str, run_id: str, payload: DirectionSelectionPayload, db: Session = Depends(get_db)):
    require_project_automation_control_returned(db, project_id)
    run = _run_or_404(db, project_id, run_id, for_update=True)
    require_author_takeover_returned(run)
    try:
        choices = run.context.get("directions") or []
        selected = payload.direction or (choices[payload.direction_index or 0] if 0 <= (payload.direction_index or 0) < len(choices) else None)
        if not selected: raise AutoDirectorError("DIRECTION_NOT_FOUND")
        if not score_direction(selected)[1].get("valid"):
            raise AutoDirectorError("DIRECTION_INVALID", "只能采用结构化验证通过的方向。")
        run.context = {**(run.context or {}), "selected_direction": selected, "manual_direction_override": True}
        run.status = AutoDirectorRunStatus.RUNNING; run.current_stage = AutoDirectorStage.CAST_PREPARATION; run.pause_reason = None; run.next_action = "人工方向已保存，worker 将继续。"; db.commit(); return _payload(db, run)
    except AutoDirectorError as exc:
        db.rollback(); raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@router.post("/projects/{project_id}/auto-director/runs/{run_id}/adopt-chapter")
def adopt_chapter(project_id: str, run_id: str, db: Session = Depends(get_db)):
    require_project_automation_control_returned(db, project_id)
    run = _run_or_404(db, project_id, run_id, for_update=True)
    require_author_takeover_returned(run)
    try:
        run = AutoDirectorOrchestrator().adopt_chapter(db, run); db.commit(); return _payload(db, run)
    except Exception as exc:
        db.rollback(); raise HTTPException(status_code=409, detail={"code": getattr(exc, "code", "AUTHOR_ADOPTION_FAILED"), "message": str(exc)}) from exc
