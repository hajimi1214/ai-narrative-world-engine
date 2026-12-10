export function qualityProgress(chapters: unknown): { label: string; complete: boolean } {
  const rows = Array.isArray(chapters)
    ? chapters.filter((chapter): chapter is Record<string, unknown> => Boolean(chapter && typeof chapter === "object"))
    : [];
  const started = rows.filter((chapter) => Boolean(chapter.chapter));
  const completed = started.filter((chapter) => ["PASS", "REPAIR_REQUIRED", "BLOCKED", "FAILED"].includes(String(chapter.quality_status)));
  const passed = completed.filter((chapter) => chapter.quality_status === "PASS").length;
  const running = started.filter((chapter) => chapter.quality_status === "RUNNING").length;
  const stale = started.filter((chapter) => ["STALE", "SUPERSEDED"].includes(String(chapter.quality_status))).length;
  if (completed.length) {
    const rate = Math.round((passed / completed.length) * 100);
    const pending = started.length - completed.length;
    return {
      label: `${rate}% 通过（已审校 ${completed.length} 章）${running ? ` · ${running} 章审校中` : pending ? ` · ${pending} 章待审` : ""}`,
      complete: started.length > 0 && completed.length === started.length && passed === started.length,
    };
  }
  if (running) return { label: `${running} 章审校中`, complete: false };
  if (stale) return { label: `${stale} 章待重新审校`, complete: false };
  return { label: "尚未检查", complete: false };
}

export function nextWorkflowAction(projectId: string, next: { status?: unknown; blocked_reasons?: unknown; task?: { number?: unknown; title?: unknown } } | null | undefined, available = true): { label: string; href: string } {
  if (!available) return { label: "查看章节进度", href: `/projects/${projectId}/chapters` };
  const chapterNumber = next?.task?.number;
  const hasChapterNumber = typeof chapterNumber === "number" && Number.isSafeInteger(chapterNumber) && chapterNumber > 0;
  if (next?.status === "BLOCKED") {
    const reasons = Array.isArray(next.blocked_reasons) ? next.blocked_reasons : [];
    if (hasChapterNumber && reasons.includes("CHAPTER_TASK_NOT_LOCKED")) {
      return { label: `先完成并锁定第 ${chapterNumber} 章任务单`, href: `/projects/${projectId}/planning` };
    }
    if (hasChapterNumber && reasons.includes("CHAPTER_ALREADY_APPROVED")) {
      return { label: `查看第 ${chapterNumber} 章质量状态`, href: `/projects/${projectId}/chapters?chapter_number=${chapterNumber}` };
    }
    if (hasChapterNumber && reasons.includes("CHAPTER_SOURCE_NOT_READY")) {
      return { label: `准备第 ${chapterNumber} 章正文`, href: `/projects/${projectId}/chapters?chapter_number=${chapterNumber}` };
    }
    return hasChapterNumber
      ? { label: `查看第 ${chapterNumber} 章任务状态`, href: `/projects/${projectId}/chapters?chapter_number=${chapterNumber}` }
      : { label: "检查被阻断的章节任务", href: `/projects/${projectId}/chapters` };
  }
  if (next?.status === "READY" && hasChapterNumber) {
    return {
      label: `继续第 ${chapterNumber} 章：${next.task?.title || "打开任务单"}`,
      href: `/projects/${projectId}/chapters?chapter_number=${chapterNumber}`,
    };
  }
  if (next?.status === "PLAN_COMPLETE") {
    return { label: "规划章节已完成：查看章节与质量", href: `/projects/${projectId}/chapters` };
  }
  return {
    label: "启动自动导演：自动生成整书规划与正文",
    href: `/projects/${projectId}/director/auto`,
  };
}
