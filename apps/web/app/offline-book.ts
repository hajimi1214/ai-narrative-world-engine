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

export function offlineBookRestoreStateKey(bookId: string) {
  offlineBookChapterId(bookId, 1);
  return 'nwe-offline-book:v1:' + bookId + ':restore-state';
}

export function offlineBookRestoreVerificationKey(bookId: string) {
  offlineBookChapterId(bookId, 1);
  return 'nwe-offline-book:v1:' + bookId + ':restore-verification';
}

const restorePending = JSON.stringify({ schema_version: "offline-book-restore-state.v1", status: "PENDING" });
const restoreComplete = JSON.stringify({ schema_version: "offline-book-restore-state.v1", status: "COMPLETE" });
const restoreVerificationPending = JSON.stringify({ schema_version: "offline-book-restore-verification.v1", status: "PENDING" });
const restoreVerified = JSON.stringify({ schema_version: "offline-book-restore-verification.v1", status: "VERIFIED" });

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
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("整书 JSON 顶层不是对象；请重新选择整书备份文件。");
  }
  const record = value as Record<string, unknown>;
  const title = cleanOfflineBookTitle(record.title);
  if (record.schema_version !== "offline-book.v1") {
    throw new Error("备份版本缺失或不受支持；请从本机工作台重新导出 offline-book.v1 整书备份。");
  }
  if (title === null) throw new Error("备份书名缺失或超过 120 个字符；请修正书名后重新导出。");
  if (!validDate(record.exported_at)) throw new Error("备份导出时间无效；请从本机工作台重新导出整书备份。");
  if (!Array.isArray(record.chapters)) throw new Error("备份缺少章节列表；请从本机工作台重新导出整书 JSON。");
  if (record.chapters.length !== offlineBookChapterCount) {
    throw new Error("备份包含 " + record.chapters.length + " 个章节槽位；本机恢复需要 12 个槽位，但不要求每章都有正文。请重新导出完整整书备份。");
  }

  const seen = new Set<number>();
  const chapters = record.chapters.map((value: unknown, index): OfflineBookChapter => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("第 " + (index + 1) + " 个章节项不是有效记录；请检查备份结构并重新导出。");
    }
    const chapter = value as Record<string, unknown>;
    if (typeof chapter.number !== "number" || !Number.isInteger(chapter.number) || chapter.number < 1 || chapter.number > offlineBookChapterCount) {
      throw new Error("第 " + (index + 1) + " 个章节项编号无效；章节编号必须是 1 至 12 的整数。");
    }
    if (seen.has(chapter.number)) throw new Error("第 " + chapter.number + " 章编号重复；每个章节编号只能出现一次。");
    if (typeof chapter.title !== "string" || typeof chapter.body !== "string") {
      throw new Error("第 " + chapter.number + " 章标题或正文格式无效；两项都必须为文本。");
    }
    if (chapter.saved_at !== null && !validDate(chapter.saved_at)) {
      throw new Error("第 " + chapter.number + " 章保存日期无效；请从本机工作台重新导出备份。");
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
  if (typeof raw !== "string") throw new Error("整书备份必须是 JSON 文本；请重新选择 .json 文件。");
  if (new TextEncoder().encode(raw).byteLength > offlineBookMaxBytes) throw new Error("整书备份不能超过 16 MiB。");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("JSON 语法错误；请检查括号、逗号和引号，或从本机工作台重新导出备份。");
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

export type OfflineBookRestoreFailureCode = "STORAGE_READ_FAILED" | "TARGET_EXISTS" | "STORAGE_WRITE_FAILED" | "STORAGE_VERIFY_FAILED";
export type OfflineBookRestoreRollbackStatus = "NOT_NEEDED" | "NO_RESIDUAL" | "INCOMPLETE" | "UNVERIFIED";

export class OfflineBookRestoreError extends Error {
  constructor(
    public readonly code: OfflineBookRestoreFailureCode,
    public readonly rollbackStatus: OfflineBookRestoreRollbackStatus,
    public readonly bookId: string,
  ) {
    const reason = code === "STORAGE_VERIFY_FAILED"
      ? "恢复校验失败：完成标记未写入。请保留原备份和失败副本，打开恢复副本列表导出可读取章节，再用原备份创建新的恢复副本；不要清空整个浏览器存储。"
      : code === "STORAGE_READ_FAILED"
      ? "无法读取本机存储；请检查此浏览器的存储权限后重试。"
      : code === "TARGET_EXISTS"
        ? "恢复副本标识已存在；请重新导入生成新副本，已有副本不会被替换。"
        : "本机存储写入失败；请检查存储空间和权限后重试。";
    const residue = code === "STORAGE_VERIFY_FAILED"
      ? ""
      : rollbackStatus === "NOT_NEEDED"
      ? "本次未写入恢复副本。"
      : rollbackStatus === "NO_RESIDUAL"
        ? "已核实本次没有留下可见的新副本数据。"
        : (rollbackStatus === "INCOMPLETE" ? "不完整副本可能保留了已写入章节。" : "无法核实失败副本的数据状态。")
          + "副本标识：" + bookId + "。请打开该副本检查并导出仍可读取的章节，再用原备份恢复；不要清空整个浏览器存储。";
    super(reason + residue + "原有本机写作稿未被覆盖。");
    this.name = "OfflineBookRestoreError";
  }
}

function inspectRestoreResidue(storage: WriteStorage, written: { key: string; raw: string }[]): OfflineBookRestoreRollbackStatus {
  if (!written.length) return "NOT_NEEDED";
  let incomplete = false;
  let unverified = false;
  for (const { key } of written) {
    try {
      // localStorage has no atomic compare-and-delete. Inspect only and keep
      // values so another tab's concurrent write can never be removed here.
      if (storage.getItem(key) !== null) incomplete = true;
    } catch {
      unverified = true;
    }
  }
  return unverified ? "UNVERIFIED" : incomplete ? "INCOMPLETE" : "NO_RESIDUAL";
}

export function listOfflineBookRestoreResidues(storage: Pick<Storage, "length" | "key" | "getItem">): Array<{ bookId: string; rollbackStatus: "INCOMPLETE" | "UNVERIFIED" }> {
  const ids: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key) continue;
      const chapterMatch = /^nwe-offline-note:v1:local-book\.v1:(restored-[a-zA-Z0-9_-]{1,71}):chapter-(?:[1-9]|1[0-2])$/.exec(key);
      const provenanceMatch = /^nwe-offline-book:v1:(restored-[a-zA-Z0-9_-]{1,71}):(?:candidate-provenance|restore-state|restore-verification)$/.exec(key);
      const id = chapterMatch?.[1] ?? provenanceMatch?.[1];
      if (id && !ids.includes(id)) ids.push(id);
    }
  } catch { return []; }
  const residues: Array<{ bookId: string; rollbackStatus: "INCOMPLETE" | "UNVERIFIED" }> = [];
  for (const bookId of ids) {
    try {
      const state = storage.getItem(offlineBookRestoreStateKey(bookId));
      const verification = storage.getItem(offlineBookRestoreVerificationKey(bookId));
      if (state === restorePending || verification === restoreVerificationPending) residues.push({ bookId, rollbackStatus: "INCOMPLETE" });
      else if ((verification !== null && verification !== restoreVerified) || (state !== null && state !== restoreComplete)) residues.push({ bookId, rollbackStatus: "UNVERIFIED" });
      else if (storage.getItem(offlineBookMetadataKey(bookId)) === null) residues.push({ bookId, rollbackStatus: "INCOMPLETE" });
    } catch { residues.push({ bookId, rollbackStatus: "UNVERIFIED" }); }
  }
  return residues;
}
export function restoreOfflineBook(storage: WriteStorage, backup: OfflineBookBackup, newBookId: string, candidateProvenance?: OfflineBookCandidateProvenance) {
  const valid = validateOfflineBook(backup);
  const provenance = candidateProvenance === undefined ? null : validateCandidateProvenance(candidateProvenance);
  const targets = valid.chapters.map((chapter) => ({ chapter, key: offlineNoteKey(offlineBookChapterId(newBookId, chapter.number)) }));
  const metadataKey = offlineBookMetadataKey(newBookId);
  const provenanceKey = offlineBookCandidateProvenanceKey(newBookId);
  const stateKey = offlineBookRestoreStateKey(newBookId);
  const verificationKey = offlineBookRestoreVerificationKey(newBookId);
  const written: { key: string; raw: string }[] = [];
  let phase: "read" | "write" = "read";
  const writeNewValue = (key: string, raw: string) => {
    phase = "read";
    if (storage.getItem(key) !== null) throw new OfflineBookRestoreError("TARGET_EXISTS", "NOT_NEEDED", newBookId);
    written.push({ key, raw });
    phase = "write";
    storage.setItem(key, raw);
  };
  const expectedChapterRaw = (chapter: OfflineBookChapter): string | null =>
    !chapter.body && chapter.saved_at === null && chapter.title === `第${chapter.number}章`
      ? null
      : serializeOfflineNote(chapter, chapter.saved_at ?? valid.exported_at);
  try {
    if (storage.getItem(stateKey) !== null || storage.getItem(verificationKey) !== null || storage.getItem(metadataKey) !== null || storage.getItem(provenanceKey) !== null || targets.some(({ key }) => storage.getItem(key) !== null)) throw new OfflineBookRestoreError("TARGET_EXISTS", "NOT_NEEDED", newBookId);
    writeNewValue(verificationKey, restoreVerificationPending);
    writeNewValue(stateKey, restorePending);
    for (const { chapter, key } of targets) {
      const raw = expectedChapterRaw(chapter);
      if (raw === null) continue;
      writeNewValue(key, raw);
    }
    const provenanceRaw = provenance ? JSON.stringify(provenance) : null;
    if (provenance) {
      writeNewValue(provenanceKey, provenanceRaw!);
    }
    // A normal title save can also create metadata, so use an independent
    // restore state marker that only this successful path can complete.
    const metadataRaw = JSON.stringify({ schema_version: metadataSchemaVersion, title: valid.title });
    writeNewValue(metadataKey, metadataRaw);
    phase = "read";
    // localStorage has no stable cross-tab lock; two observations catch changes
    // to earlier keys made while the first pass reads later keys, but are not
    // an atomic transaction or a guarantee against changes after the final read.
    const expectedValues: Array<{ key: string; raw: string | null }> = [
      ...targets.map(({ chapter, key }) => ({ key, raw: expectedChapterRaw(chapter) })),
      { key: metadataKey, raw: metadataRaw },
      { key: provenanceKey, raw: provenanceRaw },
      { key: verificationKey, raw: restoreVerificationPending },
      { key: stateKey, raw: restorePending },
    ];
    for (let pass = 0; pass < 2; pass += 1) {
      for (const { key, raw } of expectedValues) {
        if (storage.getItem(key) !== raw) throw new OfflineBookRestoreError("STORAGE_VERIFY_FAILED", "NOT_NEEDED", newBookId);
      }
    }
    phase = "write";
    storage.setItem(verificationKey, restoreVerified);
    storage.setItem(stateKey, restoreComplete);
  } catch (reason) {
    const code = reason instanceof OfflineBookRestoreError ? reason.code : phase === "read" ? "STORAGE_READ_FAILED" : "STORAGE_WRITE_FAILED";
    throw new OfflineBookRestoreError(code, inspectRestoreResidue(storage, written), newBookId);
  }
  return newBookId;
}
