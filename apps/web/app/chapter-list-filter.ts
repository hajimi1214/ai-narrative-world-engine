type ChapterListRow = {
  number: number;
  title?: unknown;
  quality_status?: unknown;
  task_locked?: unknown;
  chapter?: { status?: unknown } | null;
};

export function filterChapterList<T extends ChapterListRow>(chapters: T[], query: string): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return chapters;
  const numericQuery = normalized.match(/^(?:第\s*)?(\d+)(?:\s*章)?$/)?.[1];
  if (numericQuery) {
    const number = Number(numericQuery);
    return Number.isSafeInteger(number) ? chapters.filter((chapter) => chapter.number === number) : [];
  }
  return chapters.filter((chapter) => {
    const lockStatus = typeof chapter.task_locked === "boolean" ? (chapter.task_locked ? "任务已锁定" : "任务待锁定") : null;
    const statuses = [chapter.quality_status, chapter.chapter?.status, lockStatus]
      .filter((status) => status !== undefined && status !== null)
      .join(" ");
    return `${chapter.title || ""} ${statuses}`.toLowerCase().includes(normalized);
  });
}
