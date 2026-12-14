import { createStoredZip } from "./offline-book-delivery";

export const authorDecisionIssueIds = ["C-01", "C-02", "C-03", "C-04", "C-05"] as const;
export const authorDecisionResolutions = ["UNDECIDED", "DEFER", "KEEP", "REPLACE_CHAPTER"] as const;
export const authorDecisionSourceMaxBytes = 49 * 1024 * 1024;
export const authorDecisionReplacementMaxBytes = 16 * 1024 * 1024;
export const authorDecisionJsonMaxBytes = 1024 * 1024;
export const authorDecisionBackupMaxBytes = 82 * 1024 * 1024;
export const authorDecisionDraftSchema = "offline-author-decision-draft.v1" as const;

export type AuthorDecisionIssueId = typeof authorDecisionIssueIds[number];
export type AuthorDecisionResolution = typeof authorDecisionResolutions[number];

export type AuthorDecisionRow = {
  issue_id: AuthorDecisionIssueId;
  resolution: AuthorDecisionResolution;
  chapter_number: number | null;
  expected_body_sha256: string | null;
  replacement_file: string | null;
  author_note: string;
};

export type AuthorSourceIndexRow = { chapter_number: number; body_sha256: string };

export type OfflineAuthorDecisionDraft = {
  schema_version: typeof authorDecisionDraftSchema;
  source_archive_sha256: string;
  decisions: AuthorDecisionRow[];
  source_index: AuthorSourceIndexRow[];
  replacements: Partial<Record<AuthorDecisionIssueId, string>>;
  updated_at: string;
};

export type OfflineAuthorReviewLocation = { chapter_number: number; paragraph_number: number };
export type OfflineAuthorReviewCueItem = { issue_id: AuthorDecisionIssueId; locations: OfflineAuthorReviewLocation[] };
export type OfflineAuthorReviewCueIndex = { source_archive_sha256: string; items: OfflineAuthorReviewCueItem[] };
export type OfflineAuthorReviewResult = {
  issues: Record<AuthorDecisionIssueId, { chapter: number; paragraph: number }[]>;
  paragraphs: Record<number, string[]>;
  questions: Partial<Record<AuthorDecisionIssueId, string>>;
};

const issueSet = new Set<string>(authorDecisionIssueIds);
const tidalEchoV12SourceArchiveSha256 = "9d87b573b9a15f91a2f3284898d29848d5b29693d2e370e07671e621f4999b31";
const tidalEchoV12ReviewQuestions: Partial<Record<AuthorDecisionIssueId, string>> = {
  "C-01": "请核实第6章与第10章测量对象及基准关系是否一致。",
  "C-02": "请核实第3章与第11章关于第七盏灯及七灯系统的对应关系。",
  "C-03": "请核实第4、9、12章档案来源各自承担的证明范围。",
  "C-04": "请核实第7、11、12章审计进度、档案授权与个人同意之间的关系。",
  "C-05": "请核实第10至12章低潮试行、风暴撤离与通行状态的边界。",
};
const resolutionSet = new Set<string>(authorDecisionResolutions);
const sourceNames = [
  "book.json", "delivery-check.json", "manuscript.txt", "manuscript.md",
  "manuscript.epub", "人物设定集.md", "全书连续性审读清单.md",
  "潮汐回声_十二章离线交付与连续性清单.md", "版本记录.md", "章节摘要.md", "设定·时间线·伏笔索引.md",
];
const workbenchNames = sourceNames.slice(0, 4).sort();
const fullBundleNames = sourceNames.slice().sort();
const trimChars = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const shaPattern = /^[a-f0-9]{64}$/;
const databaseName = "nwe-offline-author-decisions-v1";
const objectStoreName = "drafts";
const reviewCueStoreName = "review-cues";

function safeError() {
  // Never include parser, storage, or private file details in user-visible text.
  return new Error("作者决定工作区无效或本机存储不可用；现有内容已保留，请检查文件后重试。");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function bytesToHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(bytes: Uint8Array) {
  if (!globalThis.crypto?.subtle) throw new Error("当前浏览器无法计算来源绑定哈希。");
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", copy.buffer)));
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

export function parseOfflineAuthorDecisionReviewIndex(json: string, expectedSourceArchiveSha256: string): OfflineAuthorReviewCueIndex {
  try {
    if (typeof json !== "string" || new TextEncoder().encode(json).byteLength > authorDecisionJsonMaxBytes || !shaPattern.test(expectedSourceArchiveSha256)) throw safeError();
    const value: unknown = JSON.parse(json);
    if (!isRecord(value) || !exactKeys(value, ["schema", "source_archive_sha256", "record_source", "privacy", "items", "interpretation", "literary_quality_status", "quality_approval"])
      || value.schema !== "tidal-echo-c01-c05-chapter-review-index.v1" || value.source_archive_sha256 !== expectedSourceArchiveSha256
      || value.privacy !== "POSITIONS_ONLY_NO_EXCERPTS" || value.literary_quality_status !== "NOT_ASSESSED" || value.quality_approval !== "NOT_GRANTED"
      || typeof value.record_source !== "string" || !value.record_source.trim()
      || typeof value.interpretation !== "string" || !value.interpretation.trim()
      || !Array.isArray(value.items) || value.items.length !== authorDecisionIssueIds.length) throw safeError();
    const items: OfflineAuthorReviewCueItem[] = [];
    const seenIssues = new Set<string>();
    for (const raw of value.items) {
      if (!isRecord(raw) || !exactKeys(raw, ["item_id", "assessment", "reason_code", "author_decision_present", "revision_applied_present", "candidate_locator_count", "candidate_paragraphs_by_chapter", ])
        || typeof raw.item_id !== "string" || !issueSet.has(raw.item_id) || seenIssues.has(raw.item_id)
        || raw.assessment !== "INSUFFICIENT_EVIDENCE" || raw.reason_code !== "NO_INDEPENDENT_SOURCE_OR_AUTHOR_DECISION"
        || raw.author_decision_present !== false || raw.revision_applied_present !== false
        || !Number.isSafeInteger(raw.candidate_locator_count) || (raw.candidate_locator_count as number) < 0 || !isRecord(raw.candidate_paragraphs_by_chapter)) throw safeError();
      if (raw.item_id !== authorDecisionIssueIds[items.length]) throw safeError();
      seenIssues.add(raw.item_id);
      const locations: OfflineAuthorReviewLocation[] = [];
      const seenLocations = new Set<string>();
      for (const [chapterText, rawParagraphs] of Object.entries(raw.candidate_paragraphs_by_chapter)) {
        if (!/^(?:[1-9]|1[0-2])$/.test(chapterText) || !Array.isArray(rawParagraphs)) throw safeError();
        const chapter_number = Number(chapterText);
        const seenParagraphs = new Set<number>();
        for (const paragraph of rawParagraphs) {
          if (!Number.isSafeInteger(paragraph) || (paragraph as number) < 1 || seenParagraphs.has(paragraph as number)) throw safeError();
          seenParagraphs.add(paragraph as number);
          const identity = `${chapter_number}:${paragraph}`;
          if (seenLocations.has(identity)) throw safeError();
          seenLocations.add(identity);
          locations.push({ chapter_number, paragraph_number: paragraph as number });
        }
      }
      if (locations.length !== raw.candidate_locator_count) throw safeError();
      items.push({ issue_id: raw.item_id as AuthorDecisionIssueId, locations });
    }
    if (authorDecisionIssueIds.some((issueId) => !seenIssues.has(issueId))) throw safeError();
    return { source_archive_sha256: expectedSourceArchiveSha256, items };
  } catch { throw safeError(); }
}

export function offlineAuthorDecisionReviewQuestion(sourceArchiveSha256: string, issueId: AuthorDecisionIssueId): string {
  const question = sourceArchiveSha256 === tidalEchoV12SourceArchiveSha256 ? tidalEchoV12ReviewQuestions[issueId] : undefined;
  return question ? `待作者核实：${question}（固定工作摘要仅按来源 SHA-256 匹配，未作数字签名认证，不代表证据或已核实。）` : "仅供人工回看，不代表证据或已核实。请作者自行判断。";
}

export async function loadOfflineAuthorReviewFromCueIndex(cueValue: unknown, sourceBytes: Uint8Array, draft: OfflineAuthorDecisionDraft): Promise<OfflineAuthorReviewResult> {
  try {
    const sourceHash = await sha256Hex(sourceBytes);
    if (!draft || draft.source_archive_sha256 !== sourceHash) throw safeError();
    const index = validateOfflineAuthorReviewCueIndex(cueValue);
    if (index.source_archive_sha256 !== sourceHash) throw safeError();
    const bookJson = await extractSourceBookJson(sourceBytes);
    const book: unknown = JSON.parse(bookJson);
    if (!isRecord(book) || !Array.isArray(book.chapters) || book.chapters.length !== 12) throw safeError();
    const paragraphs: Record<number, string[]> = {};
    for (let offset = 0; offset < book.chapters.length; offset += 1) {
      const rawChapter = book.chapters[offset];
      if (!isRecord(rawChapter) || rawChapter.number !== offset + 1 || typeof rawChapter.body !== "string") throw safeError();
      paragraphs[offset + 1] = rawChapter.body.split(/\r?\n\s*\r?\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
    }
    const issues = Object.fromEntries(index.items.map((item) => [item.issue_id, item.locations.map((location) => ({ chapter: location.chapter_number, paragraph: location.paragraph_number }))])) as OfflineAuthorReviewResult["issues"];
    for (const item of index.items) for (const location of item.locations) {
      if (location.paragraph_number > paragraphs[location.chapter_number].length) throw safeError();
    }
    const questions = Object.fromEntries(index.items.map((item) => [item.issue_id, offlineAuthorDecisionReviewQuestion(sourceHash, item.issue_id)])) as OfflineAuthorReviewResult["questions"];
    return { issues, paragraphs, questions };
  } catch { throw safeError(); }
}

async function extractSourceBookJson(bytes: Uint8Array): Promise<string> {
  const names = sourceArchiveNames(bytes);
  if (!names.includes("book.json")) throw safeError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  const count = view.getUint16(end + 10, true);
  const directoryStart = view.getUint32(end + 16, true);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let cursor = directoryStart;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) throw safeError();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const checksum = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > end || (flags & 1) !== 0 || (method !== 0 && method !== 8)) throw safeError();
    if (name === "book.json") {
      if (uncompressedSize > 16 * 1024 * 1024 || localOffset + 30 > directoryStart
        || view.getUint32(localOffset, true) !== 0x04034b50 || view.getUint16(localOffset + 6, true) !== flags
        || view.getUint16(localOffset + 8, true) !== method) throw safeError();
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const contentStart = localOffset + 30 + localNameLength + localExtraLength;
      const contentEnd = contentStart + compressedSize;
      if (contentEnd > directoryStart || decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)) !== name) throw safeError();
      const compressed = bytes.subarray(contentStart, contentEnd);
      let content: Uint8Array;
      if (method === 0) content = compressed.slice();
      else {
        try {
          const Decompressor = globalThis.DecompressionStream as unknown as new (format: string) => TransformStream<Uint8Array, Uint8Array>;
          const owned = new Uint8Array(compressed.byteLength);
          owned.set(compressed);
          const stream = new Blob([owned.buffer]).stream().pipeThrough(new Decompressor("deflate-raw"));
          const reader = stream.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          while (true) {
            const nextChunk = await reader.read();
            if (nextChunk.done) break;
            total += nextChunk.value.byteLength;
            if (total > 16 * 1024 * 1024) {
              await reader.cancel();
              throw safeError();
            }
            chunks.push(nextChunk.value);
          }
          content = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.byteLength; }
        } catch { throw safeError(); }
      }
      if (content.byteLength !== uncompressedSize || crc32(content) !== checksum) throw safeError();
      return decoder.decode(content);
    }
    cursor = next;
  }
  throw safeError();
}

export async function loadOfflineAuthorReview(indexJson: string, sourceBytes: Uint8Array, draft: OfflineAuthorDecisionDraft): Promise<OfflineAuthorReviewResult> {
  const sourceHash = await sha256Hex(sourceBytes);
  const cueIndex = parseOfflineAuthorDecisionReviewIndex(indexJson, sourceHash);
  return loadOfflineAuthorReviewFromCueIndex(cueIndex, sourceBytes, draft);
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sourceArchiveNames(bytes: Uint8Array) {
  if (bytes.byteLength < 22 || bytes.byteLength > authorDecisionSourceMaxBytes) throw safeError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = bytes.byteLength - 22;
  if (view.getUint32(eocdOffset, true) !== 0x06054b50
    || view.getUint16(eocdOffset + 4, true) !== 0 || view.getUint16(eocdOffset + 6, true) !== 0
    || view.getUint16(eocdOffset + 8, true) !== view.getUint16(eocdOffset + 10, true)
    || view.getUint16(eocdOffset + 20, true) !== 0) throw safeError();
  const count = view.getUint16(eocdOffset + 10, true);
  const directoryStart = view.getUint32(eocdOffset + 16, true);
  if ((count !== 4 && count !== 11) || directoryStart + view.getUint32(eocdOffset + 12, true) !== eocdOffset) throw safeError();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const names: string[] = [];
  let cursor = directoryStart;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > eocdOffset || view.getUint32(cursor, true) !== 0x02014b50) throw safeError();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > eocdOffset || (flags & 1) !== 0 || ![0, 8].includes(method)
      || compressedSize > authorDecisionSourceMaxBytes || uncompressedSize > authorDecisionSourceMaxBytes
      || localOffset + 30 > directoryStart) throw safeError();
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (!name || name.includes("/") || name.includes("\\") || name.startsWith(".") || names.includes(name)) throw safeError();
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localNameEnd = localOffset + 30 + localNameLength;
    if (view.getUint32(localOffset, true) !== 0x04034b50 || localFlags !== flags || localMethod !== method
      || localNameEnd + localExtraLength + compressedSize > directoryStart
      || decoder.decode(bytes.subarray(localOffset + 30, localNameEnd)) !== name) throw safeError();
    names.push(name);
    cursor = next;
  }
  if (cursor !== eocdOffset) throw safeError();
  const sorted = names.slice().sort();
  if (!sameStrings(sorted, count === 4 ? workbenchNames : fullBundleNames)) throw safeError();
  return names;
}

function sameStrings(first: readonly string[], second: readonly string[]) {
  return first.length === second.length && first.every((value, index) => value === second[index]);
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { throw safeError(); }
}

function validateDecisions(value: unknown, sourceHash: string): AuthorDecisionRow[] {
  if (!isRecord(value) || !hasExactKeys(value, ["schema_version", "source_archive_sha256", "decisions"])
    || value.schema_version !== "author-decisions.v1" || value.source_archive_sha256 !== sourceHash
    || !Array.isArray(value.decisions) || value.decisions.length !== authorDecisionIssueIds.length) throw safeError();
  return value.decisions.map((item, index) => {
    if (!isRecord(item) || !hasExactKeys(item, ["issue_id", "resolution", "chapter_number", "expected_body_sha256", "replacement_file", "author_note"])
      || item.issue_id !== authorDecisionIssueIds[index] || !issueSet.has(String(item.issue_id))
      || typeof item.resolution !== "string" || !resolutionSet.has(item.resolution)
      || typeof item.author_note !== "string") throw safeError();
    const isReplacement = item.resolution === "REPLACE_CHAPTER";
    if (!isReplacement && (item.chapter_number !== null || item.expected_body_sha256 !== null || item.replacement_file !== null)) throw safeError();
    if (isReplacement && ((item.chapter_number !== null && (typeof item.chapter_number !== "number" || !Number.isInteger(item.chapter_number) || item.chapter_number < 1 || item.chapter_number > 12))
      || (item.expected_body_sha256 !== null && (typeof item.expected_body_sha256 !== "string" || !shaPattern.test(item.expected_body_sha256)))
      || (item.replacement_file !== null && typeof item.replacement_file !== "string"))) throw safeError();
    return {
      issue_id: item.issue_id as AuthorDecisionIssueId,
      resolution: item.resolution as AuthorDecisionResolution,
      chapter_number: isReplacement ? item.chapter_number as number | null : null,
      expected_body_sha256: isReplacement ? item.expected_body_sha256 as string | null : null,
      replacement_file: isReplacement ? item.replacement_file as string | null : null,
      author_note: item.author_note,
    };
  });
}

function validateIndex(value: unknown): AuthorSourceIndexRow[] {
  if (!Array.isArray(value) || value.length !== 12) throw safeError();
  return value.map((item, index) => {
    if (!isRecord(item) || !hasExactKeys(item, ["chapter_number", "body_sha256"])
      || item.chapter_number !== index + 1 || typeof item.chapter_number !== "number"
      || typeof item.body_sha256 !== "string" || !shaPattern.test(item.body_sha256)) throw safeError();
    return { chapter_number: item.chapter_number, body_sha256: item.body_sha256 };
  });
}

export function createOfflineAuthorDecisionDraft(
  sourceArchiveSha256: string,
  decisionsJson: string,
  sourceIndexJson: string,
  replacements: Partial<Record<AuthorDecisionIssueId, string>> = {},
): OfflineAuthorDecisionDraft {
  if (!shaPattern.test(sourceArchiveSha256)) throw safeError();
  const decisions = validateDecisions(parseJson(decisionsJson), sourceArchiveSha256);
  const sourceIndex = validateIndex(parseJson(sourceIndexJson));
  if (!isRecord(replacements)) throw safeError();
  const replacementValues = replacements as Record<string, unknown>;
  if (Object.keys(replacementValues).some((key) => !issueSet.has(key) || typeof replacementValues[key] !== "string")) throw safeError();
  const selectedChapters = new Set<number>();
  for (const row of decisions) {
    if (row.resolution !== "REPLACE_CHAPTER" || row.chapter_number === null) continue;
    if (row.chapter_number === 3 || selectedChapters.has(row.chapter_number)) throw safeError();
    selectedChapters.add(row.chapter_number);
    const expected = sourceIndex[row.chapter_number - 1].body_sha256;
    if (row.expected_body_sha256 !== null && row.expected_body_sha256 !== expected) throw safeError();
  }
  return {
    schema_version: authorDecisionDraftSchema,
    source_archive_sha256: sourceArchiveSha256,
    decisions,
    source_index: sourceIndex,
    replacements: { ...replacements } as Partial<Record<AuthorDecisionIssueId, string>>,
    updated_at: new Date().toISOString(),
  };
}

export async function loadOfflineAuthorDecisionSource(sourceBytes: Uint8Array, decisionsJson: string, sourceIndexJson: string) {
  const sourceArchiveSha256 = await loadOfflineAuthorDecisionSourceHash(sourceBytes);
  const draft = createOfflineAuthorDecisionDraft(sourceArchiveSha256, decisionsJson, sourceIndexJson);
  return { sourceArchiveSha256, draft };
}

export async function loadOfflineAuthorDecisionSourceHash(sourceBytes: Uint8Array) {
  sourceArchiveNames(sourceBytes);
  return sha256Hex(sourceBytes);
}

export function validateOfflineAuthorDecisionDraft(value: unknown): OfflineAuthorDecisionDraft {
  if (!isRecord(value) || value.schema_version !== authorDecisionDraftSchema
    || typeof value.source_archive_sha256 !== "string" || !shaPattern.test(value.source_archive_sha256)
    || typeof value.updated_at !== "string" || !Number.isFinite(Date.parse(value.updated_at))) throw safeError();
  const decisions = validateDecisions({
    schema_version: "author-decisions.v1",
    source_archive_sha256: value.source_archive_sha256,
    decisions: value.decisions,
  }, value.source_archive_sha256);
  const sourceIndex = validateIndex(value.source_index);
  if (!isRecord(value.replacements)) throw safeError();
  const replacementValues = value.replacements as Record<string, unknown>;
  if (Object.keys(replacementValues).some((key) => !issueSet.has(key) || typeof replacementValues[key] !== "string")) throw safeError();
  const selectedChapters = new Set<number>();
  for (const row of decisions) {
    if (row.resolution !== "REPLACE_CHAPTER" || row.chapter_number === null) continue;
    if (row.chapter_number === 3 || selectedChapters.has(row.chapter_number)
      || row.expected_body_sha256 !== null && row.expected_body_sha256 !== sourceIndex[row.chapter_number - 1].body_sha256) throw safeError();
    selectedChapters.add(row.chapter_number);
  }
  return {
    schema_version: authorDecisionDraftSchema,
    source_archive_sha256: value.source_archive_sha256,
    decisions,
    source_index: sourceIndex,
    replacements: { ...replacementValues } as Partial<Record<AuthorDecisionIssueId, string>>,
    updated_at: value.updated_at,
  };
}

const authorDecisionBackupSchema = "offline-author-decision-backup.v1" as const;

function validateAuthorDecisionBackupPayload(draft: OfflineAuthorDecisionDraft) {
  const encoder = new TextEncoder();
  for (const replacement of Object.values(draft.replacements)) {
    if (encoder.encode(replacement).byteLength > authorDecisionReplacementMaxBytes) throw safeError();
  }
}

function rejectDuplicateJsonKeys(json: string) {
  let cursor = 0;
  const skipWhitespace = () => {
    while (cursor < json.length && /[\u0009\u000a\u000d\u0020]/.test(json[cursor])) cursor += 1;
  };
  const readString = () => {
    const start = cursor++;
    while (cursor < json.length) {
      if (json[cursor] === "\\") { cursor += 2; continue; }
      if (json[cursor] === '"') { cursor += 1; return JSON.parse(json.slice(start, cursor)) as string; }
      cursor += 1;
    }
    throw safeError();
  };
  const readValue = (): void => {
    skipWhitespace();
    if (json[cursor] === '"') { readString(); return; }
    if (json[cursor] === "{") {
      cursor += 1;
      skipWhitespace();
      if (json[cursor] === "}") { cursor += 1; return; }
      const keys = new Set<string>();
      while (cursor < json.length) {
        skipWhitespace();
        if (json[cursor] !== '"') throw safeError();
        const key = readString();
        if (keys.has(key)) throw safeError();
        keys.add(key);
        skipWhitespace();
        if (json[cursor++] !== ":") throw safeError();
        readValue();
        skipWhitespace();
        if (json[cursor] === "}") { cursor += 1; return; }
        if (json[cursor++] !== ",") throw safeError();
      }
      throw safeError();
    }
    if (json[cursor] === "[") {
      cursor += 1;
      skipWhitespace();
      if (json[cursor] === "]") { cursor += 1; return; }
      while (cursor < json.length) {
        readValue();
        skipWhitespace();
        if (json[cursor] === "]") { cursor += 1; return; }
        if (json[cursor++] !== ",") throw safeError();
      }
      throw safeError();
    }
    while (cursor < json.length && !/[\u0009\u000a\u000d\u0020,\]}]/.test(json[cursor])) cursor += 1;
    if (cursor === 0) throw safeError();
  };

  try {
    readValue();
    skipWhitespace();
    if (cursor !== json.length) throw safeError();
  } catch {
    throw safeError();
  }
}

export function serializeOfflineAuthorDecisionBackup(draftValue: unknown): string {
  const draft = validateOfflineAuthorDecisionDraft(draftValue);
  validateAuthorDecisionBackupPayload(draft);
  const backup = {
    schema_version: authorDecisionBackupSchema,
    source_archive_sha256: draft.source_archive_sha256,
    draft,
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  };
  const serialized = `${JSON.stringify(backup, null, 2)}\n`;
  if (new TextEncoder().encode(serialized).byteLength > authorDecisionBackupMaxBytes) throw safeError();
  return serialized;
}

export function serializeOfflineAuthorDecisionSummary(draftValue: unknown): string {
  const draft = validateOfflineAuthorDecisionDraft(draftValue);
  const shortHash = draft.source_archive_sha256.slice(0, 12);
  const rows = draft.decisions.map((item) => "- " + item.issue_id + ": " + item.resolution + (item.chapter_number ? " (chapter " + item.chapter_number + ")" : ""));
  return [
    "# Author decision review summary",
    "",
    "- Source archive: `" + shortHash + "…`",
    "- Literary quality: NOT_ASSESSED",
    "- Quality approval: NOT_GRANTED",
    "",
    "## Decisions",
    ...rows,
    "",
    "This summary is for review only. Import the JSON or workspace ZIP to continue editing; it does not apply decisions or modify source prose.",
  ].join("\n") + "\n";
}
export function parseOfflineAuthorDecisionBackup(json: string, sourceArchiveSha256: string): OfflineAuthorDecisionDraft {
  if (typeof json !== "string" || !shaPattern.test(sourceArchiveSha256)
    || new TextEncoder().encode(json).byteLength > authorDecisionBackupMaxBytes) throw safeError();
  let value: unknown;
  try { value = JSON.parse(json) as unknown; } catch { throw safeError(); }
  rejectDuplicateJsonKeys(json);
  if (!isRecord(value)
    || !hasExactKeys(value, ["schema_version", "source_archive_sha256", "draft", "literary_quality_status", "quality_approval"])
    || value.schema_version !== authorDecisionBackupSchema
    || value.source_archive_sha256 !== sourceArchiveSha256
    || value.literary_quality_status !== "NOT_ASSESSED"
    || value.quality_approval !== "NOT_GRANTED") throw safeError();
  const draft = validateOfflineAuthorDecisionDraft(value.draft);
  if (draft.source_archive_sha256 !== sourceArchiveSha256) throw safeError();
  validateAuthorDecisionBackupPayload(draft);
  return draft;
}

function validateForExport(draftValue: unknown) {
  const draft = validateOfflineAuthorDecisionDraft(draftValue);
  const assigned = new Set<number>();
  const files: { name: string; content: string }[] = [];
  const decisions: AuthorDecisionRow[] = draft.decisions.map((item) => {
    if (item.resolution !== "REPLACE_CHAPTER") return { ...item, chapter_number: null, expected_body_sha256: null, replacement_file: null };
    const chapterNumber = item.chapter_number;
    if (chapterNumber === null || chapterNumber === 3 || assigned.has(chapterNumber)) throw safeError();
    assigned.add(chapterNumber);
    const body = draft.replacements[item.issue_id];
    if (typeof body !== "string") throw safeError();
    const encoded = new TextEncoder().encode(body);
    if (!body.replace(new RegExp(`^[${trimChars}]+|[${trimChars}]+$`, "g"), "") || encoded.byteLength > authorDecisionReplacementMaxBytes) throw safeError();
    const source = draft.source_index[chapterNumber - 1];
    files.push({ name: `replacement-${item.issue_id}.txt`, content: body });
    return {
      ...item,
      chapter_number: chapterNumber,
      expected_body_sha256: source.body_sha256,
      replacement_file: `replacement-${item.issue_id}.txt`,
    };
  });
  return { draft, decisions, files };
}

export async function buildOfflineAuthorDecisionWorkspaceFiles(draftValue: unknown) {
  const { draft, decisions, files } = validateForExport(draftValue);
  for (const item of decisions) {
    if (item.resolution !== "REPLACE_CHAPTER") continue;
    const body = draft.replacements[item.issue_id]!;
    const bodyHash = await sha256Hex(new TextEncoder().encode(body));
    if (bodyHash === draft.source_index[item.chapter_number! - 1].body_sha256) throw safeError();
  }
  const decisionFile = {
    schema_version: "author-decisions.v1",
    source_archive_sha256: draft.source_archive_sha256,
    decisions,
  };
  const decisionsContent = `${JSON.stringify(decisionFile, null, 2)}\n`;
  const indexContent = `${JSON.stringify(draft.source_index, null, 2)}\n`;
  if (new TextEncoder().encode(decisionsContent).byteLength > authorDecisionBackupMaxBytes
    || new TextEncoder().encode(indexContent).byteLength > authorDecisionJsonMaxBytes) throw safeError();
  const output = [
    { name: "author-decisions.json", content: decisionsContent },
    { name: "source-index.json", content: indexContent },
    ...files,
    { name: "README.txt", content: "作者决定工作区（本机文件）\n\n本 ZIP 不包含来源 ZIP。应用决定时请同时提供与 source_archive_sha256 完全匹配的来源 ZIP。CLI 会重新验证 source-index.json 与来源正文哈希；浏览器只核对来源包字节哈希、决定记录和索引形状，不认证来源内容。\n使用：python apply_author_decisions.py apply SOURCE.zip author-decisions.json OUTPUT_DIR\n替换稿与 author-decisions.json、source-index.json 放在同一目录。此工作区不代表文学评估或质量批准：NOT_ASSESSED / NOT_GRANTED。\n" },
  ];
  return output;
}

export async function createOfflineAuthorDecisionWorkspaceZip(draft: unknown) {
  const files = await buildOfflineAuthorDecisionWorkspaceFiles(draft);
  const zipEntries = createStoredZip(files);
  if (zipEntries.byteLength > 82 * 1024 * 1024) throw safeError();
  return zipEntries;
}

function parseStoredWorkspaceZip(bytes: Uint8Array) {
  if (bytes.byteLength < 22 || bytes.byteLength > 82 * 1024 * 1024) throw safeError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  if (view.getUint32(end, true) !== 0x06054b50 || view.getUint16(end + 20, true) !== 0
    || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== view.getUint16(end + 10, true)) throw safeError();
  const count = view.getUint16(end + 10, true);
  const directoryOffset = view.getUint32(end + 16, true);
  if (count < 3 || count > 8 || directoryOffset + view.getUint32(end + 12, true) !== end) throw safeError();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const replacementDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const output = new Map<string, string>();
  let central = directoryOffset;
  let local = 0;
  for (let index = 0; index < count; index += 1) {
    if (central + 46 > end || view.getUint32(central, true) !== 0x02014b50
      || view.getUint16(central + 8, true) !== 0x0800 || view.getUint16(central + 10, true) !== 0
      || view.getUint32(central + 42, true) !== local) throw safeError();
    const nameLength = view.getUint16(central + 28, true);
    const extraLength = view.getUint16(central + 30, true);
    const commentLength = view.getUint16(central + 32, true);
    const next = central + 46 + nameLength + extraLength + commentLength;
    const name = decoder.decode(bytes.subarray(central + 46, central + 46 + nameLength));
    const size = view.getUint32(central + 24, true);
    const checksum = view.getUint32(central + 16, true);
    const limit = name === "author-decisions.json" ? authorDecisionBackupMaxBytes
      : name === "source-index.json" ? authorDecisionJsonMaxBytes
        : name.startsWith("replacement-") ? authorDecisionReplacementMaxBytes : 16 * 1024;
    if (next > end || view.getUint32(central + 20, true) !== size || size > limit || output.has(name)
      || !/^(author-decisions\.json|source-index\.json|README\.txt|replacement-C-0[1-5]\.txt)$/.test(name)
      || local + 30 + nameLength + size > directoryOffset) throw safeError();
    if (view.getUint32(local, true) !== 0x04034b50 || view.getUint16(local + 6, true) !== 0x0800
      || view.getUint16(local + 8, true) !== 0 || view.getUint32(local + 14, true) !== checksum
      || view.getUint32(local + 18, true) !== size || view.getUint32(local + 22, true) !== size
      || view.getUint16(local + 26, true) !== nameLength || view.getUint16(local + 28, true) !== 0) throw safeError();
    const contentOffset = local + 30 + nameLength;
    const content = bytes.subarray(contentOffset, contentOffset + size);
    if (decoder.decode(bytes.subarray(local + 30, contentOffset)) !== name || crc32(content) !== checksum) throw safeError();
    output.set(name, name.startsWith("replacement-") ? replacementDecoder.decode(content) : decoder.decode(content));
    local = contentOffset + size;
    central = next;
  }
  if (central !== end || local !== directoryOffset || !output.has("author-decisions.json")
    || !output.has("source-index.json") || !output.has("README.txt")) throw safeError();
  return output;
}

export function parseOfflineAuthorDecisionWorkspaceZip(bytes: Uint8Array, sourceArchiveSha256: string) {
  const entries = parseStoredWorkspaceZip(bytes);
  const decisionsJson = entries.get("author-decisions.json")!;
  const sourceIndexJson = entries.get("source-index.json")!;
  const replacements: Partial<Record<AuthorDecisionIssueId, string>> = {};
  for (const issueId of authorDecisionIssueIds) {
    const value = entries.get(`replacement-${issueId}.txt`);
    if (value !== undefined) replacements[issueId] = value;
  }
  const allowed = new Set(["author-decisions.json", "source-index.json", "README.txt", ...Object.keys(replacements).map((issueId) => `replacement-${issueId}.txt`)]);
  if (Array.from(entries.keys()).some((name) => !allowed.has(name))) throw safeError();
  const draft = createOfflineAuthorDecisionDraft(sourceArchiveSha256, decisionsJson, sourceIndexJson, replacements);
  for (const item of draft.decisions) {
    const name = `replacement-${item.issue_id}.txt`;
    if (item.resolution === "REPLACE_CHAPTER" && (!entries.has(name) || item.replacement_file !== name)) throw safeError();
    if (item.resolution !== "REPLACE_CHAPTER" && entries.has(name)) throw safeError();
  }
  return draft;
}

function openDatabase(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(databaseName, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(objectStoreName)) request.result.createObjectStore(objectStoreName, { keyPath: "source_archive_sha256" });
      if (!request.result.objectStoreNames.contains(reviewCueStoreName)) request.result.createObjectStore(reviewCueStoreName, { keyPath: "source_archive_sha256" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(safeError());
    request.onblocked = () => reject(safeError());
  });
}

function defaultFactory() {
  if (typeof indexedDB === "undefined") throw safeError();
  return indexedDB;
}

export async function loadOfflineAuthorDecisionDraft(sourceArchiveSha256: string, factory?: IDBFactory): Promise<OfflineAuthorDecisionDraft | null> {
  if (!shaPattern.test(sourceArchiveSha256)) throw safeError();
  const database = await openDatabase(factory ?? defaultFactory());
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(objectStoreName, "readonly");
      const request = transaction.objectStore(objectStoreName).get(sourceArchiveSha256);
      request.onsuccess = () => {
        try {
          const draft = request.result ? validateOfflineAuthorDecisionDraft(request.result) : null;
          if (draft && draft.source_archive_sha256 !== sourceArchiveSha256) throw safeError();
          resolve(draft);
        } catch { reject(safeError()); }
      };
      request.onerror = () => reject(safeError());
      transaction.onabort = () => reject(safeError());
    });
  } finally { database.close(); }
}

export async function saveOfflineAuthorDecisionDraft(value: unknown, factory?: IDBFactory) {
  const draft = validateOfflineAuthorDecisionDraft(value);
  const database = await openDatabase(factory ?? defaultFactory());
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(objectStoreName, "readwrite");
      transaction.objectStore(objectStoreName).put(draft);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(safeError());
      transaction.onabort = () => reject(safeError());
    });
  } finally { database.close(); }
  return draft;
}

function normalizeStoredOfflineAuthorReviewCueIndex(value: unknown): { index: OfflineAuthorReviewCueIndex; migrated: boolean } {
  if (!isRecord(value) || !Array.isArray(value.items)) return { index: validateOfflineAuthorReviewCueIndex(value), migrated: false };
  let migrated = false;
  const items = value.items.map((item) => {
    if (!isRecord(item) || !Object.prototype.hasOwnProperty.call(item, "question")) return item;
    if (!exactKeys(item, ["issue_id", "locations", "question"]) || typeof item.question !== "string" || Array.from(item.question).length > 500) throw safeError();
    migrated = true;
    return { issue_id: item.issue_id, locations: item.locations };
  });
  const candidate = migrated ? { source_archive_sha256: value.source_archive_sha256, items } : value;
  return { index: validateOfflineAuthorReviewCueIndex(candidate), migrated };
}

function validateOfflineAuthorReviewCueIndex(value: unknown): OfflineAuthorReviewCueIndex {
  if (!isRecord(value) || !exactKeys(value, ["source_archive_sha256", "items"])
    || typeof value.source_archive_sha256 !== "string" || !shaPattern.test(value.source_archive_sha256)
    || !Array.isArray(value.items) || value.items.length !== authorDecisionIssueIds.length) throw safeError();
  const seen = new Set<string>();
  const items: OfflineAuthorReviewCueItem[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || !exactKeys(item, ["issue_id", "locations"]) || typeof item.issue_id !== "string"
      || !issueSet.has(item.issue_id) || seen.has(item.issue_id) || !Array.isArray(item.locations)) throw safeError();
    seen.add(item.issue_id);
    const identities = new Set<string>();
    const locations: OfflineAuthorReviewLocation[] = [];
    for (const location of item.locations) {
      if (!isRecord(location) || !exactKeys(location, ["chapter_number", "paragraph_number"])
        || !Number.isInteger(location.chapter_number) || (location.chapter_number as number) < 1 || (location.chapter_number as number) > 12
        || !Number.isSafeInteger(location.paragraph_number) || (location.paragraph_number as number) < 1) throw safeError();
      const identity = `${location.chapter_number}:${location.paragraph_number}`;
      if (identities.has(identity)) throw safeError();
      identities.add(identity);
      locations.push({ chapter_number: location.chapter_number as number, paragraph_number: location.paragraph_number as number });
    }
    items.push({ issue_id: item.issue_id as AuthorDecisionIssueId, locations });
  }
  if (authorDecisionIssueIds.some((issueId) => !seen.has(issueId))) throw safeError();
  return { source_archive_sha256: value.source_archive_sha256, items };
}

export async function loadOfflineAuthorDecisionReviewCueIndex(sourceArchiveSha256: string, factory?: IDBFactory): Promise<OfflineAuthorReviewCueIndex | null> {
  if (!shaPattern.test(sourceArchiveSha256)) throw safeError();
  const database = await openDatabase(factory ?? defaultFactory());
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(reviewCueStoreName, "readonly");
      const request = transaction.objectStore(reviewCueStoreName).get(sourceArchiveSha256);
      request.onsuccess = () => {
        try {
          if (!request.result) { resolve(null); return; }
          const normalized = normalizeStoredOfflineAuthorReviewCueIndex(request.result);
          if (normalized.index.source_archive_sha256 !== sourceArchiveSha256) throw safeError();
          if (!normalized.migrated) { resolve(normalized.index); return; }
          const migration = database.transaction(reviewCueStoreName, "readwrite");
          migration.objectStore(reviewCueStoreName).put(normalized.index);
          migration.oncomplete = () => resolve(normalized.index);
          migration.onerror = () => reject(safeError());
          migration.onabort = () => reject(safeError());
        } catch { reject(safeError()); }
      };
      request.onerror = () => reject(safeError());
      transaction.onabort = () => reject(safeError());
    });
  } finally { database.close(); }
}

export async function saveOfflineAuthorDecisionReviewCueIndex(value: unknown, factory?: IDBFactory): Promise<void> {
  const cues = validateOfflineAuthorReviewCueIndex(value);
  const database = await openDatabase(factory ?? defaultFactory());
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(reviewCueStoreName, "readwrite");
      transaction.objectStore(reviewCueStoreName).put(cues);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(safeError());
      transaction.onabort = () => reject(safeError());
    });
  } finally { database.close(); }
}
