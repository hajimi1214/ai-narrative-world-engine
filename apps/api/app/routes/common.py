"""Shared HTTP-layer helpers; domain rules remain in application services."""
from datetime import datetime
from enum import Enum
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..model_router import ProviderCredentialResolver
from ..models import AutoDirectorRun, Character, Project, ProjectModelConfig


class Payload(BaseModel):
    """Legacy-compatible flexible request envelope for existing endpoints."""

    model_config = ConfigDict(extra="allow")


def get_db():
    # Retain the established API seam used by integration tests and local
    # deployments that replace the session factory before serving requests.
    from .. import api

    db = api.SessionLocal()
    try:
        yield db
    finally:
        db.close()


def serialize(value: Any) -> Any:
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, list):
        return [serialize(item) for item in value]
    if isinstance(value, dict):
        return {key: serialize(item) for key, item in value.items()}
    return value


def record_dict(record: Any) -> dict[str, Any]:
    return {column.name: serialize(getattr(record, column.name)) for column in record.__table__.columns}


def require_project(db: Session, project_id: str) -> Project:
    project = db.get(Project, project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def require_author_takeover_returned(run: Any) -> None:
    _require_author_control_returned(run.pause_reason, run.context or {})


def _require_author_control_returned(pause_reason: str | None, context: dict[str, Any]) -> None:
    if pause_reason != "AUTHOR_TAKEOVER" and not context.get("author_control_return_required"):
        return
    returned_at = context.get("author_control_returned_at")
    if (context.get("author_control_return_required")
            or not isinstance(returned_at, str) or not returned_at.strip()
            or context.get("author_control_return_confirmation") != "RETURN_CONTROL_TO_AUTOMATION"):
        raise HTTPException(status_code=409, detail={
            "code": "AUTHOR_CONTROL_RETURN_REQUIRED",
            "message": "作者接管期间不会自动续写。请先明确交还控制权，再从保存的检查点继续。",
        })


def require_project_automation_control_returned(
    db: Session,
    project_id: str,
    *,
    for_update: bool = True,
) -> None:
    project_query = select(Project).where(Project.id == project_id)
    if for_update:
        project_query = project_query.with_for_update()
    project = db.scalar(project_query)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    query = select(
        AutoDirectorRun.pause_reason,
        AutoDirectorRun.context,
    ).where(AutoDirectorRun.project_id == project_id)
    for pause_reason, context_value in db.execute(query):
        context = context_value or {}
        if pause_reason == "AUTHOR_TAKEOVER" or context.get("author_control_return_required"):
            _require_author_control_returned(pause_reason, context)


def validate_pov_character(db: Session, project_id: str, character_id: str | None) -> None:
    if not character_id:
        return
    character = db.get(Character, character_id)
    if not character or character.project_id != project_id:
        raise HTTPException(status_code=422, detail={
            "code": "WRITER_POV_REQUIRED",
            "message": "叙事视角人物必须属于当前作品。",
        })


def routed_provider(settings, route, db: Session | None = None, project_id: str | None = None):
    from .. import api

    key = ProviderCredentialResolver().generation_key(db, project_id, settings) if db is not None and project_id else None
    config = db.scalar(select(ProjectModelConfig).where(ProjectModelConfig.project_id == project_id)) if db is not None and project_id else None
    timeout = config.request_timeout_seconds if config else None
    retries = config.max_retries if config else 0
    rate_limit = config.rate_limit_per_minute if config else 0
    try:
        return api.get_model_provider(settings, route.provider, route.base_url, key, timeout_seconds=timeout, max_retries=retries, rate_limit_per_minute=rate_limit)
    except TypeError as exc:
        # Existing fake factories from frozen phases accept three arguments.
        if "positional" not in str(exc) and "argument" not in str(exc):
            raise
        return api.get_model_provider(settings, route.provider, route.base_url)
