export function qualityProgress(chapters: unknown, rate: unknown): { label: string; complete: boolean } {
  const qualityStatuses = new Set(["RUNNING", "PASS", "REPAIR_REQUIRED", "BLOCKED", "FAILED", "STALE", "SUPERSEDED"]);
  const hasAssessment = Array.isArray(chapters) && chapters.some((chapter) =>
    chapter && typeof chapter === "object" && qualityStatuses.has((chapter as Record<string, unknown>).quality_status as string),
  );
  const validRate = typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1;
  if (!hasAssessment || !validRate) return { label: "尚未检查", complete: false };
  return { label: `${Math.round(rate * 100)}% 通过`, complete: rate === 1 };
}

export function nextWorkflowAction(projectId: string, next: { status?: unknown; task?: { number?: unknown; title?: unknown } } | null | undefined): { label: string; href: string } {
  if (next?.task?.number) {
    return {
      label: `继续第 ${next.task.number} 章：${next.task.title || "打开任务单"}`,
      href: `/projects/${projectId}/chapters`,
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
