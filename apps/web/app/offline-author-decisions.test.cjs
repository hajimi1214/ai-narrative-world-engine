const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const { createHash, webcrypto } = require("node:crypto");
const { deflateRawSync } = require("node:zlib");

const helperPath = path.join(__dirname, "offline-author-decisions.ts");
const deliveryPath = path.join(__dirname, "offline-book-delivery.ts");
const notesPath = path.join(__dirname, "offline-notes.ts");
const bookPath = path.join(__dirname, "offline-book.ts");
const syntheticBodies = Array.from({ length: 12 }, (_, index) => `synthetic-source-chapter-${index + 1}`);
const issueIds = ["C-01", "C-02", "C-03", "C-04", "C-05"];
const reviewIndexSchema = "tidal-echo-c01-c05-chapter-review-index.v1";
const reviewIndexReason = "NO_INDEPENDENT_SOURCE_OR_AUTHOR_DECISION";
const sanitizeErrorSentinel = "SYNTHETIC_PRIVATE_CONTENT_MUST_NOT_APPEAR_IN_ERRORS";

function compileTypeScript(source, filename, imports = {}) {
  const exports = {};
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: filename,
  }).outputText;
  vm.runInNewContext(output, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `unexpected dependency ${name}`);
      return imports[name];
    },
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Blob,
    DecompressionStream,
    Date,
    Error,
    Promise,
  }, { filename });
  return exports;
}

const notes = compileTypeScript(fs.readFileSync(notesPath, "utf8"), notesPath);
const book = compileTypeScript(fs.readFileSync(bookPath, "utf8"), bookPath, { "./offline-notes": notes });
const delivery = compileTypeScript(fs.readFileSync(deliveryPath, "utf8"), deliveryPath, {
  "./offline-book": book,
  "./offline-notes": notes,
});
const helper = compileTypeScript(fs.readFileSync(helperPath, "utf8"), helperPath, {
  "./offline-book-delivery": delivery,
});

function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceIndex() {
  return syntheticBodies.map((body, index) => ({
    chapter_number: index + 1,
    body_sha256: sha(Buffer.from(body, "utf8")),
  }));
}

function decisions(sourceHash) {
  return {
    schema_version: "author-decisions.v1",
    source_archive_sha256: sourceHash,
    decisions: issueIds.map((issue_id) => ({
      issue_id,
      resolution: "UNDECIDED",
      chapter_number: null,
      expected_body_sha256: null,
      replacement_file: null,
      author_note: "",
    })),
  };
}

const sourceEntries = [
  { name: "book.json", content: "synthetic-only" },
  { name: "delivery-check.json", content: "synthetic-only" },
  { name: "manuscript.txt", content: "synthetic-only" },
  { name: "manuscript.md", content: "synthetic-only" },
];
const sourceBytes = delivery.createStoredZip(sourceEntries);
const sourceHash = sha(Buffer.from(sourceBytes));
const decisionJson = JSON.stringify(decisions(sourceHash));
const sourceIndexJson = JSON.stringify(sourceIndex());
const validDraft = () => helper.createOfflineAuthorDecisionDraft(sourceHash, decisionJson, sourceIndexJson);
const clone = (value) => JSON.parse(JSON.stringify(value));

function syntheticReviewSourceFixture() {
  const savedAt = "2026-12-13T00:00:00.000Z";
  const chapters = Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    title: `Synthetic chapter ${index + 1}`,
    body: index === 1
      ? "SYNTHETIC_CHAPTER_2_PARAGRAPH_1\n\nSYNTHETIC_CHAPTER_2_PARAGRAPH_2\n\nSYNTHETIC_CHAPTER_2_PARAGRAPH_3"
      : `SYNTHETIC_CHAPTER_${index + 1}_PARAGRAPH_1`,
    saved_at: savedAt,
  }));
  const book = { schema_version: "offline-book.v1", title: "Synthetic review source", exported_at: savedAt, chapters };
  const zip = delivery.createStoredZip(delivery.buildOfflineBookDelivery(book).files);
  const bytes = new Uint8Array(zip);
  const archiveHash = sha(Buffer.from(bytes));
  const sourceRows = chapters.map((chapter) => ({ chapter_number: chapter.number, body_sha256: sha(Buffer.from(chapter.body, "utf8")) }));
  const draft = helper.createOfflineAuthorDecisionDraft(archiveHash, JSON.stringify(decisions(archiveHash)), JSON.stringify(sourceRows));
  const index = reviewIndex({
    source_archive_sha256: archiveHash,
    items: issueIds.map((item_id, index) => ({
      ...reviewIndex().items[index],
      item_id,
      candidate_locator_count: index === 0 ? 1 : 0,
      candidate_paragraphs_by_chapter: index === 0 ? { "2": [2] } : {},
    })),
  });
  return { bytes, archiveHash, draft, index };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createSourceZipWithDeflatedBook(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const raw = Buffer.from(file.content, "utf8");
    const method = file.name === "book.json" ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = crc32(raw);
    const flags = 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.byteLength + name.byteLength + compressed.byteLength;
  }
  const directory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(localOffset, 16);
  end.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...localParts, directory, end]));
}

function syntheticDeflatedReviewSourceFixture() {
  const savedAt = "2026-12-13T00:00:00.000Z";
  const chapters = Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    title: `Synthetic chapter ${index + 1}`,
    body: index === 1 ? "SYNTHETIC_DEFLATE_PARAGRAPH_1\n\nSYNTHETIC_DEFLATE_PARAGRAPH_2" : `SYNTHETIC_DEFLATE_CHAPTER_${index + 1}`,
    saved_at: savedAt,
  }));
  const book = { schema_version: "offline-book.v1", title: "Synthetic deflate source", exported_at: savedAt, chapters };
  const entries = delivery.buildOfflineBookDelivery(book).files;
  const bytes = createSourceZipWithDeflatedBook(entries);
  const archiveHash = sha(Buffer.from(bytes));
  const sourceRows = chapters.map((chapter) => ({ chapter_number: chapter.number, body_sha256: sha(Buffer.from(chapter.body, "utf8")) }));
  const draft = helper.createOfflineAuthorDecisionDraft(archiveHash, JSON.stringify(decisions(archiveHash)), JSON.stringify(sourceRows));
  const index = reviewIndex({
    source_archive_sha256: archiveHash,
    items: issueIds.map((item_id, index) => ({
      ...reviewIndex().items[index],
      item_id,
      candidate_locator_count: index === 0 ? 1 : 0,
      candidate_paragraphs_by_chapter: index === 0 ? { "2": [2] } : {},
    })),
  });
  return { bytes, draft, index };
}

function reviewIndex(overrides = {}) {
  return {
    schema: reviewIndexSchema,
    source_archive_sha256: sourceHash,
    record_source: "synthetic-source-index.json",
    privacy: "POSITIONS_ONLY_NO_EXCERPTS",
    items: issueIds.map((item_id, index) => ({
      item_id,
      assessment: "INSUFFICIENT_EVIDENCE",
      reason_code: reviewIndexReason,
      author_decision_present: false,
      revision_applied_present: false,
      candidate_locator_count: index === 0 ? 2 : 0,
      candidate_paragraphs_by_chapter: index === 0 ? { "2": [2, 4] } : {},
    })),
    interpretation: "Synthetic locator-only metadata.",
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
    ...overrides,
  };
}

function rejectWithoutLeaking(action) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(sanitizeErrorSentinel), false);
    assert.equal(error.message.includes("synthetic-source-chapter"), false);
    assert.equal(error.message.includes("C:\\private"), false);
    return true;
  });
}

async function rejectAsyncWithoutLeaking(action) {
  await assert.rejects(action, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(sanitizeErrorSentinel), false);
    assert.equal(error.message.includes("synthetic-source-chapter"), false);
    assert.equal(error.message.includes("C:\\private"), false);
    return true;
  });
}

test("decision summary is review-only and keeps JSON/ZIP as the import formats", () => {
  const draft = validDraft();
  const summary = helper.serializeOfflineAuthorDecisionSummary(draft);
  assert.match(summary, /C-01/);
  assert.match(summary, /C-05/);
  assert.match(summary, /NOT_ASSESSED/);
  assert.match(summary, /NOT_GRANTED/);
  assert.match(summary, /does not apply decisions/);
});

test("source bytes bind the imported author decisions to their exact archive hash", async () => {
  const loaded = await helper.loadOfflineAuthorDecisionSource(sourceBytes, decisionJson, sourceIndexJson);
  assert.equal(loaded.sourceArchiveSha256, sourceHash);
  assert.equal(loaded.draft.source_archive_sha256, sourceHash);
  assert.deepEqual(Array.from(loaded.draft.decisions, (row) => row.issue_id), issueIds);
  assert.deepEqual(Array.from(loaded.draft.source_index, (row) => row.chapter_number), Array.from({ length: 12 }, (_, index) => index + 1));

  const mismatched = decisions("0".repeat(64));
  await rejectAsyncWithoutLeaking(helper.loadOfflineAuthorDecisionSource(sourceBytes, JSON.stringify(mismatched), sourceIndexJson));
});

test("review index parser normalizes chapter positions and discards source narrative text", () => {
  const result = helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify(reviewIndex()), sourceHash);
  assert.equal(result.source_archive_sha256, sourceHash);
  assert.deepEqual(Array.from(result.items, (item) => item.issue_id), issueIds);
  assert.deepEqual(Array.from(result.items[0].locations, (location) => ({ ...location })), [
    { chapter_number: 2, paragraph_number: 2 },
    { chapter_number: 2, paragraph_number: 4 },
  ]);
  assert.deepEqual(Array.from(result.items.slice(1), (item) => Array.from(item.locations)), [[], [], [], []]);
  assert.deepEqual(Object.keys(result).sort(), ["items", "source_archive_sha256"]);
  assert.doesNotMatch(JSON.stringify(result), /Synthetic locator-only metadata|synthetic-source-index\.json|POSITIONS_ONLY|reason_code|NOT_ASSESSED|NOT_GRANTED/);
});

test("review index parser rejects a source hash that does not exactly match", () => {
  const mismatched = reviewIndex({ source_archive_sha256: "0".repeat(64) });
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify(mismatched), sourceHash));
});

test("review index parser rejects missing, duplicated, reordered and unknown issue entries", () => {
  const base = reviewIndex();
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: base.items.slice(0, 4) }), sourceHash));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [...base.items.slice(0, 4), base.items[0]] }), sourceHash));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [base.items[1], base.items[0], ...base.items.slice(2)] }), sourceHash));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: base.items.map((item, index) => index ? item : { ...item, item_id: "C-99" }) }), sourceHash));
});

test("review index parser rejects wrong workflow and quality states and noncanonical reason codes", () => {
  const base = reviewIndex();
  const invalidItems = [
    { ...base.items[0], assessment: "SUPPORTED" },
    { ...base.items[0], reason_code: "INSUFFICIENT_SOURCE_EVIDENCE" },
    { ...base.items[0], author_decision_present: true },
    { ...base.items[0], revision_applied_present: true },
  ];
  for (const item of invalidItems) {
    rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [item, ...base.items.slice(1)] }), sourceHash));
  }
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, literary_quality_status: "APPROVED" }), sourceHash));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, quality_approval: "GRANTED" }), sourceHash));
});

test("review index parser rejects excerpts, unexpected fields and empty metadata strings", () => {
  const base = reviewIndex();
  const excerpt = { ...base.items[0], excerpt: "SYNTHETIC_PRIVATE_CONTENT_MUST_NOT_APPEAR_IN_ERRORS" };
  const unknownRootField = { ...base, private_body: sanitizeErrorSentinel };
  const emptyRecordSource = { ...base, record_source: "" };
  const emptyInterpretation = { ...base, interpretation: "  " };
  for (const invalid of [
    { ...base, items: [excerpt, ...base.items.slice(1)] },
    unknownRootField,
    emptyRecordSource,
    emptyInterpretation,
  ]) {
    rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify(invalid), sourceHash));
  }
});

test("review index parser rejects locator counts that disagree with the chapter position map", () => {
  const base = reviewIndex();
  const inconsistent = { ...base.items[0], candidate_locator_count: 1 };
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [inconsistent, ...base.items.slice(1)] }), sourceHash));
  const missingChapterMap = { ...base.items[0], candidate_paragraphs_by_chapter: { "2": [2] } };
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [missingChapterMap, ...base.items.slice(1)] }), sourceHash));
});

test("review index parser accepts chapters 1 and 12 and positive integer paragraph boundaries", () => {
  const base = reviewIndex();
  const edge = { ...base.items[0], candidate_locator_count: 3, candidate_paragraphs_by_chapter: { "1": [1], "12": [1, Number.MAX_SAFE_INTEGER] } };
  const parsed = helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [edge, ...base.items.slice(1)] }), sourceHash);
  assert.deepEqual(Array.from(parsed.items[0].locations, (location) => ({ ...location })), [
    { chapter_number: 1, paragraph_number: 1 },
    { chapter_number: 12, paragraph_number: 1 },
    { chapter_number: 12, paragraph_number: Number.MAX_SAFE_INTEGER },
  ]);
});

test("source-aware review loading matches the exact archive hash, extracts only requested positions and rejects absent paragraphs", async () => {
  const fixture = syntheticReviewSourceFixture();
  const result = await helper.loadOfflineAuthorReview(JSON.stringify(fixture.index), fixture.bytes, fixture.draft);
  assert.deepEqual(Array.from(result.issues["C-01"], (location) => ({ ...location })), [{ chapter: 2, paragraph: 2 }]);
  assert.equal(result.paragraphs[2][1], "SYNTHETIC_CHAPTER_2_PARAGRAPH_2");

  const wrongDraft = clone(fixture.draft);
  wrongDraft.source_archive_sha256 = "f".repeat(64);
  await rejectAsyncWithoutLeaking(helper.loadOfflineAuthorReview(JSON.stringify(fixture.index), fixture.bytes, wrongDraft));

  const nonexistentParagraph = {
    ...fixture.index,
    items: fixture.index.items.map((item, index) => index === 0
      ? { ...item, candidate_locator_count: 1, candidate_paragraphs_by_chapter: { "2": [4] } }
      : item),
  };
  await rejectAsyncWithoutLeaking(helper.loadOfflineAuthorReview(JSON.stringify(nonexistentParagraph), fixture.bytes, fixture.draft));
});

test("source-aware review loading inflates a DEFLATE-compressed book.json member", async () => {
  const fixture = syntheticDeflatedReviewSourceFixture();
  const result = await helper.loadOfflineAuthorReview(JSON.stringify(fixture.index), fixture.bytes, fixture.draft);
  assert.deepEqual(Array.from(result.issues["C-01"], (location) => ({ ...location })), [{ chapter: 2, paragraph: 2 }]);
  assert.equal(result.paragraphs[2][1], "SYNTHETIC_DEFLATE_PARAGRAPH_2");
});

test("review index parser rejects malformed chapter keys, out-of-range chapters and nonpositive or fractional paragraphs", () => {
  const base = reviewIndex();
  const invalidMaps = [
    { "0": [1] }, { "13": [1] }, { "01": [1] }, { "1.0": [1] }, { "2": [0] }, { "2": [-1] }, { "2": [1.5] }, { "2": [0, 1] },
  ];
  for (const locatorMap of invalidMaps) {
    const invalidItem = { ...base.items[0], candidate_locator_count: Object.values(locatorMap).flat().length, candidate_paragraphs_by_chapter: locatorMap };
    rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [invalidItem, ...base.items.slice(1)] }), sourceHash));
  }
});

test("review index parser rejects duplicate positions even when locator counts match", () => {
  const base = reviewIndex();
  const duplicate = { ...base.items[0], candidate_locator_count: 2, candidate_paragraphs_by_chapter: { "2": [2, 2] } };
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify({ ...base, items: [duplicate, ...base.items.slice(1)] }), sourceHash));
});

test("source archive accepts only the complete four-file or eleven-file name manifest", async () => {
  const malformed = delivery.createStoredZip([
    { name: "book.json", content: "synthetic-only" },
    { name: "delivery-check.json", content: "synthetic-only" },
    { name: "manuscript.txt", content: "synthetic-only" },
    { name: "unexpected.txt", content: "synthetic-only" },
  ]);
  await rejectAsyncWithoutLeaking(helper.loadOfflineAuthorDecisionSource(malformed, decisionJson, sourceIndexJson));
});

test("decision schema requires the exact ordered five issues and a complete ordered 12-row hash index", () => {
  const badOrder = decisions(sourceHash);
  [badOrder.decisions[0], badOrder.decisions[1]] = [badOrder.decisions[1], badOrder.decisions[0]];
  rejectWithoutLeaking(() => helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(badOrder), sourceIndexJson));

  const extraProperty = decisions(sourceHash);
  extraProperty.decisions[0].hidden = sanitizeErrorSentinel;
  rejectWithoutLeaking(() => helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(extraProperty), sourceIndexJson));

  const index = sourceIndex();
  index[5].chapter_number = 5;
  rejectWithoutLeaking(() => helper.createOfflineAuthorDecisionDraft(sourceHash, decisionJson, JSON.stringify(index)));
});

test("partial replacement text remains in the draft and a third-chapter replacement is rejected", () => {
  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].chapter_number = 2;
  input.decisions[0].author_note = "synthetic author note";
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": "unfinished synthetic replacement" });
  const validated = helper.validateOfflineAuthorDecisionDraft(draft);
  assert.equal(validated.replacements["C-01"], "unfinished synthetic replacement");

  const frozen = decisions(sourceHash);
  frozen.decisions[0].resolution = "REPLACE_CHAPTER";
  frozen.decisions[0].chapter_number = 3;
  rejectWithoutLeaking(() => helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(frozen), sourceIndexJson));
});

test("portable JSON backup round trips a partial replacement and source-bound author notes", () => {
  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].author_note = "synthetic author decision note";
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, {
    "C-01": "unfinished synthetic replacement 🌊",
  });

  const backupJson = helper.serializeOfflineAuthorDecisionBackup(draft);
  const backup = JSON.parse(backupJson);
  assert.deepEqual(Object.keys(backup).sort(), [
    "draft", "literary_quality_status", "quality_approval", "schema_version", "source_archive_sha256",
  ].sort());
  assert.equal(backup.schema_version, "offline-author-decision-backup.v1");
  assert.equal(backup.source_archive_sha256, sourceHash);
  assert.equal(backup.literary_quality_status, "NOT_ASSESSED");
  assert.equal(backup.quality_approval, "NOT_GRANTED");

  const restored = helper.parseOfflineAuthorDecisionBackup(backupJson, sourceHash);
  assert.equal(restored.source_archive_sha256, sourceHash);
  assert.equal(restored.decisions[0].chapter_number, null, "an unfinished decision need not select a chapter yet");
  assert.equal(restored.decisions[0].author_note, "synthetic author decision note");
  assert.equal(restored.replacements["C-01"], "unfinished synthetic replacement 🌊");
  assert.equal(restored.updated_at, draft.updated_at);
  assert.equal(restored.source_index[1].body_sha256, draft.source_index[1].body_sha256);
});

test("portable JSON backup accepts author notes larger than the CLI decisions-file limit", () => {
  const input = decisions(sourceHash);
  input.decisions[0].author_note = "synthetic-author-note-".repeat(60_000);
  assert.ok(Buffer.byteLength(JSON.stringify(input), "utf8") > helper.authorDecisionJsonMaxBytes);
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson);
  const backup = helper.serializeOfflineAuthorDecisionBackup(draft);
  assert.ok(Buffer.byteLength(backup, "utf8") <= helper.authorDecisionBackupMaxBytes);
  const restored = helper.parseOfflineAuthorDecisionBackup(backup, sourceHash);
  assert.equal(restored.decisions[0].author_note.length, input.decisions[0].author_note.length);
  assert.equal(restored.decisions[0].author_note.startsWith("synthetic-author-note-"), true);
});

test("large author notes survive portable backup and CLI workspace ZIP without widening member or archive limits", async () => {
  const input = decisions(sourceHash);
  input.decisions[0].author_note = "synthetic-large-author-note-".repeat(60_000);
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson);

  const backup = helper.serializeOfflineAuthorDecisionBackup(draft);
  assert.ok(Buffer.byteLength(backup, "utf8") > helper.authorDecisionJsonMaxBytes);
  const restoredBackup = helper.parseOfflineAuthorDecisionBackup(backup, sourceHash);
  assert.equal(restoredBackup.decisions[0].author_note, input.decisions[0].author_note);

  const zip = await helper.createOfflineAuthorDecisionWorkspaceZip(restoredBackup);
  assert.ok(zip.byteLength > helper.authorDecisionJsonMaxBytes);
  assert.ok(zip.byteLength <= helper.authorDecisionBackupMaxBytes);
  const restoredZip = helper.parseOfflineAuthorDecisionWorkspaceZip(zip, sourceHash);
  assert.equal(restoredZip.decisions[0].author_note, input.decisions[0].author_note);

  const files = await helper.buildOfflineAuthorDecisionWorkspaceFiles(restoredBackup);
  const oversizedIndex = files.map((file) => file.name === "source-index.json"
    ? { ...file, content: " ".repeat(helper.authorDecisionJsonMaxBytes + 1) }
    : file);
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionWorkspaceZip(
    delivery.createStoredZip(oversizedIndex), sourceHash,
  ));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionWorkspaceZip(
    new Uint8Array(helper.authorDecisionBackupMaxBytes + 1), sourceHash,
  ));
});

test("portable JSON backup rejects a wrong source, malformed schema and oversized input without leaking it", () => {
  const draft = validDraft();
  const backupJson = helper.serializeOfflineAuthorDecisionBackup(draft);
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionBackup(backupJson, "f".repeat(64)));

  const extraKey = JSON.parse(backupJson);
  extraKey.private_text = sanitizeErrorSentinel;
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionBackup(JSON.stringify(extraKey), sourceHash));
  const wrongQuality = JSON.parse(backupJson);
  wrongQuality.quality_approval = "APPROVED";
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionBackup(JSON.stringify(wrongQuality), sourceHash));
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionBackup("{invalid synthetic JSON", sourceHash));

  const oversized = " ".repeat(helper.authorDecisionBackupMaxBytes + 1);
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionBackup(oversized, sourceHash));
});

test("a source chapter can be selected for replacement only once", () => {
  const duplicate = decisions(sourceHash);
  duplicate.decisions[0].resolution = "REPLACE_CHAPTER";
  duplicate.decisions[0].chapter_number = 2;
  duplicate.decisions[1].resolution = "REPLACE_CHAPTER";
  duplicate.decisions[1].chapter_number = 2;
  rejectWithoutLeaking(() => helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(duplicate), sourceIndexJson));
});

test("workspace export rejects empty and unchanged replacement prose", async () => {
  for (const replacement of ["", " \t\r\n\u3000"]) {
    const input = decisions(sourceHash);
    input.decisions[0].resolution = "REPLACE_CHAPTER";
    input.decisions[0].chapter_number = 2;
    const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": replacement });
    await rejectAsyncWithoutLeaking(helper.buildOfflineAuthorDecisionWorkspaceFiles(draft));
  }

  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].chapter_number = 2;
  const unchanged = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": syntheticBodies[1] });
  await rejectAsyncWithoutLeaking(helper.buildOfflineAuthorDecisionWorkspaceFiles(unchanged));
});

test("workspace export rejects replacement text above the UTF-8 size limit", async () => {
  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].chapter_number = 2;
  const tooLarge = "x".repeat(helper.authorDecisionReplacementMaxBytes + 1);
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": tooLarge });
  await rejectAsyncWithoutLeaking(helper.buildOfflineAuthorDecisionWorkspaceFiles(draft));
});

test("portable ZIP round trip emits CLI-compatible files and keeps quality state unapproved", async () => {
  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].chapter_number = 2;
  input.decisions[0].author_note = "synthetic note stays in decision file";
  const replacementBody = "Synthetic replacement 🌊\n第二段。";
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": replacementBody });
  const files = await helper.buildOfflineAuthorDecisionWorkspaceFiles(draft);
  assert.deepEqual(Array.from(files, (file) => file.name), [
    "author-decisions.json", "source-index.json", "replacement-C-01.txt", "README.txt",
  ]);

  const exportedDecisions = JSON.parse(files.find((file) => file.name === "author-decisions.json").content);
  assert.equal(exportedDecisions.schema_version, "author-decisions.v1");
  assert.equal(exportedDecisions.source_archive_sha256, sourceHash);
  assert.deepEqual(exportedDecisions.decisions.map((row) => row.issue_id), issueIds);
  assert.equal(exportedDecisions.decisions[0].expected_body_sha256, sourceIndex()[1].body_sha256);
  assert.equal(exportedDecisions.decisions[0].replacement_file, "replacement-C-01.txt");
  assert.equal(files.find((file) => file.name === "replacement-C-01.txt").content, replacementBody);
  assert.equal(files.some((file) => file.content.includes("NOT_ASSESSED") && file.content.includes("NOT_GRANTED")), true);

  const zip = await helper.createOfflineAuthorDecisionWorkspaceZip(draft);
  const restored = helper.parseOfflineAuthorDecisionWorkspaceZip(zip, sourceHash);
  assert.equal(restored.source_archive_sha256, sourceHash);
  assert.equal(restored.decisions[0].issue_id, "C-01");
  assert.equal(restored.replacements["C-01"], replacementBody);
  assert.equal(restored.decisions[0].author_note, "synthetic note stays in decision file");
  assert.deepEqual(Array.from(restored.source_index, (row) => row.body_sha256), sourceIndex().map((row) => row.body_sha256));

  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionWorkspaceZip(zip, "f".repeat(64)));
  const corrupt = new Uint8Array(zip);
  corrupt[40] ^= 1;
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionWorkspaceZip(corrupt, sourceHash));
});

test("replacement prose keeps its leading U+FEFF and byte hash through ZIP restore and re-export", async () => {
  const input = decisions(sourceHash);
  input.decisions[0].resolution = "REPLACE_CHAPTER";
  input.decisions[0].chapter_number = 2;
  const replacementBody = "\uFEFFSynthetic replacement 🌊\r\n第二段。";
  const expectedBytes = Buffer.from(replacementBody, "utf8");
  const draft = helper.createOfflineAuthorDecisionDraft(sourceHash, JSON.stringify(input), sourceIndexJson, { "C-01": replacementBody });

  function replacementBytes(zip) {
    const bytes = Buffer.from(zip);
    let offset = 0;
    while (bytes.readUInt32LE(offset) === 0x04034b50) {
      const size = bytes.readUInt32LE(offset + 18);
      const nameLength = bytes.readUInt16LE(offset + 26);
      const extraLength = bytes.readUInt16LE(offset + 28);
      const nameEnd = offset + 30 + nameLength;
      const contentOffset = nameEnd + extraLength;
      if (bytes.toString("utf8", offset + 30, nameEnd) === "replacement-C-01.txt") {
        return bytes.subarray(contentOffset, contentOffset + size);
      }
      offset = contentOffset + size;
    }
    assert.fail("replacement member missing");
  }

  const firstZip = await helper.createOfflineAuthorDecisionWorkspaceZip(draft);
  const restored = helper.parseOfflineAuthorDecisionWorkspaceZip(firstZip, sourceHash);
  assert.equal(restored.replacements["C-01"], replacementBody);
  const secondZip = await helper.createOfflineAuthorDecisionWorkspaceZip(restored);
  const reopened = helper.parseOfflineAuthorDecisionWorkspaceZip(secondZip, sourceHash);
  assert.equal(reopened.replacements["C-01"], replacementBody);
  for (const zip of [firstZip, secondZip]) {
    const bytes = replacementBytes(zip);
    assert.deepEqual(bytes, expectedBytes);
    assert.equal(sha(bytes), sha(expectedBytes));
  }
});

test("workspace ZIP import still accepts UTF-8 BOMs on JSON members", async () => {
  const files = await helper.buildOfflineAuthorDecisionWorkspaceFiles(validDraft());
  const zip = delivery.createStoredZip(Array.from(files, (file) => ({
    ...file,
    content: file.name.endsWith(".json") ? `\uFEFF${file.content}` : file.content,
  })));
  const restored = helper.parseOfflineAuthorDecisionWorkspaceZip(zip, sourceHash);
  assert.equal(restored.source_archive_sha256, sourceHash);
  assert.deepEqual(Array.from(restored.source_index, (row) => row.body_sha256), sourceIndex().map((row) => row.body_sha256));
});

function createIndexedDbFactory({ failOpen = false, failWrite = false, initialVersion = 0, initialStores = [], seedRecords = {} } = {}) {
  const databaseState = {
    version: initialVersion,
    stores: new Map(),
    openedNames: [],
    requestedVersions: [],
    upgrades: [],
    createdStores: [],
  };
  for (const store of initialStores) {
    const definition = typeof store === "string" ? { name: store, keyPath: store === "drafts" ? "source_archive_sha256" : "id" } : store;
    databaseState.stores.set(definition.name, { keyPath: definition.keyPath, records: new Map() });
  }
  for (const [storeName, values] of Object.entries(seedRecords)) {
    const store = databaseState.stores.get(storeName);
    assert.ok(store, `seed store exists: ${storeName}`);
    for (const value of values) {
      const key = value[store.keyPath];
      assert.notEqual(key, undefined, `seed value includes ${store.keyPath}`);
      store.records.set(key, structuredClone(value));
    }
  }
  const factory = {
    __state: databaseState,
    open(name, requestedVersion) {
      databaseState.openedNames.push(name);
      databaseState.requestedVersions.push(requestedVersion);
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        if (failOpen) {
          request.error = new Error(sanitizeErrorSentinel);
          request.onerror?.();
          return;
        }
        const database = {
          get version() { return databaseState.version; },
          objectStoreNames: { contains: (storeName) => databaseState.stores.has(storeName) },
          createObjectStore(storeName, options = {}) {
            if (databaseState.stores.has(storeName)) throw new Error("ConstraintError");
            databaseState.stores.set(storeName, { keyPath: options.keyPath ?? null, records: new Map() });
            databaseState.createdStores.push({ name: storeName, keyPath: options.keyPath ?? null });
            return {};
          },
          close() {},
          transaction(storeName) {
            assert.ok(databaseState.stores.has(storeName), `transaction store exists: ${storeName}`);
            const storeData = databaseState.stores.get(storeName);
            const transaction = { error: null, oncomplete: null, onerror: null, onabort: null };
            transaction.objectStore = (requestedStoreName = storeName) => {
              assert.equal(requestedStoreName, storeName);
              return {
                get(key) {
                  const readRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    readRequest.result = storeData.records.get(key);
                    readRequest.onsuccess?.();
                    transaction.oncomplete?.();
                  });
                  return readRequest;
                },
                put(value) {
                  const writeRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    if (failWrite) {
                      transaction.error = new Error(sanitizeErrorSentinel);
                      transaction.onabort?.();
                      transaction.onerror?.();
                    } else {
                      const key = value[storeData.keyPath];
                      if (key === undefined) {
                        writeRequest.error = new Error("DataError");
                        writeRequest.onerror?.();
                        transaction.error = writeRequest.error;
                        transaction.onabort?.();
                        transaction.onerror?.();
                        return;
                      }
                      storeData.records.set(key, structuredClone(value));
                      writeRequest.result = key;
                      writeRequest.onsuccess?.();
                      transaction.oncomplete?.();
                    }
                  });
                  return writeRequest;
                },
                delete(key) {
                  const deleteRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    storeData.records.delete(key);
                    deleteRequest.onsuccess?.();
                    transaction.oncomplete?.();
                  });
                  return deleteRequest;
                },
              };
            };
            return transaction;
          },
        };
        request.result = database;
        if (requestedVersion > databaseState.version) {
          const oldVersion = databaseState.version;
          databaseState.version = requestedVersion;
          databaseState.upgrades.push({ oldVersion, newVersion: requestedVersion });
          request.onupgradeneeded?.({ oldVersion, newVersion: requestedVersion, target: request });
        }
        request.onsuccess?.();
      });
      return request;
    },
  };
  return factory;
}

test("IndexedDB draft save and load restore the source-scoped decisions and partial prose", async () => {
  const factory = createIndexedDbFactory();
  const draft = validDraft();
  draft.decisions[0].resolution = "REPLACE_CHAPTER";
  draft.decisions[0].chapter_number = 4;
  draft.replacements["C-01"] = "unfinished synthetic draft";
  const saved = await helper.saveOfflineAuthorDecisionDraft(draft, factory);
  const loaded = await helper.loadOfflineAuthorDecisionDraft(sourceHash, factory);
  assert.equal(loaded.source_archive_sha256, saved.source_archive_sha256);
  assert.equal(loaded.decisions[0].resolution, "REPLACE_CHAPTER");
  assert.equal(loaded.replacements["C-01"], "unfinished synthetic draft");
  assert.equal(await helper.loadOfflineAuthorDecisionDraft("a".repeat(64), factory), null);
});

test("IndexedDB v1-to-v2 upgrade adds review cues without migrating or changing saved author drafts", async () => {
  const existingDraft = clone(validDraft());
  existingDraft.decisions[0].resolution = "KEEP";
  existingDraft.decisions[0].author_note = "synthetic saved note must survive the schema upgrade";
  existingDraft.replacements["C-02"] = "synthetic partial draft to preserve";
  const existingDraftJson = JSON.stringify(existingDraft);
  const factory = createIndexedDbFactory({
    initialVersion: 1,
    initialStores: [{ name: "drafts", keyPath: "source_archive_sha256" }],
    seedRecords: { drafts: [existingDraft] },
  });

  assert.equal(JSON.stringify(await helper.loadOfflineAuthorDecisionDraft(sourceHash, factory)), existingDraftJson);
  const cues = JSON.parse(JSON.stringify(helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify(reviewIndex()), sourceHash)));
  assert.equal(await helper.loadOfflineAuthorDecisionReviewCueIndex(sourceHash, factory), null);
  assert.equal(factory.__state.version, 2);
  assert.deepEqual(factory.__state.upgrades, [{ oldVersion: 1, newVersion: 2 }]);
  assert.deepEqual(factory.__state.createdStores, [{ name: "review-cues", keyPath: "source_archive_sha256" }]);
  assert.equal(factory.__state.stores.get("drafts").records.size, 1);
  assert.equal(JSON.stringify(factory.__state.stores.get("drafts").records.get(sourceHash)), existingDraftJson);

  await helper.saveOfflineAuthorDecisionReviewCueIndex(cues, factory);
  const storedCues = await helper.loadOfflineAuthorDecisionReviewCueIndex(sourceHash, factory);
  assert.equal(JSON.stringify(storedCues), JSON.stringify(cues));
  assert.equal(JSON.stringify(await helper.loadOfflineAuthorDecisionDraft(sourceHash, factory)), existingDraftJson);
  assert.equal(factory.__state.stores.get("drafts").records.size, 1, "the cue index never creates or replaces author draft records");
});

test("legacy local review cues drop old question text while preserving source-bound positions", async () => {
  const legacy = {
    source_archive_sha256: sourceHash,
    items: issueIds.map((issue_id, index) => ({ issue_id, locations: index === 0 ? [{ chapter_number: 2, paragraph_number: 2 }] : [], question: "SYNTHETIC_LEGACY_UNTRUSTED_TEXT" })),
  };
  const factory = createIndexedDbFactory({ initialVersion: 2, initialStores: [{ name: "review-cues", keyPath: "source_archive_sha256" }], seedRecords: { "review-cues": [legacy] } });
  const restored = await helper.loadOfflineAuthorDecisionReviewCueIndex(sourceHash, factory);
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), {
    source_archive_sha256: sourceHash,
    items: issueIds.map((issue_id, index) => ({ issue_id, locations: index === 0 ? [{ chapter_number: 2, paragraph_number: 2 }] : [] })),
  });
  const persisted = factory.__state.stores.get("review-cues").records.get(sourceHash);
  assert.doesNotMatch(JSON.stringify(persisted), /SYNTHETIC_LEGACY_UNTRUSTED_TEXT|question/);
});

test("IndexedDB failure returns a safe error and does not claim the draft was saved", async () => {
  const draft = validDraft();
  await assert.rejects(helper.saveOfflineAuthorDecisionDraft(draft, createIndexedDbFactory({ failOpen: true })), (error) => {
    assert.equal(error.message.includes(sanitizeErrorSentinel), false);
    return true;
  });
  await assert.rejects(helper.saveOfflineAuthorDecisionDraft(draft, createIndexedDbFactory({ failWrite: true })), (error) => {
    assert.equal(error.message.includes(sanitizeErrorSentinel), false);
    return true;
  });
});

test("review locator indexes reject question text so positions-only privacy remains enforceable", async () => {
  const base = reviewIndex();
  base.items[0].question = "SYNTHETIC_UNTRUSTED_TEXT";
  rejectWithoutLeaking(() => helper.parseOfflineAuthorDecisionReviewIndex(JSON.stringify(base), sourceHash));
  await assert.rejects(helper.saveOfflineAuthorDecisionReviewCueIndex({ source_archive_sha256: sourceHash, items: issueIds.map((issue_id) => ({ issue_id, locations: [], question: "SYNTHETIC_UNTRUSTED_TEXT" })) }, createIndexedDbFactory()));
});

test("issue summaries are restricted to the matching source and remain review-only", () => {
  const source = "9d87b573b9a15f91a2f3284898d29848d5b29693d2e370e07671e621f4999b31";
  const question = helper.offlineAuthorDecisionReviewQuestion(source, "C-01");
  assert.match(question, /第6章与第10章/);
  assert.match(question, /待作者核实/);
  assert.match(question, /未作数字签名认证/);
  assert.match(question, /不代表证据或已核实/);
  assert.doesNotMatch(helper.offlineAuthorDecisionReviewQuestion("f".repeat(64), "C-01"), /第6章与第10章/);
});
