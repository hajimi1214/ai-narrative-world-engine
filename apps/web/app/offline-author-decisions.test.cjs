const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const { createHash, webcrypto } = require("node:crypto");

const helperPath = path.join(__dirname, "offline-author-decisions.ts");
const deliveryPath = path.join(__dirname, "offline-book-delivery.ts");
const notesPath = path.join(__dirname, "offline-notes.ts");
const bookPath = path.join(__dirname, "offline-book.ts");
const syntheticBodies = Array.from({ length: 12 }, (_, index) => `synthetic-source-chapter-${index + 1}`);
const issueIds = ["C-01", "C-02", "C-03", "C-04", "C-05"];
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

test("source bytes bind the imported author decisions to their exact archive hash", async () => {
  const loaded = await helper.loadOfflineAuthorDecisionSource(sourceBytes, decisionJson, sourceIndexJson);
  assert.equal(loaded.sourceArchiveSha256, sourceHash);
  assert.equal(loaded.draft.source_archive_sha256, sourceHash);
  assert.deepEqual(Array.from(loaded.draft.decisions, (row) => row.issue_id), issueIds);
  assert.deepEqual(Array.from(loaded.draft.source_index, (row) => row.chapter_number), Array.from({ length: 12 }, (_, index) => index + 1));

  const mismatched = decisions("0".repeat(64));
  await rejectAsyncWithoutLeaking(helper.loadOfflineAuthorDecisionSource(sourceBytes, JSON.stringify(mismatched), sourceIndexJson));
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

function createIndexedDbFactory({ failOpen = false, failWrite = false } = {}) {
  const records = new Map();
  const factory = {
    open(_name, _version) {
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        if (failOpen) {
          request.error = new Error(sanitizeErrorSentinel);
          request.onerror?.();
          return;
        }
        const database = {
          objectStoreNames: { contains: (name) => name === "drafts" },
          close() {},
          transaction() {
            const transaction = { error: null, oncomplete: null, onerror: null, onabort: null };
            transaction.objectStore = () => ({
              get(key) {
                const readRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  readRequest.result = records.get(key);
                  readRequest.onsuccess?.();
                  transaction.oncomplete?.();
                });
                return readRequest;
              },
              put(value) {
                queueMicrotask(() => {
                  if (failWrite) {
                    transaction.error = new Error(sanitizeErrorSentinel);
                    transaction.onabort?.();
                    transaction.onerror?.();
                  } else {
                    records.set(value.source_archive_sha256, structuredClone(value));
                    transaction.oncomplete?.();
                  }
                });
                return { result: value.source_archive_sha256 };
              },
            });
            return transaction;
          },
        };
        request.result = database;
        request.onupgradeneeded?.();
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
