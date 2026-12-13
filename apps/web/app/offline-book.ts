import { offlineNoteKey, parseOfflineNote, serializeOfflineNote } from "./offline-notes";

export const offlineBookChapterCount = 12;
export const offlineBookMaxBytes = 16 * 1024 * 1024;

export type OfflineBookChapter = {
  number: number;
  title: string;
  body: string;
  saved_at: string | null;
};

export type OfflineBookBackup = {
  schema_version: "offline-book.v1";
  title: string;
  exported_at: string;
  chapters: OfflineBookChapter[];
};

export type OfflineBookCandidateProvenance = {
  source_archive_sha256: string;
  candidate_archive_sha256: string;
  companion_freshness_status: "NOT_REASSESSED" | "NOT_INCLUDED";
  candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW";
};

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const invalidBackupMessage = "这不是有效的十二章本机写作备份，未导入。";
const metadataSchemaVersion = "offline-book-metadata.v1";

function cleanOfflineBookTitle(title: unknown): string | null {
  if (typeof title !== "string") return null;
  const cleanTitle = title.trim();
  return cleanTitle && Array.from(cleanTitle).length <= 120 ? cleanTitle : null;
}

export function offlineBookChapterId(bookId: string, chapterNumber: number) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId) || !Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > offlineBookChapterCount) {
    throw new Error("本机写作稿或章节编号无效。");
  }
  return `local-book.v1:${bookId}:chapter-${chapterNumber}`;
}

export function offlineBookMetadataKey(bookId: string) {
  offlineBookChapterId(bookId, 1);
  return `nwe-offline-book:v1:${bookId}:metadata`;
}

export function offlineBookCandidateProvenanceKey(bookId: string) {
  offlineBookChapterId(bookId, 1);
  return `nwe-offline-book:v1:${bookId}:candidate-provenance`;
}

function validateCandidateProvenance(value: unknown): OfflineBookCandidateProvenance {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid candidate provenance");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "candidate_archive_sha256,candidate_status,companion_freshness_status,source_archive_sha256"
    || typeof record.source_archive_sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(record.source_archive_sha256)
    || typeof record.candidate_archive_sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(record.candidate_archive_sha256)
    || (record.companion_freshness_status !== "NOT_REASSESSED" && record.companion_freshness_status !== "NOT_INCLUDED")
    || record.candidate_status !== "CANDIDATE_FOR_AUTHOR_REVIEW") {
    throw new Error("invalid candidate provenance");
  }
  return {
    source_archive_sha256: record.source_archive_sha256 as string,
    candidate_archive_sha256: record.candidate_archive_sha256 as string,
    companion_freshness_status: record.companion_freshness_status,
    candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
  };
}

export function readOfflineBookCandidateProvenance(storage: ReadStorage, bookId: string): OfflineBookCandidateProvenance | null {
  let raw: string | null;
  try {
    raw = storage.getItem(offlineBookCandidateProvenanceKey(bookId));
  } catch {
    throw new Error("candidate provenance unavailable");
  }
  if (raw === null) return null;
  try {
    return validateCandidateProvenance(JSON.parse(raw));
  } catch {
    throw new Error("candidate provenance invalid");
  }
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validateOfflineBook(value: unknown): OfflineBookBackup {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(invalidBackupMessage);
  const record = value as Record<string, unknown>;
  const title = cleanOfflineBookTitle(record.title);
  if (record.schema_version !== "offline-book.v1" || title === null || !validDate(record.exported_at) || !Array.isArray(record.chapters) || record.chapters.length !== offlineBookChapterCount) {
    throw new Error(invalidBackupMessage);
  }

  const seen = new Set<number>();
  const chapters = record.chapters.map((value: unknown): OfflineBookChapter => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(invalidBackupMessage);
    const chapter = value as Record<string, unknown>;
    if (typeof chapter.number !== "number" || !Number.isInteger(chapter.number) || chapter.number < 1 || chapter.number > offlineBookChapterCount || seen.has(chapter.number) || typeof chapter.title !== "string" || typeof chapter.body !== "string" || (chapter.saved_at !== null && !validDate(chapter.saved_at))) {
      throw new Error(invalidBackupMessage);
    }
    seen.add(chapter.number);
    return { number: chapter.number, title: chapter.title, body: chapter.body, saved_at: chapter.saved_at };
  });
  chapters.sort((a, b) => a.number - b.number);
  return { schema_version: "offline-book.v1", title, exported_at: record.exported_at, chapters };
}

export function readOfflineBookTitle(storage: ReadStorage, bookId = "local", fallbackTitle = "十二章本机写作稿") {
  let metadataRaw: string | null;
  try {
    metadataRaw = storage.getItem(offlineBookMetadataKey(bookId));
  } catch {
    throw new Error("无法读取完整的本机写作稿，请检查存储权限后重试。");
  }
  if (metadataRaw === null) return fallbackTitle;
  try {
    const metadata: unknown = JSON.parse(metadataRaw);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
      || (metadata as Record<string, unknown>).schema_version !== metadataSchemaVersion
      || cleanOfflineBookTitle((metadata as Record<string, unknown>).title) === null) {
      throw new Error("invalid metadata");
    }
    return cleanOfflineBookTitle((metadata as Record<string, unknown>).title)!;
  } catch {
    throw new Error("本机写作稿信息损坏，原始数据已保留；请先下载原始文件后再恢复。");
  }
}

export function saveOfflineBookTitle(storage: Pick<Storage, "getItem" | "setItem">, bookId: string, title: string, expectedTitle?: string) {
  const savedTitle = cleanOfflineBookTitle(title);
  if (savedTitle === null) throw new Error(typeof title === "string" && title.trim() ? "书名不能超过 120 个字符。" : "书名不能为空。");
  const key = offlineBookMetadataKey(bookId);
  try {
    const currentTitle = readOfflineBookTitle(storage, bookId);
    if (expectedTitle !== undefined && currentTitle !== expectedTitle) {
      throw new Error("书名已在其他标签页更改。请先重新读取，再确认如何继续。");
    }
    storage.setItem(key, JSON.stringify({ schema_version: metadataSchemaVersion, title: savedTitle }));
  } catch (reason) {
    if (reason instanceof Error && reason.message.startsWith("书名已在其他标签页更改")) throw reason;
    throw new Error("书名保存失败；现有本机书名与章节已保留，请检查存储后重试。");
  }
  return savedTitle;
}

export function readOfflineBook(storage: ReadStorage, bookId = "local", title = "十二章本机写作稿"): OfflineBookBackup {
  const bookTitle = readOfflineBookTitle(storage, bookId, title);
  const chapters = Array.from({ length: offlineBookChapterCount }, (_, index): OfflineBookChapter => {
    const number = index + 1;
    const key = offlineNoteKey(offlineBookChapterId(bookId, number));
    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      throw new Error("无法读取完整的本机写作稿，请检查存储权限后重试。");
    }
    if (raw === null) return { number, title: `第${number}章`, body: "", saved_at: null };
    const note = parseOfflineNote(raw);
    if (!note) throw new Error(`第${number}章本机稿数据损坏，原始数据已保留；请先在章节编辑器中恢复。`);
    return { number, title: note.title, body: note.body, saved_at: note.saved_at };
  });
  return validateOfflineBook({ schema_version: "offline-book.v1", title: bookTitle, exported_at: new Date().toISOString(), chapters });
}

export function parseOfflineBook(raw: unknown): OfflineBookBackup {
  if (typeof raw !== "string") throw new Error(invalidBackupMessage);
  if (new TextEncoder().encode(raw).byteLength > offlineBookMaxBytes) throw new Error("整书备份不能超过 16 MiB。");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(invalidBackupMessage);
  }
  return validateOfflineBook(value);
}

export function serializeOfflineBook(book: OfflineBookBackup) {
  const raw = JSON.stringify(validateOfflineBook(book), null, 2);
  if (new TextEncoder().encode(raw).byteLength > offlineBookMaxBytes) throw new Error("整书备份不能超过 16 MiB。");
  return raw;
}

export function offlineBookText(book: OfflineBookBackup) {
  const valid = validateOfflineBook(book);
  return `${valid.title}\n\n本机工作稿\n\n${valid.chapters.map((chapter) => `${chapter.title.trim() || `第${chapter.number}章`}\n\n${chapter.body}`).join("\n\n\n")}`;
}

export function offlineBookMarkdown(book: OfflineBookBackup) {
  const valid = validateOfflineBook(book);
  return `# ${valid.title}\n\n本机工作稿\n\n${valid.chapters.map((chapter) => `## ${chapter.title.trim() || `第${chapter.number}章`}\n\n${chapter.body}`).join("\n\n")}`;
}

export function restoreOfflineBook(storage: WriteStorage, backup: OfflineBookBackup, newBookId: string, candidateProvenance?: OfflineBookCandidateProvenance) {
  const valid = validateOfflineBook(backup);
  const provenance = candidateProvenance === undefined ? null : validateCandidateProvenance(candidateProvenance);
  const targets = valid.chapters.map((chapter) => ({ chapter, key: offlineNoteKey(offlineBookChapterId(newBookId, chapter.number)) }));
  const metadataKey = offlineBookMetadataKey(newBookId);
  const provenanceKey = offlineBookCandidateProvenanceKey(newBookId);
  const written: { key: string; raw: string }[] = [];
  try {
    if (storage.getItem(metadataKey) !== null || storage.getItem(provenanceKey) !== null || targets.some(({ key }) => storage.getItem(key) !== null)) throw new Error("恢复副本标识已存在，请重新导入生成新副本。");
    for (const { chapter, key } of targets) {
      if (!chapter.body && chapter.saved_at === null && chapter.title === `第${chapter.number}章`) continue;
      if (storage.getItem(key) !== null) throw new Error("恢复副本标识已存在，请重新导入生成新副本。");
      const raw = serializeOfflineNote(chapter, chapter.saved_at ?? valid.exported_at);
      written.push({ key, raw });
      storage.setItem(key, raw);
    }
    const metadataRaw = JSON.stringify({ schema_version: metadataSchemaVersion, title: valid.title });
    written.push({ key: metadataKey, raw: metadataRaw });
    storage.setItem(metadataKey, metadataRaw);
    if (provenance) {
      const provenanceRaw = JSON.stringify(provenance);
      written.push({ key: provenanceKey, raw: provenanceRaw });
      storage.setItem(provenanceKey, provenanceRaw);
    }
  } catch {
    // Only remove values written by this attempt; existing drafts belong to the author.
    for (const { key, raw } of written) {
      try {
        if (storage.getItem(key) === raw) storage.removeItem(key);
      } catch {
        // A storage failure can leave an incomplete new copy, never replace the source.
      }
    }
    throw new Error("无法保存恢复副本；原有本机写作稿未被覆盖，请检查存储空间后重试。");
  }
  return newBookId;
}
