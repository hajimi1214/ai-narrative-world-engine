import { offlineNoteCharacterCount } from "./offline-notes";
import {
  offlineBookChapterCount,
  offlineBookMarkdown,
  offlineBookMaxBytes,
  offlineBookText,
  parseOfflineBook,
  serializeOfflineBook,
  type OfflineBookBackup,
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

const hanCharacterPattern = new RegExp("[\\p{Unified_Ideograph}\\uF900-\\uFAFF\\u{2F800}-\\u{2FA1F}]", "gu");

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
    const hanCharacterCount = (chapter.body.match(hanCharacterPattern) ?? []).length;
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
  let directoryCursor = directoryOffset;
  let localCursor = 0;
  let bookJson: string | null = null;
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
    if (name === "book.json") bookJson = decoder.decode(content);
    localCursor = contentEnd;
    directoryCursor = nextDirectoryCursor;
  }
  if (directoryCursor !== end || localCursor !== directoryOffset || bookJson === null) throw invalidZip();
  return parseOfflineBook(bookJson);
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
