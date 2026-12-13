const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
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
    crypto: require("node:crypto").webcrypto,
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

const receiptProvenance = {
  source_archive_sha256: "a".repeat(64),
  candidate_archive_sha256: "b".repeat(64),
  companion_freshness_status: "NOT_REASSESSED",
  candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
};

test("candidate provenance receipt binds the saved content snapshot and contains only hash/status fields", async () => {
  const source = backupFixture();
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance);
  assert.deepEqual(Object.keys(receipt).sort(), [
    "candidate_archive_sha256", "candidate_status", "companion_freshness_status", "current_book_sha256",
    "literary_quality_status", "quality_approval", "schema_version", "source_archive_sha256",
  ]);
  assert.equal(receipt.schema_version, "offline-candidate-provenance-receipt.v1");
  assert.match(receipt.current_book_sha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt.current_book_sha256, sha256(Buffer.from(JSON.stringify({
    schema_version: source.schema_version,
    title: source.title,
    chapters: source.chapters,
  }), "utf8")), "receipt fingerprint must bind the canonical saved snapshot independently of the parser");
  assert.equal(receipt.literary_quality_status, "NOT_ASSESSED");
  assert.equal(receipt.quality_approval, "NOT_GRANTED");
  assert.deepEqual(plain(await delivery.parseOfflineCandidateProvenanceReceipt(JSON.stringify(receipt), source)), receiptProvenance);
  assert.doesNotMatch(JSON.stringify(receipt), /合成潮汐|A🌊|body|title|author_note|exported_at|saved_at/);
});

test("candidate receipt accepts a fresh export timestamp but rejects saved title, chapter or timestamp changes", async () => {
  const source = backupFixture();
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance);
  const laterExport = { ...source, exported_at: "2026-12-13T15:00:00.000Z" };
  const freshReceipt = await delivery.createOfflineCandidateProvenanceReceipt(laterExport, receiptProvenance);
  assert.equal(freshReceipt.current_book_sha256, receipt.current_book_sha256, "export time is not saved book identity");
  assert.deepEqual(plain(await delivery.parseOfflineCandidateProvenanceReceipt(JSON.stringify(receipt), laterExport)), receiptProvenance);
  for (const mutate of [
    (value) => { value.title = "different saved title"; },
    (value) => { value.chapters[0].title = "different saved chapter title"; },
    (value) => { value.chapters[0].body += "saved change"; },
    (value) => { value.chapters[0].saved_at = "2026-12-13T15:00:00.000Z"; },
  ]) {
    const changed = plain(source);
    mutate(changed);
    await assert.rejects(delivery.parseOfflineCandidateProvenanceReceipt(JSON.stringify(receipt), changed));
  }
});

test("candidate receipt rejects unknown fields, malformed hashes and approval/status tampering with safe errors", async () => {
  const source = backupFixture();
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance);
  const sentinel = "SYNTHETIC_RECEIPT_PRIVATE_CONTENT";
  for (const invalid of [
    { ...receipt, schema_version: "unknown" },
    { ...receipt, extra: sentinel },
    { ...receipt, current_book_sha256: receipt.current_book_sha256.toUpperCase() },
    { ...receipt, source_archive_sha256: "not-a-hash" },
    { ...receipt, candidate_archive_sha256: null },
    { ...receipt, companion_freshness_status: "REASSESSED" },
    { ...receipt, candidate_status: "APPROVED" },
    { ...receipt, literary_quality_status: "APPROVED" },
    { ...receipt, quality_approval: "GRANTED" },
  ]) {
    await assert.rejects(delivery.parseOfflineCandidateProvenanceReceipt(JSON.stringify(invalid), source), (error) => {
      assert.doesNotMatch(error.message, new RegExp(sentinel));
      assert.doesNotMatch(error.message, /合成潮汐|A🌊|not-a-hash|unknown/);
      return true;
    });
  }
  for (const raw of ["", "{", "null", "[]", JSON.stringify(receipt) + " ".repeat(16 * 1024)]) {
    await assert.rejects(delivery.parseOfflineCandidateProvenanceReceipt(raw, source));
  }
});

test("candidate receipt creation refuses invalid book and provenance rather than manufacturing a source chain", async () => {
  const source = backupFixture();
  await assert.rejects(delivery.createOfflineCandidateProvenanceReceipt(source, null));
  await assert.rejects(delivery.createOfflineCandidateProvenanceReceipt(source, { ...receiptProvenance, candidate_status: "APPROVED" }));
  await assert.rejects(delivery.createOfflineCandidateProvenanceReceipt({ ...source, chapters: source.chapters.slice(1) }, receiptProvenance));
});

test("candidate receipt accepts the 16 KiB boundary and rejects duplicate JSON keys and byte overflow", async () => {
  const source = backupFixture();
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance);
  const json = JSON.stringify(receipt);
  assert.equal(delivery.offlineCandidateProvenanceReceiptMaxBytes, 16 * 1024);
  const atLimit = json + " ".repeat(16 * 1024 - Buffer.byteLength(json));
  assert.equal(Buffer.byteLength(atLimit), 16 * 1024);
  assert.deepEqual(plain(await delivery.parseOfflineCandidateProvenanceReceipt(atLimit, source)), receiptProvenance);
  const errors = [];
  for (const invalid of [
    atLimit + " ",
    json + "\u3000".repeat(Math.floor((16 * 1024 - Buffer.byteLength(json)) / 3) + 1),
    json.replace("{", '{"source_archive_sha256":"' + "c".repeat(64) + '",'),
    json.replace("{", '{"source_archive_sha256":"' + "a".repeat(64) + '",'),
    json.replace("{", '{"source_archive_\\u0073ha256":"' + "a".repeat(64) + '",'),
  ]) {
    await assert.rejects(delivery.parseOfflineCandidateProvenanceReceipt(invalid, source), (error) => {
      errors.push(error.message);
      return true;
    });
  }
  assert.equal(new Set(errors).size, 1, "every invalid receipt must use the same safe error");
});

test("candidate receipt canonicalization accepts reordered chapter input and a source without companion files", async () => {
  const source = backupFixture();
  const provenance = { ...receiptProvenance, companion_freshness_status: "NOT_INCLUDED" };
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(source, provenance);
  const reordered = { ...source, chapters: [...source.chapters].reverse() };
  assert.deepEqual(plain(await delivery.parseOfflineCandidateProvenanceReceipt(JSON.stringify(receipt, null, 2), reordered)), provenance);
  const reorderedReceipt = await delivery.createOfflineCandidateProvenanceReceipt(reordered, provenance);
  assert.equal(reorderedReceipt.current_book_sha256, receipt.current_book_sha256);
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createRawStoreZip(entries) {
  const localEntries = [];
  const centralEntries = [];
  let localOffset = 0;
  for (const { name: entryName, content: entryContent } of entries) {
    const name = Buffer.from(entryName, "utf8");
    const content = Buffer.from(entryContent);
    const checksum = crc32(content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(content.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localEntries.push(Buffer.concat([localHeader, name, content]));

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(content.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralEntries.push(Buffer.concat([centralHeader, name]));
    localOffset += localHeader.length + name.length + content.length;
  }

  const centralDirectory = Buffer.concat(centralEntries);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  endRecord.writeUInt16LE(0, 20);
  return Buffer.concat([...localEntries, centralDirectory, endRecord]);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function handoffArchive(candidateBook, {
  invalidQualityStatus = false,
  corruptCandidate = false,
  invalidChangedChapterHash = false,
  sourceArchiveType = "ELEVEN_FILE_FULL_BUNDLE",
  transformCandidateFiles = (files) => files,
} = {}) {
  const { files } = delivery.buildOfflineBookDelivery(candidateBook);
  const candidateZip = Buffer.from(delivery.createOfflineBookDeliveryZip(transformCandidateFiles(files)));
  const candidateHash = sha256(candidateZip);
  if (corruptCandidate) candidateZip[40] ^= 1;
  const sourceHash = "a".repeat(64);
  const companions = sourceArchiveType === "FOUR_FILE_WORKBENCH" ? [] : [
    "manuscript.epub",
    "人物设定集.md",
    "全书连续性审读清单.md",
    "潮汐回声_十二章离线交付与连续性清单.md",
    "版本记录.md",
    "章节摘要.md",
    "设定·时间线·伏笔索引.md",
  ];
  const status = {
    schema_version: "offline-candidate-handoff.v1",
    status: "CANDIDATE_FOR_AUTHOR_REVIEW",
    source_archive_type: sourceArchiveType,
    source_archive_sha256: sourceHash,
    candidate_archive_sha256: candidateHash,
    candidate_file_names: ["book.json", "delivery-check.json", "manuscript.md", "manuscript.txt"],
    source_companion_files_not_in_candidate: companions,
    companion_freshness_status: companions.length ? "NOT_REASSESSED" : "NOT_INCLUDED",
    check_type: "STRUCTURE_ONLY",
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: invalidQualityStatus ? "GRANTED" : "NOT_GRANTED",
    formal_quality_approval: "NOT_GRANTED",
    next_action: "合成测试待审查说明。",
  };
  const decisionResult = {
    schema_version: "author-decision-result.v1",
    status: "CANDIDATE_CREATED",
    check_type: "STRUCTURE_ONLY",
    source_archive_sha256: sourceHash,
    candidate_archive_sha256: candidateHash,
    decisions: Array.from({ length: 5 }, (_, index) => ({
      issue_id: `C-0${index + 1}`,
      resolution: index === 0 ? "REPLACE_CHAPTER" : "UNDECIDED",
      chapter_number: index === 0 ? 2 : null,
    })),
    changed_chapters: [{
      chapter_number: 2,
      before_body_sha256: "b".repeat(64),
      after_body_sha256: invalidChangedChapterHash
        ? "d".repeat(64)
        : sha256(Buffer.from(candidateBook.chapters[1].body, "utf8")),
    }],
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  };
  return createRawStoreZip([
    { name: "candidate.zip", content: candidateZip },
    { name: "decision-result.json", content: Buffer.from(JSON.stringify(decisionResult), "utf8") },
    { name: "candidate-status.json", content: Buffer.from(JSON.stringify(status), "utf8") },
    { name: "README.txt", content: Buffer.from("合成交接说明。", "utf8") },
  ]);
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
  assert.equal(deliveryCheck.total_han_character_count, 1);
  assert.equal(deliveryCheck.han_count_method, "Unicode Unified_Ideograph + CJK compatibility ranges U+F900–U+FAFF, U+2F800–U+2FA1F");
  assert.deepEqual(plain(deliveryCheck.chapter_length_reference), {
    min_han_characters: 2500,
    max_han_characters: 3500,
    advisory_only: true,
  });
  assert.equal(deliveryCheck.planned_chapter_count, 12);
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.deepEqual(plain(deliveryCheck.chapters), source.chapters.map((chapter) => ({
    number: chapter.number,
    title: chapter.title,
    has_body: chapter.body.trim().length > 0,
    saved_character_count: notes.offlineNoteCharacterCount(chapter.body),
    han_character_count: chapter.number === 1 ? 1 : 0,
    length_reference_status: "BELOW_REFERENCE",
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
  assert.equal(deliveryCheck.chapters[0].han_character_count, 0);
  assert.equal(deliveryCheck.chapters[0].length_reference_status, "BELOW_REFERENCE");
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.equal(deliveryCheck.missing_chapter_count, 12);
  assert.deepEqual(
    plain(deliveryCheck.missing_chapters),
    Array.from({ length: 12 }, (_, index) => index + 1),
    "empty and whitespace-only chapters must remain visible in the missing-chapter list",
  );
});

test("Han counts include unified and compatibility ideographs but exclude other saved code points", () => {
  const source = backupFixture(false);
  source.chapters[0].body = "字\u3400\u{20000}\uF900\u{2F800}🌊e\u0301\n \u3000，。あカ123\uFE0F\u{E0100}";
  source.chapters[0].saved_at = savedAt;
  source.chapters[1].body = "🌊e\u0301\n \u3000，。あカ123\uFE0F\u{E0100}";
  source.chapters[1].saved_at = savedAt;
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(source);
  assert.equal(deliveryCheck.chapters[0].han_character_count, 5);
  assert.equal(deliveryCheck.chapters[1].han_character_count, 0);
  assert.equal(deliveryCheck.chapters[1].has_body, true, "non-Han prose must not become a missing chapter");
  assert.equal(deliveryCheck.total_han_character_count, 5);
  assert.equal(deliveryCheck.saved_character_count, Array.from(source.chapters[0].body + source.chapters[1].body).length);
  assert.deepEqual(plain(deliveryCheck.missing_chapters), Array.from({ length: 10 }, (_, index) => index + 3));
});

test("Unicode 17 Han counting covers extensions H, I, J and their exact boundaries", () => {
  const source = backupFixture(false);
  const samples = [
    ["\u{31350}", 1], ["\u{323AF}", 1], ["\u{323B0}", 1], ["\u{33479}", 1],
    ["\u{2EBF0}", 1], ["\u{2EE5D}", 1], ["\u{2EBEF}", 0], ["\u{2EE5E}", 0],
    ["\u{3134F}", 0], ["\u{3347A}", 0], ["\uFAFF\u{2FA1F}", 2], ["🌊，。\u{E0100}", 0],
  ];
  samples.forEach(([body], index) => {
    source.chapters[index].body = body;
    source.chapters[index].saved_at = savedAt;
  });
  const { files } = delivery.buildOfflineBookDelivery(source);
  const check = JSON.parse(files.find((file) => file.name === "delivery-check.json").content);
  assert.deepEqual(check.chapters.map((chapter) => chapter.han_character_count), samples.map(([, count]) => count));
  assert.equal(check.total_han_character_count, 8);
  assert.equal(check.count_method, "Unicode code points (offlineNoteCharacterCount)");
  assert.equal(check.han_count_method, "Unicode Unified_Ideograph + CJK compatibility ranges U+F900–U+FAFF, U+2F800–U+2FA1F");
});

test("chapter length reference includes 2500 and 3500 Han characters without changing structural or quality status", () => {
  const source = backupFixture(false);
  const lengths = [2499, 2500, 3500, 3501];
  source.chapters = source.chapters.map((chapter, index) => ({
    ...chapter,
    body: index < lengths.length ? "字".repeat(lengths[index]) + "🌊 Latin 123。" : "🙂",
    saved_at: savedAt,
  }));
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(source);
  assert.deepEqual(plain(deliveryCheck.chapters.slice(0, 4).map((chapter) => ({
    count: chapter.han_character_count,
    status: chapter.length_reference_status,
  }))), [
    { count: 2499, status: "BELOW_REFERENCE" },
    { count: 2500, status: "WITHIN_REFERENCE" },
    { count: 3500, status: "WITHIN_REFERENCE" },
    { count: 3501, status: "ABOVE_REFERENCE" },
  ]);
  assert.equal(deliveryCheck.total_han_character_count, 12000);
  assert.equal(deliveryCheck.status, "READY_FOR_STRUCTURAL_HANDOFF");
  assert.equal(deliveryCheck.check_type, "STRUCTURE_ONLY");
  assert.equal(deliveryCheck.literary_quality_status, "NOT_ASSESSED");
  assert.equal(deliveryCheck.quality_approval, "NOT_GRANTED");
  assert.equal(deliveryCheck.formal_quality_approval, "NOT_GRANTED");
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

test("workbench ZIP export passes the CLI and the CLI rejects edited manuscript files", () => {
  const repositoryRoot = path.resolve(__dirname, "../../..");
  const validatorPath = path.join(repositoryRoot, "scripts", "validate_offline_delivery.py");
  const venvPython = path.join(repositoryRoot, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const python = fs.existsSync(venvPython) ? venvPython : (process.env.PYTHON || "python");
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "offline-delivery-cli-"));
  const source = backupFixture(false);
  source.chapters = source.chapters.map((chapter) => ({
    ...chapter,
    body: `合成正文 ${chapter.number} 🌊`,
    saved_at: savedAt,
  }));
  const exportFiles = delivery.buildOfflineBookDelivery(source).files;
  const archivePath = path.join(temporaryDirectory, "workbench-export.zip");
  const expectedFields = [
    "status",
    "check_type",
    "planned_chapter_count",
    "saved_chapter_count",
    "missing_chapter_count",
    "saved_character_count",
    "literary_quality_status",
    "quality_approval",
  ].sort();
  const invalidResult = {
    status: "INVALID_ARCHIVE",
    check_type: "STRUCTURE_ONLY",
    planned_chapter_count: 12,
    saved_chapter_count: 0,
    missing_chapter_count: 0,
    saved_character_count: 0,
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  };

  try {
    fs.writeFileSync(archivePath, Buffer.from(delivery.createOfflineBookDeliveryZip(exportFiles)));
    const validRun = childProcess.spawnSync(python, [validatorPath, archivePath], { encoding: "utf8" });
    assert.equal(validRun.status, 0, validRun.stderr);
    assert.equal(validRun.stderr, "");
    const summary = JSON.parse(validRun.stdout);
    assert.deepEqual(Object.keys(summary).sort(), expectedFields);
    assert.equal(summary.status, "READY_FOR_STRUCTURAL_HANDOFF");
    assert.equal(summary.check_type, "STRUCTURE_ONLY");
    assert.equal(summary.planned_chapter_count, 12);
    assert.equal(summary.saved_chapter_count, 12);
    assert.equal(summary.missing_chapter_count, 0);
    assert.equal(summary.saved_character_count, source.chapters.reduce((total, chapter) => total + Array.from(chapter.body).length, 0));
    assert.equal(summary.literary_quality_status, "NOT_ASSESSED");
    assert.equal(summary.quality_approval, "NOT_GRANTED");
    assert.doesNotMatch(validRun.stdout, /PRIVATE|合成正文|workbench-export/);

    for (const editedName of ["manuscript.txt", "manuscript.md"]) {
      const editedFiles = exportFiles.map((file) => file.name === editedName
        ? { ...file, content: `${file.content}\nSYNTHETIC_EDITED_CONTENT_MUST_NOT_LEAK` }
        : file);
      fs.writeFileSync(archivePath, Buffer.from(delivery.createOfflineBookDeliveryZip(editedFiles)));
      const invalidRun = childProcess.spawnSync(python, [validatorPath, archivePath], { encoding: "utf8" });
      assert.equal(invalidRun.status, 1, invalidRun.stderr);
      assert.equal(invalidRun.stderr, "");
      assert.deepEqual(JSON.parse(invalidRun.stdout), invalidResult);
      assert.deepEqual(Object.keys(JSON.parse(invalidRun.stdout)).sort(), expectedFields);
      assert.doesNotMatch(invalidRun.stdout, /SYNTHETIC_EDITED_CONTENT|合成正文|workbench-export|Traceback|ValueError/);
    }
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("Windows PowerShell launcher validates an exported ZIP with the fixed eight-field summary", {
  skip: process.platform !== "win32",
}, () => {
  const repositoryRoot = path.resolve(__dirname, "../../..");
  const launcherPath = path.join(repositoryRoot, "scripts", "validate-offline-delivery.ps1");
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "offline-delivery-powershell-"));
  const archivePath = path.join(temporaryDirectory, "synthetic-delivery.zip");
  const source = backupFixture(false);
  source.chapters = source.chapters.map((chapter) => ({
    ...chapter,
    body: `合成正文 ${chapter.number} 🌊`,
    saved_at: savedAt,
  }));
  const { files } = delivery.buildOfflineBookDelivery(source);
  const expectedFields = [
    "status",
    "check_type",
    "planned_chapter_count",
    "saved_chapter_count",
    "missing_chapter_count",
    "saved_character_count",
    "literary_quality_status",
    "quality_approval",
  ].sort();

  try {
    fs.writeFileSync(archivePath, Buffer.from(delivery.createOfflineBookDeliveryZip(files)));
    const run = childProcess.spawnSync("powershell.exe", [
      "-NoProfile",
      "-File",
      launcherPath,
      "-ArchivePath",
      archivePath,
    ], { encoding: "utf8" });

    assert.ifError(run.error);
    assert.equal(run.signal, null);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    const summary = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(summary).sort(), expectedFields);
    assert.equal(summary.status, "READY_FOR_STRUCTURAL_HANDOFF");
    assert.equal(summary.check_type, "STRUCTURE_ONLY");
    assert.equal(summary.planned_chapter_count, 12);
    assert.equal(summary.saved_chapter_count, 12);
    assert.equal(summary.missing_chapter_count, 0);
    assert.equal(summary.saved_character_count, source.chapters.reduce(
      (total, chapter) => total + Array.from(chapter.body).length,
      0,
    ));
    assert.equal(summary.literary_quality_status, "NOT_ASSESSED");
    assert.equal(summary.quality_approval, "NOT_GRANTED");
    for (const hiddenValue of [archivePath, source.title, ...source.chapters.map((chapter) => chapter.body)]) {
      assert.equal(run.stdout.includes(hiddenValue), false, "the launcher output must not expose paths or manuscript content");
    }
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("Windows PowerShell launcher rejects edited TXT and Markdown with fixed sanitized output", {
  skip: process.platform !== "win32",
}, () => {
  const repositoryRoot = path.resolve(__dirname, "../../..");
  const launcherPath = path.join(repositoryRoot, "scripts", "validate-offline-delivery.ps1");
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "offline-delivery-powershell-invalid-"));
  const archivePath = path.join(temporaryDirectory, "synthetic-delivery.zip");
  const source = backupFixture(false);
  source.chapters = source.chapters.map((chapter) => ({
    ...chapter,
    body: `合成正文 ${chapter.number} 🌊`,
    saved_at: savedAt,
  }));
  const files = delivery.buildOfflineBookDelivery(source).files;
  const expectedFields = [
    "status",
    "check_type",
    "planned_chapter_count",
    "saved_chapter_count",
    "missing_chapter_count",
    "saved_character_count",
    "literary_quality_status",
    "quality_approval",
  ].sort();
  const expectedInvalidSummary = {
    status: "INVALID_ARCHIVE",
    check_type: "STRUCTURE_ONLY",
    planned_chapter_count: 12,
    saved_chapter_count: 0,
    missing_chapter_count: 0,
    saved_character_count: 0,
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  };

  try {
    for (const editedName of ["manuscript.txt", "manuscript.md"]) {
      const sentinel = `DO_NOT_LEAK_${editedName.toUpperCase()}`;
      const editedFiles = files.map((file) => file.name === editedName
        ? { ...file, content: `${file.content}\n${sentinel}` }
        : file);
      fs.writeFileSync(archivePath, Buffer.from(delivery.createOfflineBookDeliveryZip(editedFiles)));
      const run = childProcess.spawnSync("powershell.exe", [
        "-NoProfile",
        "-File",
        launcherPath,
        "-ArchivePath",
        archivePath,
      ], { encoding: "utf8" });

      assert.ifError(run.error);
      assert.equal(run.signal, null);
      assert.ok(Number.isInteger(run.status), run.stderr);
      assert.notEqual(run.status, 0, `${editedName} changes must fail validation`);
      assert.equal(run.stderr, "");
      const summary = JSON.parse(run.stdout);
      assert.deepEqual(Object.keys(summary).sort(), expectedFields);
      assert.deepEqual(summary, expectedInvalidSummary);
      for (const hiddenValue of [sentinel, archivePath, source.title, ...source.chapters.map((chapter) => chapter.body)]) {
        assert.equal(run.stdout.includes(hiddenValue), false, "the rejection output must not expose paths or manuscript content");
      }
      assert.doesNotMatch(run.stdout, /Traceback|ValueError|Exception/);
    }
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("an empty twelve-chapter template remains incomplete with a zero saved character count", () => {
  const { deliveryCheck } = delivery.buildOfflineBookDelivery(backupFixture(false));
  assert.equal(deliveryCheck.status, "INCOMPLETE");
  assert.equal(deliveryCheck.saved_character_count, 0);
  assert.equal(deliveryCheck.total_han_character_count, 0);
  assert.equal(deliveryCheck.chapters.length, 12);
  assert.ok(deliveryCheck.chapters.every((chapter) => chapter.has_body === false
    && chapter.saved_character_count === 0
    && chapter.han_character_count === 0
    && chapter.length_reference_status === "BELOW_REFERENCE"));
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

test("the delivered ZIP restores the same twelve saved chapters, Unicode and timestamps", () => {
  const source = backupFixture();
  source.chapters.reverse();
  source.chapters[11].body = "合成🌊\ne\u0301\u{20000}";
  const { files } = delivery.buildOfflineBookDelivery(source);
  const bytes = delivery.createOfflineBookDeliveryZip(files);
  assert.deepEqual(plain(delivery.parseOfflineBookDeliveryZip(bytes)), plain(book.parseOfflineBook(JSON.stringify(source))));
  assert.equal(delivery.offlineBookDeliveryMaxBytes, 49 * 1024 * 1024);
});

test("ZIP restore accepts candidate check prose from the Python author-decision exporter", () => {
  const source = backupFixture();
  const { files } = delivery.buildOfflineBookDelivery(source);
  const candidateFiles = files.map((file) => {
    if (file.name !== "delivery-check.json") return file;
    const check = JSON.parse(file.content);
    check.han_count_method = "Unicode CJK unified and compatibility ideograph names";
    check.notice = "仅结构检查；作者决定应用不代表文学审校或质量批准。";
    return { ...file, content: JSON.stringify(check) };
  });

  assert.deepEqual(
    plain(delivery.parseOfflineBookDeliveryZip(delivery.createOfflineBookDeliveryZip(candidateFiles))),
    plain(book.parseOfflineBook(JSON.stringify(source))),
    "equivalent structural facts must not depend on exporter-specific explanatory prose",
  );
});

for (const filename of ["manuscript.txt", "manuscript.md"]) {
  test(`ZIP restore rejects a CRC-valid ${filename} that disagrees with book.json`, () => {
    const { files } = delivery.buildOfflineBookDelivery(backupFixture());
    const sentinel = "SYNTHETIC_DERIVED_CONTENT_MUST_NOT_LEAK";
    const mismatchedFiles = files.map((file) => file.name === filename
      ? { ...file, content: `${file.content}\n${sentinel}` }
      : file);

    assert.throws(
      () => delivery.parseOfflineBookDeliveryZip(delivery.createOfflineBookDeliveryZip(mismatchedFiles)),
      (error) => typeof error?.message === "string" && !error.message.includes(sentinel),
      "recomputed CRCs must not make mismatched derived manuscript content acceptable",
    );
  });
}

const inconsistentDeliveryChecks = [
  ["schema", (check) => { check.schema_version = "unknown-check.v1"; }],
  ["check type", (check) => { check.check_type = "LITERARY_APPROVAL"; }],
  ["book title", (check) => { check.title = "SYNTHETIC_OTHER_BOOK"; }],
  ["planned chapter count", (check) => { check.planned_chapter_count = 11; }],
  ["structural status", (check) => { check.status = "READY_FOR_STRUCTURAL_HANDOFF"; }],
  ["literary quality", (check) => { check.literary_quality_status = "ASSESSED"; }],
  ["quality approval", (check) => { check.quality_approval = "GRANTED"; }],
  ["formal approval", (check) => { check.formal_quality_approval = "GRANTED"; }],
  ["chapter count", (check) => { check.chapters.pop(); }],
  ["duplicate chapter number", (check) => { check.chapters[1].number = 1; }],
  ["chapter title", (check) => { check.chapters[0].title = "SYNTHETIC_OTHER_CHAPTER"; }],
  ["has-body flag", (check) => { check.chapters[0].has_body = false; }],
  ["chapter code-point count", (check) => { check.chapters[0].saved_character_count += 1; }],
  ["chapter Han count", (check) => { check.chapters[0].han_character_count += 1; }],
  ["chapter length reference", (check) => { check.chapters[0].length_reference_status = "WITHIN_REFERENCE"; }],
  ["chapter saved time", (check) => { check.chapters[0].saved_at = "2026-12-10T12:00:00.000Z"; }],
  ["saved code-point count", (check) => { check.saved_character_count += 1; }],
  ["total code-point count", (check) => { check.total_saved_character_count += 1; }],
  ["total Han count", (check) => { check.total_han_character_count += 1; }],
  ["missing chapter count", (check) => { check.missing_chapter_count -= 1; }],
  ["missing chapter numbers", (check) => { check.missing_chapters = check.missing_chapters.slice(1); }],
  ["count method", (check) => { check.count_method = "UTF-16 code units"; }],
  ["length reference minimum", (check) => { check.chapter_length_reference.min_han_characters = 2000; }],
  ["length reference maximum", (check) => { check.chapter_length_reference.max_han_characters = 4000; }],
  ["advisory-only flag", (check) => { check.chapter_length_reference.advisory_only = false; }],
];

for (const [label, changeCheck] of inconsistentDeliveryChecks) {
  test(`ZIP restore rejects CRC-valid delivery-check ${label} mismatch`, () => {
    const { files } = delivery.buildOfflineBookDelivery(backupFixture());
    const mismatchedFiles = files.map((file) => {
      if (file.name !== "delivery-check.json") return file;
      const check = JSON.parse(file.content);
      changeCheck(check);
      return { ...file, content: JSON.stringify(check) };
    });

    assert.throws(() => delivery.parseOfflineBookDeliveryZip(delivery.createOfflineBookDeliveryZip(mismatchedFiles)));
  });
}

test("candidate handoff rejects derived manuscript mismatches even with refreshed candidate hashes", async () => {
  const source = backupFixture();
  const handoff = handoffArchive(source, {
    transformCandidateFiles: (files) => files.map((file) => file.name === "manuscript.md"
      ? { ...file, content: `${file.content}\nSYNTHETIC_MISMATCHED_CANDIDATE_MARKDOWN` }
      : file),
  });

  await assert.rejects(delivery.parseOfflineCandidateHandoffZip(handoff));
});

test("candidate handoff ZIP validates candidate hash and reports unrefreshed source companions", async () => {
  const source = backupFixture();
  source.chapters[1].body = "经作者明确替换的合成章节。";
  const handoff = handoffArchive(source);

  const parsed = await delivery.parseOfflineCandidateHandoffZip(handoff);
  const receiptBytes = readZip(handoff).find((entry) => entry.name === "decision-result.json").data;
  const decisionResult = JSON.parse(receiptBytes.toString("utf8"));

  assert.deepEqual(plain(parsed.book), plain(book.parseOfflineBook(JSON.stringify(source))));
  assert.equal(
    decisionResult.changed_chapters[0].after_body_sha256,
    sha256(Buffer.from(parsed.book.chapters[1].body, "utf8")),
    "a successful handoff receipt must hash the exact candidate chapter body bytes",
  );
  assert.equal(parsed.sourceArchiveType, "ELEVEN_FILE_FULL_BUNDLE");
  assert.equal(parsed.sourceArchiveSha256, "a".repeat(64));
  assert.equal(parsed.candidateStatus, "CANDIDATE_FOR_AUTHOR_REVIEW");
  assert.equal(parsed.companionFreshnessStatus, "NOT_REASSESSED");
  assert.equal(
    parsed.candidateArchiveSha256,
    sha256(readZip(handoff).find((entry) => entry.name === "candidate.zip").data),
    "the parsed provenance must bind to the exact nested candidate ZIP",
  );
  assert.deepEqual(plain(parsed.sourceCompanionFilesNotInCandidate), [
    "manuscript.epub",
    "人物设定集.md",
    "全书连续性审读清单.md",
    "潮汐回声_十二章离线交付与连续性清单.md",
    "版本记录.md",
    "章节摘要.md",
    "设定·时间线·伏笔索引.md",
  ]);
});

test("four-file candidate handoff ZIP reports that no companion materials were included", async () => {
  const parsed = await delivery.parseOfflineCandidateHandoffZip(handoffArchive(backupFixture(), {
    sourceArchiveType: "FOUR_FILE_WORKBENCH",
  }));

  assert.equal(parsed.sourceArchiveType, "FOUR_FILE_WORKBENCH");
  assert.equal(parsed.sourceArchiveSha256, "a".repeat(64));
  assert.equal(parsed.candidateStatus, "CANDIDATE_FOR_AUTHOR_REVIEW");
  assert.equal(parsed.companionFreshnessStatus, "NOT_INCLUDED");
  assert.match(parsed.candidateArchiveSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(plain(parsed.sourceCompanionFilesNotInCandidate), []);
});

test("candidate handoff ZIP rejects mismatched nested candidate hash and unapproved state tampering", async () => {
  const source = backupFixture();
  const mismatchedHash = handoffArchive(source, { corruptCandidate: true });
  const approvedStatus = handoffArchive(source, { invalidQualityStatus: true });

  await assert.rejects(delivery.parseOfflineCandidateHandoffZip(mismatchedHash), /哈希不匹配/);
  await assert.rejects(delivery.parseOfflineCandidateHandoffZip(approvedStatus), /状态与质量标记无效/);
});

test("candidate handoff ZIP rejects a chapter receipt hash that disagrees with valid candidate content", async () => {
  const source = backupFixture();
  source.chapters[1].body = "作者替换后的第二章合成正文。";
  const handoffWithWrongReceipt = handoffArchive(source, { invalidChangedChapterHash: true });

  await assert.rejects(delivery.parseOfflineCandidateHandoffZip(handoffWithWrongReceipt));
});

test("ZIP restore rejects CRC damage in every promised file and truncated archives", () => {
  const { files } = delivery.buildOfflineBookDelivery(backupFixture());
  const bytes = delivery.createOfflineBookDeliveryZip(files);
  for (const entry of readZip(bytes)) {
    const damaged = Buffer.from(bytes);
    const dataStart = entry.offset + 30 + damaged.readUInt16LE(entry.offset + 26) + damaged.readUInt16LE(entry.offset + 28);
    damaged[dataStart] ^= 1;
    assert.throws(() => delivery.parseOfflineBookDeliveryZip(damaged), `${entry.name} checksum damage must reject the entire backup`);
  }
  for (const length of [0, 1, 21, bytes.length - 1, bytes.length - 22]) {
    assert.throws(() => delivery.parseOfflineBookDeliveryZip(bytes.slice(0, length)), `truncation to ${length} bytes must not restore a partial book`);
  }
});

test("ZIP restore requires a unique root book.json and exactly the delivery file manifest", () => {
  const { files } = delivery.buildOfflineBookDelivery(backupFixture());
  for (const invalidFiles of [
    files.filter((file) => file.name !== "book.json"),
    files.map((file) => file.name === "manuscript.txt" ? { ...file, name: "book.json" } : file),
    files.map((file) => file.name === "book.json" ? { ...file, name: "nested/book.json" } : file),
    [...files, { name: "extra.json", content: "{}" }],
  ]) {
    assert.throws(() => delivery.parseOfflineBookDeliveryZip(delivery.createStoredZip(invalidFiles)));
  }
});

test("ZIP restore rejects unsupported encodings and inconsistent central or local metadata", () => {
  const { files } = delivery.buildOfflineBookDelivery(backupFixture());
  const bytes = delivery.createOfflineBookDeliveryZip(files);
  const eocd = bytes.length - 22;
  const central = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(eocd + 16, true);
  const variants = [
    ["compressed entries", (copy) => { copy.writeUInt16LE(8, 8); copy.writeUInt16LE(8, central + 10); }],
    ["encrypted entries", (copy) => { copy.writeUInt16LE(0x0801, 6); copy.writeUInt16LE(0x0801, central + 8); }],
    ["data descriptors", (copy) => { copy.writeUInt16LE(0x0808, 6); copy.writeUInt16LE(0x0808, central + 8); }],
    ["missing UTF-8 declaration", (copy) => { copy.writeUInt16LE(0, 6); copy.writeUInt16LE(0, central + 8); }],
    ["local size mismatch", (copy) => { copy.writeUInt32LE(copy.readUInt32LE(18) + 1, 18); }],
    ["central checksum mismatch", (copy) => { copy.writeUInt32LE((copy.readUInt32LE(central + 16) ^ 1) >>> 0, central + 16); }],
    ["wrong local offset", (copy) => { copy.writeUInt32LE(1, central + 42); }],
    ["out-of-bounds central directory", (copy) => { copy.writeUInt32LE(0xffffffff, eocd + 16); }],
    ["different directory count", (copy) => { copy.writeUInt16LE(5, eocd + 10); }],
    ["multiple disks", (copy) => { copy.writeUInt16LE(1, eocd + 4); }],
  ];
  for (const [label, mutate] of variants) {
    const copy = Buffer.from(bytes);
    mutate(copy);
    assert.throws(() => delivery.parseOfflineBookDeliveryZip(copy), label);
  }
});

test("ZIP restore validates the extracted JSON schema and its independent size limit", () => {
  const { files } = delivery.buildOfflineBookDelivery(backupFixture());
  const invalidBook = backupFixture();
  invalidBook.chapters[1].number = invalidBook.chapters[0].number;
  for (const content of ["", "{", "{}", JSON.stringify(invalidBook), " ".repeat(book.offlineBookMaxBytes + 1)]) {
    const invalidFiles = expectedNames.map((name) => ({ name, content: name === "book.json" ? content : "" }));
    assert.throws(() => delivery.parseOfflineBookDeliveryZip(delivery.createStoredZip(invalidFiles)));
  }
  assert.throws(() => delivery.parseOfflineBookDeliveryZip(new Uint8Array(delivery.offlineBookDeliveryMaxBytes + 1)), "archive total size is bounded separately from JSON size");
});
