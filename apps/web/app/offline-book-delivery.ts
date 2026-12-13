import { offlineNoteCharacterCount } from "./offline-notes";
import {
  offlineBookChapterCount,
  offlineBookMarkdown,
  offlineBookMaxBytes,
  offlineBookText,
  parseOfflineBook,
  serializeOfflineBook,
  type OfflineBookBackup,
  type OfflineBookCandidateProvenance,
} from "./offline-book";

export type OfflineBookDeliveryFileName =
  | "manuscript.txt"
  | "manuscript.md"
  | "book.json"
  | "delivery-check.json";

export type OfflineBookDeliveryFile = {
  name: OfflineBookDeliveryFileName;
  content: string;
};

export type OfflineBookDeliveryChapterCheck = {
  number: number;
  title: string;
  has_body: boolean;
  saved_character_count: number;
  han_character_count: number;
  length_reference_status: "BELOW_REFERENCE" | "WITHIN_REFERENCE" | "ABOVE_REFERENCE";
  saved_at: string | null;
};

export type OfflineBookDeliveryCheck = {
  schema_version: "offline-book-delivery-check.v1";
  check_type: "STRUCTURE_ONLY";
  status: "INCOMPLETE" | "READY_FOR_STRUCTURAL_HANDOFF";
  title: string;
  planned_chapter_count: number;
  chapters: OfflineBookDeliveryChapterCheck[];
  missing_chapters: number[];
  missing_chapter_count: number;
  saved_character_count: number;
  total_saved_character_count: number;
  count_method: "Unicode code points (offlineNoteCharacterCount)";
  total_han_character_count: number;
  han_count_method: string;
  chapter_length_reference: {
    min_han_characters: 2500;
    max_han_characters: 3500;
    advisory_only: true;
  };
  literary_quality_status: "NOT_ASSESSED";
  quality_approval: "NOT_GRANTED";
  formal_quality_approval: "NOT_GRANTED";
  notice: string;
};

const deliveryFileNames: OfflineBookDeliveryFileName[] = [
  "manuscript.txt",
  "manuscript.md",
  "book.json",
  "delivery-check.json",
];

export const offlineBookDeliveryMaxBytes = 3 * offlineBookMaxBytes + 1024 * 1024;
export const offlineBookCandidateHandoffMaxBytes = offlineBookDeliveryMaxBytes + 2 * 1024 * 1024;

export type OfflineCandidateSourceArchiveType = "FOUR_FILE_WORKBENCH" | "ELEVEN_FILE_FULL_BUNDLE";
export type OfflineCandidateCompanionFreshnessStatus = "NOT_REASSESSED" | "NOT_INCLUDED";

export type OfflineCandidateHandoff = {
  book: OfflineBookBackup;
  sourceArchiveType: OfflineCandidateSourceArchiveType;
  sourceCompanionFilesNotInCandidate: string[];
  sourceArchiveSha256: string;
  candidateArchiveSha256: string;
  companionFreshnessStatus: OfflineCandidateCompanionFreshnessStatus;
  candidateStatus: "CANDIDATE_FOR_AUTHOR_REVIEW";
};

export const offlineCandidateProvenanceReceiptMaxBytes = 16 * 1024;

export type OfflineCandidateProvenanceReceipt = OfflineBookCandidateProvenance & {
  schema_version: "offline-candidate-provenance-receipt.v1";
  current_book_sha256: string;
  literary_quality_status: "NOT_ASSESSED";
  quality_approval: "NOT_GRANTED";
};

const candidateHandoffNames = ["candidate.zip", "decision-result.json", "candidate-status.json", "README.txt"] as const;
const candidateFileNames = ["book.json", "delivery-check.json", "manuscript.md", "manuscript.txt"] as const;
const sourceCompanionNames = [
  "manuscript.epub",
  "人物设定集.md",
  "全书连续性审读清单.md",
  "潮汐回声_十二章离线交付与连续性清单.md",
  "版本记录.md",
  "章节摘要.md",
  "设定·时间线·伏笔索引.md",
].sort();

// Freeze Unicode 17.0.0 PropList.txt ranges to avoid runtime Unicode-version drift.
// Retain the existing full compatibility blocks alongside Unified_Ideograph.
const unicode17UnifiedIdeographAndCompatibilityRanges = [
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x20000, 0x2a6df],
  [0x2a700, 0x2b81d],
  [0x2b820, 0x2cead],
  [0x2ceb0, 0x2ebe0],
  [0x2ebf0, 0x2ee5d],
  [0x2f800, 0x2fa1f],
  [0x30000, 0x3134a],
  [0x31350, 0x33479],
] as const;

export function offlineBookHanCharacterCount(value: string) {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index)!;
    if (codePoint > 0xffff) index += 1;
    for (const [start, end] of unicode17UnifiedIdeographAndCompatibilityRanges) {
      if (codePoint < start) break;
      if (codePoint <= end) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

function writeUint16(value: number) {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function writeUint32(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function joinBytes(parts: Uint8Array[]) {
  const totalLength = parts.reduce((total, part) => total + part.byteLength, 0);
  const joined = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

function hasExpectedDeliveryFiles(files: OfflineBookDeliveryFile[]) {
  return files.length === deliveryFileNames.length
    && deliveryFileNames.every((name) => files.some((file) => file.name === name))
    && new Set(files.map((file) => file.name)).size === deliveryFileNames.length;
}

function buildDeliveryCheck(book: OfflineBookBackup): OfflineBookDeliveryCheck {
  const chapters: OfflineBookDeliveryChapterCheck[] = book.chapters.map((chapter) => {
    const hanCharacterCount = offlineBookHanCharacterCount(chapter.body);
    return {
      number: chapter.number,
      title: chapter.title,
      has_body: chapter.body.trim().length > 0,
      saved_character_count: offlineNoteCharacterCount(chapter.body),
      han_character_count: hanCharacterCount,
      length_reference_status: hanCharacterCount < 2500 ? "BELOW_REFERENCE" : hanCharacterCount > 3500 ? "ABOVE_REFERENCE" : "WITHIN_REFERENCE",
      saved_at: chapter.saved_at,
    };
  });
  const missingChapters = chapters.filter((chapter) => !chapter.has_body).map((chapter) => chapter.number);
  const savedCharacterCount = chapters.reduce((total, chapter) => total + chapter.saved_character_count, 0);
  return {
    schema_version: "offline-book-delivery-check.v1",
    check_type: "STRUCTURE_ONLY",
    status: missingChapters.length === 0 ? "READY_FOR_STRUCTURAL_HANDOFF" : "INCOMPLETE",
    title: book.title,
    planned_chapter_count: offlineBookChapterCount,
    chapters,
    missing_chapters: missingChapters,
    missing_chapter_count: missingChapters.length,
    saved_character_count: savedCharacterCount,
    total_saved_character_count: savedCharacterCount,
    count_method: "Unicode code points (offlineNoteCharacterCount)",
    total_han_character_count: chapters.reduce((total, chapter) => total + chapter.han_character_count, 0),
    han_count_method: "Unicode Unified_Ideograph + CJK compatibility ranges U+F900–U+FAFF, U+2F800–U+2FA1F",
    chapter_length_reference: {
      min_han_characters: 2500,
      max_han_characters: 3500,
      advisory_only: true,
    },
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
    formal_quality_approval: "NOT_GRANTED",
    notice: "此报告只检查已保存本机稿的结构完整性，不代表文学审校、正式质量批准或完整小说交付。每章约2,500–3,500汉字仅作篇幅参考。",
  };
}

export function buildOfflineBookDelivery(book: OfflineBookBackup) {
  const bookJson = serializeOfflineBook(book);
  const validatedBook = JSON.parse(bookJson) as OfflineBookBackup;
  const deliveryCheck = buildDeliveryCheck(validatedBook);
  const files: OfflineBookDeliveryFile[] = [
    { name: "manuscript.txt", content: offlineBookText(validatedBook) },
    { name: "manuscript.md", content: offlineBookMarkdown(validatedBook) },
    { name: "book.json", content: bookJson },
    { name: "delivery-check.json", content: JSON.stringify(deliveryCheck, null, 2) },
  ];
  return { files, deliveryCheck };
}

export function createOfflineBookDeliveryZip(files: OfflineBookDeliveryFile[]) {
  if (!hasExpectedDeliveryFiles(files)) throw new Error("本机交付包文件清单无效。");
  return createStoredZip(files);
}

function matchesDeliveryCheck(value: unknown, expected: OfflineBookDeliveryCheck) {
  if (!isRecord(value)) return false;
  const summaryFields = [
    "schema_version", "check_type", "status", "title", "planned_chapter_count",
    "missing_chapter_count", "saved_character_count", "total_saved_character_count",
    "count_method", "total_han_character_count", "literary_quality_status",
    "quality_approval", "formal_quality_approval",
  ] as const;
  if (summaryFields.some((field) => value[field] !== expected[field])
    || typeof value.han_count_method !== "string" || typeof value.notice !== "string"
    || !isRecord(value.chapter_length_reference)
    || value.chapter_length_reference.min_han_characters !== 2500
    || value.chapter_length_reference.max_han_characters !== 3500
    || value.chapter_length_reference.advisory_only !== true
    || !Array.isArray(value.missing_chapters)
    || value.missing_chapters.length !== expected.missing_chapters.length
    || value.missing_chapters.some((number, index) => number !== expected.missing_chapters[index])
    || !Array.isArray(value.chapters) || value.chapters.length !== offlineBookChapterCount) return false;

  const expectedChapters = new Map(expected.chapters.map((chapter) => [chapter.number, chapter]));
  const seen = new Set<number>();
  const chapterFields = [
    "title", "has_body", "saved_character_count", "han_character_count",
    "length_reference_status", "saved_at",
  ] as const;
  for (const chapter of value.chapters) {
    if (!isRecord(chapter) || typeof chapter.number !== "number" || !Number.isInteger(chapter.number)
      || seen.has(chapter.number)) return false;
    const expectedChapter = expectedChapters.get(chapter.number);
    if (!expectedChapter || chapterFields.some((field) => chapter[field] !== expectedChapter[field])) return false;
    seen.add(chapter.number);
  }
  return seen.size === offlineBookChapterCount;
}

export function parseOfflineBookDeliveryZip(bytes: Uint8Array): OfflineBookBackup {
  const invalidZip = () => new Error("这不是有效的本机保存稿 ZIP；请选择本工作台导出的 ZIP 或整书 JSON 备份。");
  if (bytes.byteLength < 22 || bytes.byteLength > offlineBookDeliveryMaxBytes) throw invalidZip();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  if (view.getUint32(end, true) !== 0x06054b50
    || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== deliveryFileNames.length
    || view.getUint16(end + 10, true) !== deliveryFileNames.length
    || view.getUint16(end + 20, true) !== 0) throw invalidZip();
  const directoryOffset = view.getUint32(end + 16, true);
  if (directoryOffset + view.getUint32(end + 12, true) !== end) throw invalidZip();

  // Only accept the bounded Store layout emitted above; no decompression or filesystem writes.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seen = new Set<string>();
  const contents = new Map<string, string>();
  let directoryCursor = directoryOffset;
  let localCursor = 0;
  for (let index = 0; index < deliveryFileNames.length; index += 1) {
    if (directoryCursor + 46 > end || view.getUint32(directoryCursor, true) !== 0x02014b50
      || view.getUint16(directoryCursor + 6, true) !== 20
      || view.getUint16(directoryCursor + 8, true) !== 0x0800
      || view.getUint16(directoryCursor + 10, true) !== 0
      || view.getUint16(directoryCursor + 30, true) !== 0
      || view.getUint16(directoryCursor + 32, true) !== 0
      || view.getUint16(directoryCursor + 34, true) !== 0
      || view.getUint32(directoryCursor + 42, true) !== localCursor) throw invalidZip();
    const nameLength = view.getUint16(directoryCursor + 28, true);
    const nextDirectoryCursor = directoryCursor + 46 + nameLength;
    if (nextDirectoryCursor > end) throw invalidZip();
    const name = decoder.decode(bytes.subarray(directoryCursor + 46, nextDirectoryCursor));
    if (!deliveryFileNames.includes(name as OfflineBookDeliveryFileName) || seen.has(name)) throw invalidZip();
    seen.add(name);
    const checksum = view.getUint32(directoryCursor + 16, true);
    const size = view.getUint32(directoryCursor + 20, true);
    if (size !== view.getUint32(directoryCursor + 24, true)
      || (name === "book.json" && size > offlineBookMaxBytes)
      || localCursor + 30 + nameLength > directoryOffset) throw invalidZip();
    if (view.getUint32(localCursor, true) !== 0x04034b50
      || view.getUint16(localCursor + 4, true) !== 20
      || view.getUint16(localCursor + 6, true) !== 0x0800
      || view.getUint16(localCursor + 8, true) !== 0
      || view.getUint16(localCursor + 10, true) !== view.getUint16(directoryCursor + 12, true)
      || view.getUint16(localCursor + 12, true) !== view.getUint16(directoryCursor + 14, true)
      || view.getUint32(localCursor + 14, true) !== checksum
      || view.getUint32(localCursor + 18, true) !== size
      || view.getUint32(localCursor + 22, true) !== size
      || view.getUint16(localCursor + 26, true) !== nameLength
      || view.getUint16(localCursor + 28, true) !== 0) throw invalidZip();
    const contentOffset = localCursor + 30 + nameLength;
    const contentEnd = contentOffset + size;
    if (contentEnd > directoryOffset
      || decoder.decode(bytes.subarray(localCursor + 30, contentOffset)) !== name) throw invalidZip();
    const content = bytes.subarray(contentOffset, contentEnd);
    if (crc32(content) !== checksum) throw invalidZip();
    contents.set(name, decoder.decode(content));
    localCursor = contentEnd;
    directoryCursor = nextDirectoryCursor;
  }
  if (directoryCursor !== end || localCursor !== directoryOffset) throw invalidZip();
  try {
    const bookJson = contents.get("book.json");
    if (bookJson === undefined) throw invalidZip();
    const sourceTitle = (JSON.parse(bookJson) as { title: string }).title;
    const book = parseOfflineBook(bookJson);
    const expectedCheck = { ...buildDeliveryCheck(book), title: sourceTitle };
    const text = offlineBookText(book);
    const markdown = offlineBookMarkdown(book);
    // The browser normalizes book titles on restore; Python candidates retain
    // the source title. Validate its original prefix before returning the copy.
    if (contents.get("manuscript.txt") !== sourceTitle + text.slice(book.title.length)
      || contents.get("manuscript.md") !== `# ${sourceTitle}` + markdown.slice(book.title.length + 2)
      || !matchesDeliveryCheck(JSON.parse(contents.get("delivery-check.json")!), expectedCheck)) throw invalidZip();
    return book;
  } catch {
    // JSON parser diagnostics may contain content from the private manuscript.
    throw invalidZip();
  }
}

function readCandidateHandoffZip(bytes: Uint8Array) {
  const invalidHandoff = () => new Error("这不是有效的作者候选交接 ZIP；请重新选择完整交接包。");
  if (bytes.byteLength < 22 || bytes.byteLength > offlineBookCandidateHandoffMaxBytes) throw invalidHandoff();

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  if (view.getUint32(end, true) !== 0x06054b50
    || view.getUint16(end + 4, true) !== 0
    || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== candidateHandoffNames.length
    || view.getUint16(end + 10, true) !== candidateHandoffNames.length
    || view.getUint16(end + 20, true) !== 0) throw invalidHandoff();

  const directoryOffset = view.getUint32(end + 16, true);
  const directorySize = view.getUint32(end + 12, true);
  if (directoryOffset + directorySize !== end) throw invalidHandoff();

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map<string, Uint8Array>();
  let directoryCursor = directoryOffset;
  let localCursor = 0;
  let totalFileBytes = 0;

  for (let index = 0; index < candidateHandoffNames.length; index += 1) {
    if (directoryCursor + 46 > end || view.getUint32(directoryCursor, true) !== 0x02014b50
      || view.getUint16(directoryCursor + 6, true) !== 20
      || view.getUint16(directoryCursor + 8, true) !== 0x0800
      || view.getUint16(directoryCursor + 10, true) !== 0
      || view.getUint16(directoryCursor + 30, true) !== 0
      || view.getUint16(directoryCursor + 32, true) !== 0
      || view.getUint16(directoryCursor + 34, true) !== 0
      || view.getUint32(directoryCursor + 42, true) !== localCursor) throw invalidHandoff();

    const nameLength = view.getUint16(directoryCursor + 28, true);
    const nextDirectoryCursor = directoryCursor + 46 + nameLength;
    if (nextDirectoryCursor > end) throw invalidHandoff();
    const name = decoder.decode(bytes.subarray(directoryCursor + 46, nextDirectoryCursor));
    if (name !== candidateHandoffNames[index] || entries.has(name)) throw invalidHandoff();

    const checksum = view.getUint32(directoryCursor + 16, true);
    const compressedSize = view.getUint32(directoryCursor + 20, true);
    const uncompressedSize = view.getUint32(directoryCursor + 24, true);
    const maxSize = name === "candidate.zip" ? offlineBookDeliveryMaxBytes : name === "README.txt" ? 16 * 1024 : 256 * 1024;
    if (compressedSize !== uncompressedSize || uncompressedSize > maxSize
      || localCursor + 30 + nameLength > directoryOffset) throw invalidHandoff();

    if (view.getUint32(localCursor, true) !== 0x04034b50
      || view.getUint16(localCursor + 4, true) !== 20
      || view.getUint16(localCursor + 6, true) !== 0x0800
      || view.getUint16(localCursor + 8, true) !== 0
      || view.getUint16(localCursor + 10, true) !== view.getUint16(directoryCursor + 12, true)
      || view.getUint16(localCursor + 12, true) !== view.getUint16(directoryCursor + 14, true)
      || view.getUint32(localCursor + 14, true) !== checksum
      || view.getUint32(localCursor + 18, true) !== uncompressedSize
      || view.getUint32(localCursor + 22, true) !== uncompressedSize
      || view.getUint16(localCursor + 26, true) !== nameLength
      || view.getUint16(localCursor + 28, true) !== 0) throw invalidHandoff();

    const contentOffset = localCursor + 30 + nameLength;
    const contentEnd = contentOffset + uncompressedSize;
    if (contentEnd > directoryOffset
      || decoder.decode(bytes.subarray(localCursor + 30, contentOffset)) !== name) throw invalidHandoff();
    const content = bytes.slice(contentOffset, contentEnd);
    if (crc32(content) !== checksum) throw invalidHandoff();

    entries.set(name, content);
    totalFileBytes += uncompressedSize;
    if (totalFileBytes > offlineBookCandidateHandoffMaxBytes) throw invalidHandoff();
    localCursor = contentEnd;
    directoryCursor = nextDirectoryCursor;
  }

  if (directoryCursor !== end || localCursor !== directoryOffset) throw invalidHandoff();
  return entries;
}

function readHandoffJson(entries: Map<string, Uint8Array>, name: string) {
  const content = entries.get(name);
  if (!content) throw new Error("候选交接包内容不完整。");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)) as unknown;
  } catch {
    throw new Error("候选交接包状态文件无效。");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function equalStringLists(value: unknown, expected: readonly string[]) {
  return Array.isArray(value) && value.length === expected.length
    && value.every((item, index) => item === expected[index]);
}

async function sha256Hex(bytes: Uint8Array) {
  if (!globalThis.crypto?.subtle) throw new Error("此浏览器无法验证候选交接包哈希。");
  const digestInput = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(digestInput).set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", digestInput);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Text(value: string) {
  return sha256Hex(new TextEncoder().encode(value));
}

function invalidProvenanceReceipt() {
  return new Error("来源追踪收据无效或与当前已保存稿不匹配；原稿和来源记录未更改，请重新选择配对文件。");
}

function receiptProvenance(value: unknown): OfflineBookCandidateProvenance {
  if (!isRecord(value)
    || !isSha256(value.source_archive_sha256) || !isSha256(value.candidate_archive_sha256)
    || (value.companion_freshness_status !== "NOT_REASSESSED" && value.companion_freshness_status !== "NOT_INCLUDED")
    || value.candidate_status !== "CANDIDATE_FOR_AUTHOR_REVIEW") throw invalidProvenanceReceipt();
  return {
    source_archive_sha256: value.source_archive_sha256,
    candidate_archive_sha256: value.candidate_archive_sha256,
    companion_freshness_status: value.companion_freshness_status,
    candidate_status: value.candidate_status,
  };
}

function savedBookReceiptSnapshot(book: OfflineBookBackup) {
  const normalized = parseOfflineBook(serializeOfflineBook(book));
  // A read creates a new exported_at. Bind the saved content and save times,
  // so downloading the same snapshot twice does not invalidate its receipt.
  return JSON.stringify({
    schema_version: normalized.schema_version,
    title: normalized.title,
    chapters: normalized.chapters.map((chapter) => ({
      number: chapter.number,
      title: chapter.title,
      body: chapter.body,
      saved_at: chapter.saved_at,
    })),
  });
}

export async function createOfflineCandidateProvenanceReceipt(
  book: OfflineBookBackup,
  provenance: OfflineBookCandidateProvenance,
): Promise<OfflineCandidateProvenanceReceipt> {
  try {
    if (!isRecord(provenance)
      || Object.keys(provenance).sort().join(",") !== "candidate_archive_sha256,candidate_status,companion_freshness_status,source_archive_sha256") throw invalidProvenanceReceipt();
    const source = receiptProvenance(provenance);
    return {
      schema_version: "offline-candidate-provenance-receipt.v1",
      current_book_sha256: await sha256Text(savedBookReceiptSnapshot(book)),
      ...source,
      literary_quality_status: "NOT_ASSESSED",
      quality_approval: "NOT_GRANTED",
    };
  } catch { throw invalidProvenanceReceipt(); }
}

function parseReceiptObject(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  if (!isRecord(value)) throw invalidProvenanceReceipt();
  // This format has only string fields. Count its raw keys before accepting
  // JSON.parse's last-key-wins semantics, including escaped duplicate keys.
  const seen = new Set<string>();
  const field = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*"(?:[^"\\]|\\.)*"\s*/;
  let offset = json.indexOf("{") + 1;
  while (true) {
    const match = field.exec(json.slice(offset));
    if (!match) throw invalidProvenanceReceipt();
    const key = JSON.parse(`"${match[1]}"`) as string;
    if (seen.has(key)) throw invalidProvenanceReceipt();
    seen.add(key);
    offset += match[0].length;
    if (json[offset] === "}") break;
    if (json[offset] !== ",") throw invalidProvenanceReceipt();
    offset += 1;
  }
  if (seen.size !== Object.keys(value).length) throw invalidProvenanceReceipt();
  return value;
}

export async function parseOfflineCandidateProvenanceReceipt(
  json: string,
  book: OfflineBookBackup,
): Promise<OfflineBookCandidateProvenance> {
  try {
    if (typeof json !== "string" || new TextEncoder().encode(json).byteLength > offlineCandidateProvenanceReceiptMaxBytes) throw invalidProvenanceReceipt();
    const value = parseReceiptObject(json);
    const expectedKeys = "candidate_archive_sha256,candidate_status,companion_freshness_status,current_book_sha256,literary_quality_status,quality_approval,schema_version,source_archive_sha256";
    if (Object.keys(value).sort().join(",") !== expectedKeys
      || value.schema_version !== "offline-candidate-provenance-receipt.v1"
      || !isSha256(value.current_book_sha256)
      || value.literary_quality_status !== "NOT_ASSESSED" || value.quality_approval !== "NOT_GRANTED") throw invalidProvenanceReceipt();
    const provenance = receiptProvenance(value);
    if (await sha256Text(savedBookReceiptSnapshot(book)) !== value.current_book_sha256) throw invalidProvenanceReceipt();
    return provenance;
  } catch { throw invalidProvenanceReceipt(); }
}

export async function parseOfflineCandidateHandoffZip(bytes: Uint8Array): Promise<OfflineCandidateHandoff> {
  const entries = readCandidateHandoffZip(bytes);
  const candidateBytes = entries.get("candidate.zip");
  const readmeBytes = entries.get("README.txt");
  if (!candidateBytes || !readmeBytes) throw new Error("候选交接包内容不完整。");

  const candidateStatus = readHandoffJson(entries, "candidate-status.json");
  const decisionResult = readHandoffJson(entries, "decision-result.json");
  if (!isRecord(candidateStatus) || !isRecord(decisionResult)
    || candidateStatus.schema_version !== "offline-candidate-handoff.v1"
    || candidateStatus.status !== "CANDIDATE_FOR_AUTHOR_REVIEW"
    || candidateStatus.check_type !== "STRUCTURE_ONLY"
    || candidateStatus.literary_quality_status !== "NOT_ASSESSED"
    || candidateStatus.quality_approval !== "NOT_GRANTED"
    || candidateStatus.formal_quality_approval !== "NOT_GRANTED"
    || candidateStatus.companion_freshness_status !== "NOT_REASSESSED" && candidateStatus.companion_freshness_status !== "NOT_INCLUDED"
    || candidateStatus.source_archive_type !== "FOUR_FILE_WORKBENCH" && candidateStatus.source_archive_type !== "ELEVEN_FILE_FULL_BUNDLE"
    || !isSha256(candidateStatus.source_archive_sha256)
    || !isSha256(candidateStatus.candidate_archive_sha256)
    || !equalStringLists(candidateStatus.candidate_file_names, candidateFileNames)
    || typeof candidateStatus.next_action !== "string" || !candidateStatus.next_action
    || decisionResult.schema_version !== "author-decision-result.v1"
    || decisionResult.status !== "CANDIDATE_CREATED"
    || decisionResult.check_type !== "STRUCTURE_ONLY"
    || decisionResult.literary_quality_status !== "NOT_ASSESSED"
    || decisionResult.quality_approval !== "NOT_GRANTED"
    || decisionResult.source_archive_sha256 !== candidateStatus.source_archive_sha256
    || decisionResult.candidate_archive_sha256 !== candidateStatus.candidate_archive_sha256
    || !isSha256(decisionResult.source_archive_sha256)
    || !isSha256(decisionResult.candidate_archive_sha256)
    || !Array.isArray(candidateStatus.source_companion_files_not_in_candidate)) {
    throw new Error("候选交接包状态与质量标记无效。");
  }

  const sourceArchiveType = candidateStatus.source_archive_type as OfflineCandidateSourceArchiveType;
  const expectedCompanions = sourceArchiveType === "FOUR_FILE_WORKBENCH" ? [] : sourceCompanionNames;
  if (!equalStringLists(candidateStatus.source_companion_files_not_in_candidate, expectedCompanions)
    || candidateStatus.companion_freshness_status !== (expectedCompanions.length ? "NOT_REASSESSED" : "NOT_INCLUDED")) {
    throw new Error("候选交接包的配套资料状态无效。");
  }

  const decisions = decisionResult.decisions;
  const changedChapters = decisionResult.changed_chapters;
  if (!Array.isArray(decisions) || decisions.length !== 5 || !Array.isArray(changedChapters) || changedChapters.length === 0) {
    throw new Error("候选交接包缺少有效的作者决定记录。");
  }
  const decisionIds = new Set<string>();
  const replacementChapters = new Set<number>();
  for (const decision of decisions) {
    if (!isRecord(decision) || typeof decision.issue_id !== "string"
      || !/^C-0[1-5]$/.test(decision.issue_id) || decisionIds.has(decision.issue_id)
      || !["UNDECIDED", "DEFER", "KEEP", "REPLACE_CHAPTER"].includes(String(decision.resolution))) {
      throw new Error("候选交接包的作者决定记录无效。");
    }
    decisionIds.add(decision.issue_id);
    if (decision.resolution === "REPLACE_CHAPTER") {
      if (typeof decision.chapter_number !== "number" || !Number.isInteger(decision.chapter_number)
        || decision.chapter_number < 1 || decision.chapter_number > offlineBookChapterCount
        || decision.chapter_number === 3 || replacementChapters.has(decision.chapter_number)) {
        throw new Error("候选交接包的替换章节记录无效。");
      }
      replacementChapters.add(decision.chapter_number);
    }
  }
  if (decisionIds.size !== 5) throw new Error("候选交接包的作者决定记录不完整。");

  const changedNumbers = new Set<number>();
  const verifiedChanges: { chapter_number: number; after_body_sha256: string }[] = [];
  for (const change of changedChapters) {
    if (!isRecord(change) || typeof change.chapter_number !== "number"
      || !replacementChapters.has(change.chapter_number) || changedNumbers.has(change.chapter_number)
      || !isSha256(change.before_body_sha256) || !isSha256(change.after_body_sha256)) {
      throw new Error("候选交接包的章节变更记录无效。");
    }
    changedNumbers.add(change.chapter_number);
    verifiedChanges.push({
      chapter_number: change.chapter_number,
      after_body_sha256: change.after_body_sha256,
    });
  }
  if (changedNumbers.size !== replacementChapters.size) throw new Error("候选交接包的章节变更记录不完整。");

  const candidateHash = candidateStatus.candidate_archive_sha256;
  if (await sha256Hex(candidateBytes) !== candidateHash) throw new Error("候选交接包中的章节 ZIP 哈希不匹配。");
  new TextDecoder("utf-8", { fatal: true }).decode(readmeBytes);

  const book = parseOfflineBookDeliveryZip(candidateBytes);
  const chaptersByNumber = new Map(book.chapters.map((chapter) => [chapter.number, chapter]));
  for (const change of verifiedChanges) {
    const chapter = chaptersByNumber.get(change.chapter_number);
    if (!chapter || await sha256Text(chapter.body) !== change.after_body_sha256) {
      throw new Error("候选交接包的章节变更哈希与候选正文不匹配。");
    }
  }

  return {
    book,
    sourceArchiveType,
    sourceCompanionFilesNotInCandidate: expectedCompanions.slice(),
    sourceArchiveSha256: candidateStatus.source_archive_sha256,
    candidateArchiveSha256: candidateStatus.candidate_archive_sha256,
    companionFreshnessStatus: candidateStatus.companion_freshness_status,
    candidateStatus: candidateStatus.status,
  };
}

export function createStoredZip(files: { name: string; content: string }[]) {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const content = encoder.encode(file.content);
    const checksum = crc32(content);
    const localHeader = joinBytes([
      writeUint32(0x04034b50),
      writeUint16(20),
      writeUint16(0x0800),
      writeUint16(0),
      writeUint16(0),
      writeUint16(0x0021),
      writeUint32(checksum),
      writeUint32(content.byteLength),
      writeUint32(content.byteLength),
      writeUint16(name.byteLength),
      writeUint16(0),
      name,
      content,
    ]);
    localParts.push(localHeader);
    centralParts.push(joinBytes([
      writeUint32(0x02014b50),
      writeUint16(20),
      writeUint16(20),
      writeUint16(0x0800),
      writeUint16(0),
      writeUint16(0),
      writeUint16(0x0021),
      writeUint32(checksum),
      writeUint32(content.byteLength),
      writeUint32(content.byteLength),
      writeUint16(name.byteLength),
      writeUint16(0),
      writeUint16(0),
      writeUint16(0),
      writeUint16(0),
      writeUint32(0),
      writeUint32(localOffset),
      name,
    ]));
    localOffset += localHeader.byteLength;
  }

  const centralDirectory = joinBytes(centralParts);
  return joinBytes([
    joinBytes(localParts),
    centralDirectory,
    writeUint32(0x06054b50),
    writeUint16(0),
    writeUint16(0),
    writeUint16(files.length),
    writeUint16(files.length),
    writeUint32(centralDirectory.byteLength),
    writeUint32(localOffset),
    writeUint16(0),
  ]);
}

export function offlineBookDeliveryFilename(title: string) {
  const safeTitle = title.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "local-book";
  return `${safeTitle}-local-saved-manuscript-package.zip`;
}
