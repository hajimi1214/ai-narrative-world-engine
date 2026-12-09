type ChapterSelectionRow = {
  number: number;
  id?: string | null;
  chapter?: { id?: string | null } | null;
};

export function requestedChapterNumber(
  chapters: ChapterSelectionRow[],
  chapterId: string | null,
  chapterNumber: string | null,
  fallbackNumber?: number | null,
): number | null {
  if (chapterId) {
    const byId = chapters.find((item) => item.chapter?.id === chapterId || item.id === chapterId);
    if (byId) return byId.number;
  }
  const parsedNumber = chapterNumber && /^\d+$/.test(chapterNumber) ? Number(chapterNumber) : null;
  if (parsedNumber && Number.isSafeInteger(parsedNumber)) {
    const byNumber = chapters.find((item) => item.number === parsedNumber);
    if (byNumber) return byNumber.number;
  }
  return fallbackNumber && chapters.some((item) => item.number === fallbackNumber) ? fallbackNumber : null;
}
