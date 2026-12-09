"""Download current manuscript text, never unadopted generation candidates."""
import hashlib
import io
import json
from typing import Literal
from urllib.parse import quote
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..authoring import volume_chapter_ranges
from ..models import (
    BookCompletionProposal, BookCompletionProposalStatus, BookContract, Chapter,
    ChapterQualityAssessment, ChapterWriterDraft, StoryPlan, StoryPlanChapter,
    StoryPlanStatus, VolumeContract,
)
from ..planning import approved_plan
from ..quality import QualityAssessmentAudit, QualityAssessmentFreshnessChecker, QualityDomainError
from .common import get_db, require_project

router = APIRouter(tags=["manuscript"])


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
    heading = "# " if format == "md" else ""
    parts = [f"{heading}{title}"]
    for chapter in selected:
        label = chapter.title or f"第 {chapter.number} 章"
        if chapter.title and not chapter.title.startswith(f"第{chapter.number}章") and not chapter.title.startswith(f"第 {chapter.number} 章"):
            label = f"第 {chapter.number} 章 {chapter.title}"
        parts.append(f"{'## ' if format == 'md' else ''}{label}\n\n{chapter.content.strip()}")
    body = "\n\n".join(parts) + "\n"
    manuscript_bytes = body.encode("utf-8-sig")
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
