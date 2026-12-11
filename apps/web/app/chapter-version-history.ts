type DraftMetadata = Record<string, unknown>;

type PlannedChapter = {
  number: number;
  title?: string | null;
  chapter?: { id?: string | null; current_writer_draft_id?: string | null } | null;
};

const text = (value: unknown) => typeof value === "string" ? value : null;

export function buildChapterVersionHistory(projectId: string, chapters: PlannedChapter[], draftsByChapter: Map<number, DraftMetadata[]>) {
  const entries = [...chapters].sort((left, right) => left.number - right.number).map((chapter) => {
    const currentDraftId = chapter.chapter?.current_writer_draft_id || null;
    const drafts = draftsByChapter.get(chapter.number) || [];
    const includedDraftIds = new Set(drafts.map((draft) => text(draft.id)).filter(Boolean));
    const versions = drafts.map((draft) => ({
      id: text(draft.id),
      version: typeof draft.version === "number" && Number.isSafeInteger(draft.version) ? draft.version : null,
      status: text(draft.status),
      origin: text(draft.origin),
      provider: text(draft.provider),
      model: text(draft.model),
      word_count: typeof draft.word_count === "number" && Number.isSafeInteger(draft.word_count) ? draft.word_count : null,
      content_fingerprint: text(draft.content_fingerprint),
      parent_draft_id: text(draft.parent_draft_id),
      parent_draft_included: text(draft.parent_draft_id) ? includedDraftIds.has(text(draft.parent_draft_id)) : null,
      created_at: text(draft.created_at),
      completed_at: text(draft.completed_at),
      adopted_at: text(draft.adopted_at),
      stale_at: text(draft.stale_at),
      is_current: Boolean(currentDraftId && draft.id === currentDraftId),
    })).sort((left, right) => {
      if (left.version === null) return right.version === null ? 0 : 1;
      if (right.version === null) return -1;
      return left.version < right.version ? -1 : left.version > right.version ? 1 : 0;
    });
    const currentDraftFound = currentDraftId
      ? versions.some((version) => version.id === currentDraftId)
      : null;
    return {
      chapter_number: chapter.number,
      title: chapter.title || `第 ${chapter.number} 章`,
      current_draft_id: currentDraftId,
      current_draft_found: currentDraftFound,
      versions,
    };
  });
  const chaptersWithFormalRecords = chapters.filter((chapter) => Boolean(chapter.chapter?.id)).length;

  return {
    schema_version: "chapter-draft-history.v1",
    exported_at: new Date().toISOString(),
    project_id: projectId,
    chapter_coverage: {
      planned_chapters: entries.length,
      chapters_with_formal_records: chaptersWithFormalRecords,
      chapters_without_formal_records: entries.length - chaptersWithFormalRecords,
      chapters_with_versions: entries.filter((entry) => entry.versions.length > 0).length,
      chapters_missing_current_draft: entries.filter((entry) => entry.current_draft_found === false).length,
      total_versions: entries.reduce((count, entry) => count + entry.versions.length, 0),
      versions_with_parent_not_included: entries.reduce((count, entry) => count + entry.versions.filter((version) => version.parent_draft_included === false).length, 0),
      metadata_complete: true,
    },
    chapters: entries,
  };
}
