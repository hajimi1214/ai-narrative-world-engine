export function continuityEvidenceChapterHref(projectId: string, chapterNumber: unknown): string | null {
  if (typeof chapterNumber !== "number" || !Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) return null;
  return `/projects/${projectId}/chapters?chapter_number=${chapterNumber}`;
}
