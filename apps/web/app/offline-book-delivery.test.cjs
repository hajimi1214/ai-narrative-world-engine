const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function loadTypeScript(filename, imports = {}) {
  const source = fs.readFileSync(path.join(__dirname, filename), "utf8");
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      assert.ok(name in imports, `unexpected dependency ${name}`);
      return imports[name];
    },
    TextEncoder,
    TextDecoder,
    Date,
    Uint8Array,
  });
  return exports;
}

const notes = loadTypeScript("offline-notes.ts");
const book = loadTypeScript("offline-book.ts", { "./offline-notes": notes });
const delivery = loadTypeScript("offline-book-delivery.ts", {
  "./offline-book": book,
  "./offline-notes": notes,
});
const savedAt = "2026-12-11T12:00:00.000Z";
const expectedNames = ["manuscript.txt", "manuscript.md", "book.json", "delivery-check.json"];
const plain = (value) => JSON.parse(JSON.stringify(value));

function backupFixture(withSavedChapters = true) {
  return {
    schema_version: "offline-book.v1",
    title: "合成潮汐🌊工作稿",
    exported_at: savedAt,
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `合成第${index + 1}章`,
      body: withSavedChapters && index === 0 ? "A🌊e\u0301\n字" : withSavedChapters && index === 1 ? "🙂" : "",
      saved_at: withSavedChapters && index < 2 ? savedAt : null,
    })),
  };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readZip(bytes) {
  const source = Buffer.from(bytes);
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const localEntries = [];
  let offset = 0;
  while (offset + 4 <= source.length && view.getUint32(offset, true) === 0x04034b50) {
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const modifiedDate = view.getUint16(offset + 12, true);
    const checksum = view.getUint32(offset + 14, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = decoder.decode(source.subarray(nameStart, nameStart + nameLength));
    const data = source.subarray(dataStart, dataStart + compressedSize);
    assert.equal(flags & 0x0800, 0x0800, `${name} must declare UTF-8 filenames`);
    assert.equal(method, 0, `${name} must use ZIP Store without compression`);
    assert.equal(modifiedDate, 0x0021, `${name} must use a valid fixed ZIP date`);
    assert.equal(compressedSize, uncompressedSize, `${name} Store size must match`);
    assert.equal(data.length, uncompressedSize, `${name} data must not be truncated`);
    assert.equal(checksum, crc32(data), `${name} local CRC32 must match its content`);
    localEntries.push({ name, data: Buffer.from(data), checksum, flags, method, offset });
    offset = dataStart + compressedSize;
  }

  const centralOffset = offset;
  const centralEntries = [];
  while (offset + 4 <= source.length && view.getUint32(offset, true) === 0x02014b50) {
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const modifiedDate = view.getUint16(offset + 14, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + 46;
    const name = decoder.decode(source.subarray(nameStart, nameStart + nameLength));
    assert.equal(flags & 0x0800, 0x0800);
    assert.equal(method, 0);
    assert.equal(modifiedDate, 0x0021);
    assert.equal(compressedSize, uncompressedSize);
    centralEntries.push({ name, checksum, compressedSize, localOffset });
    offset = nameStart + nameLength + extraLength + commentLength;
  }

  assert.equal(view.getUint32(offset, true), 0x06054b50, "ZIP must end with EOCD");
  assert.equal(view.getUint16(offset + 4, true), 0, "ZIP must not span disks");
  assert.equal(view.getUint16(offset + 6, true), 0, "central directory must be on the same disk");
  assert.equal(view.getUint16(offset + 8, true), localEntries.length, "EOCD disk entry count must match");
  assert.equal(view.getUint16(offset + 10, true), centralEntries.length, "EOCD total entry count must match");
  assert.equal(view.getUint32(offset + 12, true), offset - centralOffset, "EOCD central-directory size must match");
  assert.equal(view.getUint32(offset + 16, true), centralOffset, "EOCD central-directory offset must match");
  assert.equal(view.getUint16(offset + 20, true), 0, "ZIP must not have an undeclared trailing comment");
  assert.equal(offset + 22, source.length, "EOCD must be the final record");
  assert.deepEqual(centralEntries.map((entry) => entry.name), localEntries.map((entry) => entry.name));
  for (const [index, entry] of centralEntries.entries()) {
    assert.equal(entry.localOffset, localEntries[index].offset, `${entry.name} must point at its local header`);
    assert.equal(entry.checksum, localEntries[index].checksum, `${entry.name} central CRC must match`);
    assert.equal(entry.compressedSize, localEntries[index].data.length);
  }
  return localEntries;
}

test("delivery package includes exactly the four promised files using the supplied saved snapshot", () => {
  const source = backupFixture();
  const { files, deliveryCheck } = delivery.buildOfflineBookDelivery(source);
  assert.deepEqual(plain(files.map((file) => file.name)), expectedNames);
  assert.equal(new Set(files.map((file) => file.name)).size, 4, "the package must contain each promised filename once");
  assert.deepEqual(plain(files.map((file) => Object.keys(file).sort())), Array.from({ length: 4 }, () => ["content", "name"]));
  assert.equal(files.find((file) => file.name === "manuscript.txt").content, book.offlineBookText(source));
  assert.equal(files.find((file) => file.name === "manuscript.md").content, book.offlineBookMarkdown(source));
  assert.deepEqual(plain(JSON.parse(files.find((file) => file.name === "book.json").content)), plain(source));
  assert.deepEqual(plain(book.parseOfflineBook(files.find((file) => file.name === "book.json").content)), plain(source));
  assert.deepEqual(JSON.parse(files.find((file) => file.name === "delivery-check.json").content), plain(deliveryCheck));
  assert.equal(deliveryCheck.status, "INCOMPLETE");
  assert.equal(deliveryCheck.check_type, "STRUCTURE_ONLY");
  assert.equal(deliveryCheck.quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.formal_quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.literary_quality_status, "NOT_ASSESSED");
  assert.match(deliveryCheck.notice, /只检查.*结构完整性/);
  assert.match(deliveryCheck.notice, /不代表文学审校、正式质量批准或完整小说交付/);
  assert.equal(deliveryCheck.count_method, "Unicode code points (offlineNoteCharacterCount)");
  assert.equal(deliveryCheck.saved_character_count, 7, "count must use code points, including combining marks and line breaks");
  assert.equal(deliveryCheck.total_saved_character_count, 7);
  assert.equal(deliveryCheck.planned_chapter_count, 12);
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.deepEqual(plain(deliveryCheck.chapters), source.chapters.map((chapter) => ({
    number: chapter.number,
    title: chapter.title,
    has_body: chapter.body.trim().length > 0,
    saved_character_count: notes.offlineNoteCharacterCount(chapter.body),
    saved_at: chapter.saved_at,
  })));
  assert.deepEqual(plain(deliveryCheck.missing_chapters), Array.from({ length: 10 }, (_, index) => index + 3));
  assert.equal(deliveryCheck.missing_chapter_count, 10);
});

test("missing or whitespace-only saved chapters are reported without implying quality approval", () => {
  const source = backupFixture(false);
  source.chapters[0].body = "  \n　";
  source.chapters[0].saved_at = savedAt;
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(source);
  assert.equal(deliveryCheck.status, "INCOMPLETE");
  assert.equal(deliveryCheck.check_type, "STRUCTURE_ONLY");
  assert.equal(deliveryCheck.quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.saved_character_count, notes.offlineNoteCharacterCount(source.chapters[0].body));
  assert.equal(deliveryCheck.saved_character_count, 4, "spaces and line breaks remain saved code points");
  assert.equal(deliveryCheck.chapters[0].has_body, false);
  assert.equal(deliveryCheck.chapters[0].saved_character_count, 4);
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.equal(deliveryCheck.missing_chapter_count, 12);
  assert.deepEqual(
    plain(deliveryCheck.missing_chapters),
    Array.from({ length: 12 }, (_, index) => index + 1),
    "empty and whitespace-only chapters must remain visible in the missing-chapter list",
  );
});

test("twelve non-empty saved chapters permit only a structural handoff, never quality approval", () => {
  const source = backupFixture(false);
  source.chapters = source.chapters.map((chapter) => ({ ...chapter, body: `合成正文🌊${chapter.number}`, saved_at: savedAt }));
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(source);
  assert.equal(deliveryCheck.status, "READY_FOR_STRUCTURAL_HANDOFF");
  assert.equal(deliveryCheck.quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.formal_quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.literary_quality_status, "NOT_ASSESSED");
  assert.equal(deliveryCheck.check_type, "STRUCTURE_ONLY");
  assert.equal(deliveryCheck.missing_chapters.length, 0);
  assert.equal(deliveryCheck.chapters.length, 12);
});

test("download bytes form a valid UTF-8 Store ZIP with matching CRCs, directory and contents", () => {
  const { files } = delivery.buildOfflineBookDelivery(backupFixture());
  const bytes = delivery.createOfflineBookDeliveryZip(files);
  assert.ok(ArrayBuffer.isView(bytes), "ZIP output must be byte-like for Blob download");
  const entries = readZip(bytes);
  assert.deepEqual(entries.map((entry) => entry.name), expectedNames);
  for (const entry of entries) {
    const source = files.find((file) => file.name === entry.name);
    assert.ok(source, `${entry.name} must map to a promised delivery file`);
    assert.deepEqual(entry.data, Buffer.from(source.content, "utf8"), `${entry.name} must round-trip as UTF-8 bytes`);
  }
});

test("an empty twelve-chapter template remains incomplete with a zero saved character count", () => {
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(backupFixture(false));
  assert.equal(deliveryCheck.status, "INCOMPLETE");
  assert.equal(deliveryCheck.saved_character_count, 0);
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.ok(deliveryCheck.chapters.every((chapter) => chapter.has_body === false && chapter.saved_character_count === 0));
  assert.deepEqual(plain(deliveryCheck.missing_chapters), Array.from({ length: 12 }, (_, index) => index + 1));
  assert.equal(deliveryCheck.formal_quality_approval, "NOT_GRANTED");
});

test("delivery filenames keep a safe basename and a fallback for entirely Unicode or punctuation titles", () => {
  for (const [title, expected] of [
    ["Synthetic book 12", "Synthetic-book-12-local-saved-manuscript-package.zip"],
    ["../Synthetic:潮🌊/Book*?", "Synthetic-Book-local-saved-manuscript-package.zip"],
    ["合成书名🌊", "local-book-local-saved-manuscript-package.zip"],
    ["..\\/:*?\"<>|\n", "local-book-local-saved-manuscript-package.zip"],
    ["", "local-book-local-saved-manuscript-package.zip"],
  ]) {
    assert.equal(delivery.offlineBookDeliveryFilename(title), expected);
  }
});
