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
    TextDecoder,
    TextEncoder,
    Date,
  });
  return exports;
}

const notes = loadTypeScript("offline-notes.ts");
const api = loadTypeScript("offline-book.ts", { "./offline-notes": notes });
const savedAt = "2026-12-11T12:34:56.789Z";
const expectedVerificationMessage = "恢复校验失败：完成标记未写入。请保留原备份和失败副本，打开恢复副本列表导出可读取章节，再用原备份创建新的恢复副本；不要清空整个浏览器存储。原有本机写作稿未被覆盖。";

function chapter(number, title = `合成章节${number}`, body = `合成正文${number}`, chapterSavedAt = savedAt) {
  return { number, title, body, saved_at: chapterSavedAt };
}

function backupFixture(chapters = Array.from({ length: 12 }, (_, index) => chapter(index + 1))) {
  return {
    schema_version: "offline-book.v1",
    title: "合成恢复验证书",
    exported_at: savedAt,
    chapters,
  };
}

function sparseBackup() {
  const chapters = Array.from({ length: 12 }, (_, index) => {
    const number = index + 1;
    return number === 1 || number === 3 || number === 12
      ? chapter(number)
      : { number, title: `第${number}章`, body: "", saved_at: null };
  });
  return backupFixture(chapters.reverse());
}

function provenanceFixture() {
  return {
    source_archive_sha256: "a".repeat(64),
    candidate_archive_sha256: "b".repeat(64),
    companion_freshness_status: "NOT_INCLUDED",
    candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
  };
}

function memoryStorage(initial = {}, beforeSet, afterSet, afterGet) {
  const values = new Map(Object.entries(initial));
  const reads = new Map();
  const writes = [];
  const removals = [];
  return {
    getItem(key) {
      const count = (reads.get(key) ?? 0) + 1;
      reads.set(key, count);
      if (this.failRead?.(key, count)) throw this.readError ?? new Error("synthetic read failure");
      const value = values.get(key) ?? null;
      afterGet?.(key, count, values);
      return value;
    },
    setItem(key, value) {
      writes.push({ key, value });
      beforeSet?.(key, value, values);
      if (this.failWrite?.(key, value, writes.length)) throw this.writeError ?? new Error("synthetic write failure");
      values.set(key, value);
      afterSet?.(key, value, values);
    },
    removeItem(key) {
      removals.push(key);
      throw new Error("restore verification must never remove storage");
    },
    snapshot() { return Object.fromEntries(values); },
    reads,
    writes,
    removals,
  };
}

function seededStorage(bookId, beforeSet) {
  const originalKey = notes.offlineNoteKey(api.offlineBookChapterId("local", 1));
  const originalRaw = notes.serializeOfflineNote({ title: "合成原书章节", body: "原稿必须保持原样。" }, savedAt);
  const storage = memoryStorage({ [originalKey]: originalRaw }, beforeSet);
  return { storage, originalKey, originalRaw, bookId };
}

function assertVerificationFailure(storage, bookId, privateText = []) {
  let failure;
  assert.throws(() => api.restoreOfflineBook(storage, backupFixture(), bookId), (error) => {
    assert.ok(error instanceof api.OfflineBookRestoreError);
    assert.equal(error.name, "OfflineBookRestoreError");
    assert.deepEqual(
      { code: error.code, rollbackStatus: error.rollbackStatus, bookId: error.bookId },
      { code: "STORAGE_VERIFY_FAILED", rollbackStatus: "INCOMPLETE", bookId },
    );
    assert.equal(error.message, expectedVerificationMessage);
    for (const text of [bookId, "合成恢复验证书", "合成正文1", "SYNTHETIC_STORAGE_EXCEPTION_PRIVATE", "synthetic-private-path", ...privateText]) {
      assert.equal(error.message.includes(text), false, "verification guidance must not expose identifiers, content, paths, or exceptions");
    }
    failure = error;
    return true;
  });
  assert.equal(storage.removals.length, 0, "verification failure must preserve every written and concurrent value");
  assert.ok(storage.snapshot()[api.offlineBookMetadataKey(bookId)], "the created failed copy stays available");
  assert.equal(JSON.parse(storage.snapshot()[api.offlineBookRestoreStateKey(bookId)]).status, "PENDING", "verification failure must never mark the copy complete");
  return failure;
}

function installMismatch(values, key, raw) {
  values.set(key, raw);
}

test("sparse restore round-trips chapter-number keys, absent empty chapters, metadata, provenance absence, and pending state", () => {
  const bookId = "restored-sparse-verify";
  const storage = memoryStorage();
  const originalBackup = sparseBackup();
  assert.equal(api.restoreOfflineBook(storage, originalBackup, bookId), bookId);
  const values = storage.snapshot();

  for (const entry of originalBackup.chapters) {
    const key = notes.offlineNoteKey(api.offlineBookChapterId(bookId, entry.number));
    const empty = !entry.body && entry.saved_at === null && entry.title === `第${entry.number}章`;
    assert.equal(values[key] ?? null, empty ? null : notes.serializeOfflineNote(entry, entry.saved_at ?? originalBackup.exported_at));
  }
  assert.equal(values[api.offlineBookMetadataKey(bookId)], JSON.stringify({ schema_version: "offline-book-metadata.v1", title: originalBackup.title }));
  assert.equal(values[api.offlineBookCandidateProvenanceKey(bookId)] ?? null, null);
  assert.equal(JSON.parse(values[api.offlineBookRestoreStateKey(bookId)]).status, "COMPLETE");
  assert.equal(storage.removals.length, 0);
});

test("all twelve scrambled chapter records restore to their actual chapter-number keys with candidate provenance", () => {
  const bookId = "restored-all-verify";
  const chapters = Array.from({ length: 12 }, (_, index) => chapter(index + 1, `mapped title ${index + 1}`, `mapped body ${index + 1}`)).reverse();
  const backup = backupFixture(chapters);
  const provenance = provenanceFixture();
  const storage = memoryStorage();
  assert.equal(api.restoreOfflineBook(storage, backup, bookId, provenance), bookId);
  const values = storage.snapshot();

  for (let number = 1; number <= 12; number += 1) {
    const entry = chapters.find((item) => item.number === number);
    const key = notes.offlineNoteKey(api.offlineBookChapterId(bookId, number));
    assert.equal(values[key], notes.serializeOfflineNote(entry, entry.saved_at ?? backup.exported_at));
    assert.equal(notes.parseOfflineNote(values[key]).body, `mapped body ${number}`);
  }
  assert.equal(values[api.offlineBookCandidateProvenanceKey(bookId)], JSON.stringify(provenance));
  assert.equal(JSON.parse(values[api.offlineBookRestoreStateKey(bookId)]).status, "COMPLETE");
});

test("another tab changing a written chapter before verification leaves the copy pending and preserves the change", () => {
  const bookId = "restored-chapter-change";
  const chapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 1));
  const otherTabRaw = notes.serializeOfflineNote({ title: "synthetic-private-title", body: "SYNTHETIC_STORAGE_EXCEPTION_PRIVATE" }, savedAt);
  const setup = seededStorage(bookId, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) installMismatch(values, chapterKey, otherTabRaw);
  });

  assertVerificationFailure(setup.storage, bookId, ["synthetic-private-title"]);
  assert.equal(setup.storage.snapshot()[chapterKey], otherTabRaw);
  assert.equal(setup.storage.snapshot()[setup.originalKey], setup.originalRaw);
});

test("a change to an already checked chapter during the first read-back pass is caught by the second pass", () => {
  const bookId = "restored-mid-verification-change";
  const earlierChapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 1));
  const laterChapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 2));
  const otherTabRaw = notes.serializeOfflineNote({ title: "另一页签的合成章", body: "并发修改保留。" }, savedAt);
  let changed = false;
  const storage = memoryStorage({}, undefined, undefined, (key, count, values) => {
    if (!changed && key === laterChapterKey && count === 3) {
      changed = true;
      values.set(earlierChapterKey, otherTabRaw);
    }
  });

  assertVerificationFailure(storage, bookId);
  assert.equal(changed, true, "the deterministic interleaving must occur after the first chapter has been checked");
  assert.equal(storage.snapshot()[earlierChapterKey], otherTabRaw, "the concurrent value is kept for recovery");
});

test("another tab deleting a written chapter fails read-back without removal or source changes", () => {
  const bookId = "restored-chapter-delete";
  const chapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 1));
  const setup = seededStorage(bookId, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) values.delete(chapterKey);
  });

  assertVerificationFailure(setup.storage, bookId);
  assert.equal(setup.storage.snapshot()[chapterKey] ?? null, null);
  assert.equal(setup.storage.snapshot()[setup.originalKey], setup.originalRaw);
});

test("metadata written by another tab cannot pass the pre-completion verification", () => {
  const bookId = "restored-metadata-change";
  const metadataKey = api.offlineBookMetadataKey(bookId);
  const otherTabMetadata = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "synthetic-private-title" });
  const storage = memoryStorage({}, undefined, (key, _raw, values) => {
    if (key === metadataKey) installMismatch(values, metadataKey, otherTabMetadata);
  });

  assertVerificationFailure(storage, bookId, ["synthetic-private-title"]);
  assert.equal(storage.snapshot()[metadataKey], otherTabMetadata);
});

test("candidate provenance written by another tab cannot pass the pre-completion verification", () => {
  const bookId = "restored-provenance-change";
  const provenance = provenanceFixture();
  const altered = { ...provenance, candidate_archive_sha256: "c".repeat(64) };
  const provenanceKey = api.offlineBookCandidateProvenanceKey(bookId);
  const storage = memoryStorage({}, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) installMismatch(values, provenanceKey, JSON.stringify(altered));
  });

  let failure;
  assert.throws(() => api.restoreOfflineBook(storage, backupFixture(), bookId, provenance), (error) => {
    failure = error;
    return error instanceof api.OfflineBookRestoreError && error.code === "STORAGE_VERIFY_FAILED";
  });
  assert.equal(failure.message, expectedVerificationMessage);
  assert.equal(storage.snapshot()[provenanceKey], JSON.stringify(altered));
  assert.equal(JSON.parse(storage.snapshot()[api.offlineBookRestoreStateKey(bookId)]).status, "PENDING");
  assert.equal(storage.removals.length, 0);
});

test("verification detects another tab inserting a default-empty skipped chapter", () => {
  const bookId = "restored-empty-insert";
  const emptyChapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 2));
  const inserted = notes.serializeOfflineNote({ title: "第2章", body: "" }, savedAt);
  const sparse = backupFixture(Array.from({ length: 12 }, (_, index) => ({ number: index + 1, title: `第${index + 1}章`, body: "", saved_at: null })));
  const storage = memoryStorage({}, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) installMismatch(values, emptyChapterKey, inserted);
  });

  assert.throws(() => api.restoreOfflineBook(storage, sparse, bookId), (error) => error.code === "STORAGE_VERIFY_FAILED" && error.message === expectedVerificationMessage);
  assert.equal(storage.snapshot()[emptyChapterKey], inserted);
  assert.equal(JSON.parse(storage.snapshot()[api.offlineBookRestoreStateKey(bookId)]).status, "PENDING");
  assert.equal(storage.removals.length, 0);
});

test("verification expects missing provenance to remain absent and preserves a concurrent insertion", () => {
  const bookId = "restored-provenance-insert";
  const provenanceKey = api.offlineBookCandidateProvenanceKey(bookId);
  const inserted = JSON.stringify(provenanceFixture());
  const storage = memoryStorage({}, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) installMismatch(values, provenanceKey, inserted);
  });

  assert.throws(() => api.restoreOfflineBook(storage, backupFixture(), bookId), (error) => error.code === "STORAGE_VERIFY_FAILED" && error.message === expectedVerificationMessage);
  assert.equal(storage.snapshot()[provenanceKey], inserted);
  assert.equal(JSON.parse(storage.snapshot()[api.offlineBookRestoreStateKey(bookId)]).status, "PENDING");
  assert.equal(storage.removals.length, 0);
});

test("verification detects changes to the pending state marker", () => {
  const bookId = "restored-state-change";
  const stateKey = api.offlineBookRestoreStateKey(bookId);
  const otherTabState = JSON.stringify({ schema_version: "offline-book-restore-state.v1", status: "UNRELATED" });
  const storage = memoryStorage({}, (key, _raw, values) => {
    if (key === api.offlineBookMetadataKey(bookId)) installMismatch(values, stateKey, otherTabState);
  });

  assert.throws(() => api.restoreOfflineBook(storage, backupFixture(), bookId), (error) => error.code === "STORAGE_VERIFY_FAILED" && error.message === expectedVerificationMessage);
  assert.equal(storage.snapshot()[stateKey], otherTabState);
  assert.equal(storage.removals.length, 0);
});

test("a concurrent COMPLETE marker cannot classify a chapter-mismatched restore as complete", () => {
  const bookId = "restored-complete-race";
  const firstChapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 1));
  const changedChapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 2));
  const changedChapter = notes.serializeOfflineNote({ title: "并发修改章节", body: "保留并发页签的值。" }, savedAt);
  const completeState = JSON.stringify({ schema_version: "offline-book-restore-state.v1", status: "COMPLETE" });
  let raced = false;
  const storage = memoryStorage({}, undefined, undefined, (key, count, values) => {
    if (!raced && key === firstChapterKey && count === 3) {
      raced = true;
      values.set(changedChapterKey, changedChapter);
      values.set(api.offlineBookRestoreStateKey(bookId), completeState);
    }
  });

  assert.throws(() => api.restoreOfflineBook(storage, backupFixture(), bookId), (error) =>
    error instanceof api.OfflineBookRestoreError
      && error.code === "STORAGE_VERIFY_FAILED"
      && error.message === expectedVerificationMessage);
  assert.equal(raced, true, "the concurrent writes occur during the first read-back pass");
  assert.equal(storage.snapshot()[changedChapterKey], changedChapter, "the other tab's chapter remains available for recovery");
  assert.equal(storage.snapshot()[api.offlineBookRestoreStateKey(bookId)], completeState, "the concurrent state marker is preserved");

  const keys = Object.keys(storage.snapshot());
  const residues = api.listOfflineBookRestoreResidues({
    get length() { return keys.length; },
    key(index) { return keys[index] ?? null; },
    getItem(key) { return storage.getItem(key); },
  });
  assert.ok(residues.some((residue) => residue.bookId === bookId && residue.rollbackStatus === "INCOMPLETE"));
  assert.equal(storage.removals.length, 0);
});

test("a storage read exception during verification remains STORAGE_READ_FAILED with fixed redacted guidance", () => {
  const bookId = "restored-readback-denied";
  const chapterKey = notes.offlineNoteKey(api.offlineBookChapterId(bookId, 1));
  const secretError = new Error("SYNTHETIC_STORAGE_EXCEPTION_PRIVATE synthetic-private-path");
  const setup = seededStorage(bookId);
  setup.storage.failRead = (key, count) => key === chapterKey && count === 3;
  setup.storage.readError = secretError;

  let failure;
  assert.throws(() => api.restoreOfflineBook(setup.storage, backupFixture(), bookId), (error) => {
    failure = error;
    return error instanceof api.OfflineBookRestoreError
      && error.code === "STORAGE_READ_FAILED"
      && error.rollbackStatus === "INCOMPLETE";
  });
  assert.match(failure.message, /无法读取本机存储/);
  assert.doesNotMatch(failure.message, /SYNTHETIC_STORAGE_EXCEPTION_PRIVATE|synthetic-private-path|合成恢复验证书|合成正文1/);
  assert.equal(JSON.parse(setup.storage.snapshot()[api.offlineBookRestoreStateKey(bookId)]).status, "PENDING");
  assert.equal(setup.storage.snapshot()[setup.originalKey], setup.originalRaw);
  assert.equal(setup.storage.removals.length, 0);
});

test("a write exception while marking verified data complete remains STORAGE_WRITE_FAILED", () => {
  const bookId = "restored-complete-write-denied";
  const stateKey = api.offlineBookRestoreStateKey(bookId);
  const setup = seededStorage(bookId);
  const restoreComplete = JSON.stringify({ schema_version: "offline-book-restore-state.v1", status: "COMPLETE" });
  setup.storage.failWrite = (key, raw) => key === stateKey && raw === restoreComplete;
  setup.storage.writeError = new Error("SYNTHETIC_STORAGE_EXCEPTION_PRIVATE");

  let failure;
  assert.throws(() => api.restoreOfflineBook(setup.storage, backupFixture(), bookId), (error) => {
    failure = error;
    return error instanceof api.OfflineBookRestoreError
      && error.code === "STORAGE_WRITE_FAILED"
      && error.rollbackStatus === "INCOMPLETE";
  });
  assert.match(failure.message, /本机存储写入失败/);
  assert.doesNotMatch(failure.message, /SYNTHETIC_STORAGE_EXCEPTION_PRIVATE|合成恢复验证书|合成正文1/);
  assert.equal(JSON.parse(setup.storage.snapshot()[stateKey]).status, "PENDING");
  assert.equal(setup.storage.snapshot()[setup.originalKey], setup.originalRaw);
  assert.equal(setup.storage.removals.length, 0);
});
