const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const ts = require(require.resolve("typescript", { paths: [path.resolve(__dirname, "../apps/web")] }));

const root = path.resolve(__dirname, "..");
const deliveryScript = path.join(__dirname, "validate_offline_delivery.py");
const summaryFields = [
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

function loadHelper(filename, imports = {}) {
  const source = fs.readFileSync(path.join(root, "apps/web/app", filename), "utf8");
  const exports = {};
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText;
  vm.runInNewContext(output, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected offline dependency: ${name}`);
      return imports[name];
    },
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Date,
    Error,
    Promise,
  }, { filename });
  return exports;
}

function runValidator(archivePath, receiptPath) {
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  return spawnSync(python, ["-B", deliveryScript, archivePath, "--receipt", receiptPath], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
}

test("TypeScript receipt verifies the matching ZIP in Python and rejects changed saved prose", async () => {
  const notes = loadHelper("offline-notes.ts");
  const bookHelper = loadHelper("offline-book.ts", { "./offline-notes": notes });
  const delivery = loadHelper("offline-book-delivery.ts", {
    "./offline-book": bookHelper,
    "./offline-notes": notes,
  });
  const savedAt = "2026-12-12T10:00:00.000Z";
  const book = {
    schema_version: "offline-book.v1",
    title: "PRIVATE_SYNTHETIC_TITLE",
    exported_at: savedAt,
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `合成第${index + 1}章`,
      body: `SYNTHETIC_PRIVATE_BODY_${index + 1} 海上风暴与🌊。`,
      saved_at: savedAt,
    })),
  };
  const provenance = {
    source_archive_sha256: "a".repeat(64),
    candidate_archive_sha256: "b".repeat(64),
    companion_freshness_status: "NOT_REASSESSED",
    candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
  };
  const receipt = await delivery.createOfflineCandidateProvenanceReceipt(book, provenance);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "offline-provenance-e2e-"));
  try {
    const archivePath = path.join(tempRoot, "synthetic-book.zip");
    const receiptPath = path.join(tempRoot, "synthetic-receipt.json");
    const zip = (value) => delivery.createOfflineBookDeliveryZip(delivery.buildOfflineBookDelivery(value).files);
    fs.writeFileSync(archivePath, zip(book));
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));

    const matched = runValidator(archivePath, receiptPath);
    assert.equal(matched.error, undefined, matched.error?.message);
    assert.equal(matched.status, 0, matched.stderr);
    assert.equal(matched.stderr, "");
    const success = JSON.parse(matched.stdout);
    assert.deepEqual(Object.keys(success).sort(), summaryFields);
    assert.equal(success.status, "READY_FOR_STRUCTURAL_HANDOFF");
    assert.equal(success.check_type, "STRUCTURE_AND_RECEIPT_SNAPSHOT");
    assert.equal(success.planned_chapter_count, 12);
    assert.equal(success.saved_chapter_count, 12);
    assert.equal(success.missing_chapter_count, 0);
    assert.equal(success.literary_quality_status, "NOT_ASSESSED");
    assert.equal(success.quality_approval, "NOT_GRANTED");
    assert.equal(success.saved_character_count, book.chapters.reduce((count, chapter) => count + Array.from(chapter.body).length, 0));
    for (const privateValue of [archivePath, receiptPath, book.title, ...book.chapters.map((chapter) => chapter.body)]) {
      assert.ok(!matched.stdout.includes(privateValue), "CLI output must not disclose paths, title, or synthetic prose");
    }

    const changedBook = {
      ...book,
      exported_at: "2026-12-13T11:00:00.000Z",
      chapters: book.chapters.map((chapter, index) => index === 4
        ? { ...chapter, body: `${chapter.body}\nSAVED_EDIT_MUST_NOT_LEAK`, saved_at: "2026-12-13T11:00:00.000Z" }
        : chapter),
    };
    fs.writeFileSync(archivePath, zip(changedBook));
    const mismatched = runValidator(archivePath, receiptPath);
    assert.equal(mismatched.error, undefined, mismatched.error?.message);
    assert.equal(mismatched.status, 1);
    assert.equal(mismatched.stderr, "");
    assert.deepEqual(JSON.parse(mismatched.stdout), invalidResult);
    for (const privateValue of [archivePath, receiptPath, changedBook.title, "SAVED_EDIT_MUST_NOT_LEAK", ...changedBook.chapters.map((chapter) => chapter.body)]) {
      assert.ok(!mismatched.stdout.includes(privateValue), "fixed mismatch response must not disclose paths or prose");
    }
  } finally {
    const resolvedTemp = path.resolve(tempRoot);
    const resolvedOsTemp = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(resolvedTemp.startsWith(resolvedOsTemp), "cleanup target must remain under the OS temp directory");
    fs.rmSync(resolvedTemp, { recursive: true, force: true });
  }
});
