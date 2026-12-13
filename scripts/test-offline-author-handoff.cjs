const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, webcrypto } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require(require.resolve("typescript", { paths: [path.resolve(__dirname, "../apps/web")] }));

const root = path.resolve(__dirname, "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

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
      assert.ok(Object.hasOwn(imports, name), "Unexpected offline dependency");
      return imports[name];
    },
    crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, Date, Error, Promise,
  }, { filename });
  return exports;
}

function runPython(directory, script, args, expectedStatus) {
  const venv = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const python = process.env.PYTHON || (fs.existsSync(venv) ? venv : "python");
  let summary;
  try {
    summary = JSON.parse(execFileSync(python, ["-B", path.join(__dirname, script), ...args], {
      cwd: directory,
      env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30000,
    }));
  } catch {
    assert.fail(`CLI failed before ${expectedStatus}`);
  }
  assert.ok(summary.status === expectedStatus, `Expected ${expectedStatus}`);
  assert.ok(summary.literary_quality_status === "NOT_ASSESSED" && summary.quality_approval === "NOT_GRANTED",
    `Quality status must remain unapproved at ${expectedStatus}`);
  return summary;
}

function checkChapters(actual, original, secondBody) {
  assert.equal(actual.chapters.length, 12);
  assert.ok(actual.title === original.title, "Whole-book title must survive the handoff");
  for (const [index, chapter] of actual.chapters.entries()) {
    const source = original.chapters[index];
    assert.ok(chapter.number === source.number && chapter.title === source.title, `Chapter ${index + 1} identity changed`);
    assert.ok(chapter.body === (chapter.number === 2 ? secondBody : source.body), `Chapter ${index + 1} content mismatch`);
    if (chapter.number !== 2) assert.ok(chapter.saved_at === source.saved_at, `Chapter ${index + 1} was resaved`);
  }
}

test("offline author decisions cross Python and TypeScript, restore an independent candidate and re-export saved edits", async () => {
  const notes = loadHelper("offline-notes.ts");
  const book = loadHelper("offline-book.ts", { "./offline-notes": notes });
  const delivery = loadHelper("offline-book-delivery.ts", { "./offline-book": book, "./offline-notes": notes });
  const author = loadHelper("offline-author-decisions.ts", { "./offline-book-delivery": delivery });
  const savedAt = "2026-12-12T10:00:00.000Z";
  const source = {
    schema_version: "offline-book.v1",
    title: "合成交接样本🌊",
    exported_at: savedAt,
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `合成第${index + 1}章`,
      body: `合成段落${index + 1}🌊\n\n扩展字\u{31350}\u{2ebf0}\u{323b0}。`,
      saved_at: savedAt,
    })),
  };
  const directory = fs.mkdtempSync(path.join(root, ".tmp-offline-author-handoff-"));
  const file = (...parts) => path.join(directory, ...parts);
  let stage = "source export";
  try {
    assert.equal(delivery.offlineBookHanCharacterCount("\u{31350}\u{2ebf0}\u{323b0}"), 3,
      "Han counting must include extensions H, I and J");
    const sourceBytes = delivery.createOfflineBookDeliveryZip(delivery.buildOfflineBookDelivery(source).files);
    const sourceHash = sha256(sourceBytes);
    fs.writeFileSync(file("source.zip"), sourceBytes);
    stage = "prepare";
    runPython(directory, "apply_author_decisions.py", ["prepare", "source.zip", "prepared"], "DECISIONS_PREPARED");
    stage = "decision backup and workspace export";
    const draft = author.createOfflineAuthorDecisionDraft(sourceHash,
      fs.readFileSync(file("prepared", "author-decisions.json"), "utf8"),
      fs.readFileSync(file("prepared", "source-index.json"), "utf8"));
    const replacement = "\ufeff第二章合成替换🌊\n\n\u{31350}\u{2ebf0}\u{323b0}与e\u0301。";
    const decision = draft.decisions.find((row) => row.issue_id === "C-01");
    decision.resolution = "REPLACE_CHAPTER";
    decision.chapter_number = 2;
    draft.replacements["C-01"] = replacement;
    const restoredDraft = author.parseOfflineAuthorDecisionBackup(author.serializeOfflineAuthorDecisionBackup(draft), sourceHash);
    assert.ok(restoredDraft.replacements["C-01"] === replacement, "Decision backup changed replacement text");
    stage = "decision workspace ZIP restore and re-export";
    const workspaceZip = await author.createOfflineAuthorDecisionWorkspaceZip(restoredDraft);
    const restoredWorkspace = author.parseOfflineAuthorDecisionWorkspaceZip(workspaceZip, sourceHash);
    assert.ok(restoredWorkspace.replacements["C-01"] === replacement,
      "Workspace ZIP round trip must preserve the initial BOM and exact replacement text");
    fs.writeFileSync(file("workspace.zip"), await author.createOfflineAuthorDecisionWorkspaceZip(restoredWorkspace));
    stage = "apply";
    const applied = runPython(directory, "apply_author_decisions.py", ["apply", "source.zip", "workspace.zip", "candidate"], "CANDIDATE_CREATED");
    assert.equal(applied.changed_chapter_count, 1);
    assert.equal(applied.undecided_count, 4);
    stage = "candidate handoff";
    const handoff = await delivery.parseOfflineCandidateHandoffZip(new Uint8Array(fs.readFileSync(file("candidate", "candidate-handoff.zip"))));
    const candidateHash = sha256(fs.readFileSync(file("candidate", "candidate.zip")));
    assert.ok(handoff.sourceArchiveSha256 === sourceHash && handoff.candidateArchiveSha256 === candidateHash,
      "Handoff must identify the actual source and candidate archives");
    checkChapters(handoff.book, source, replacement);

    stage = "restore and local edit";
    const values = new Map();
    const storage = {
      getItem(key) { return values.get(key) ?? null; },
      setItem(key, value) { values.set(key, value); },
      removeItem(key) { values.delete(key); },
    };
    const copy = book.restoreOfflineBook(storage, handoff.book, "candidate-copy", {
      source_archive_sha256: handoff.sourceArchiveSha256,
      candidate_archive_sha256: handoff.candidateArchiveSha256,
      companion_freshness_status: handoff.companionFreshnessStatus,
      candidate_status: handoff.candidateStatus,
    });
    const restored = book.readOfflineBook(storage, copy);
    checkChapters(restored, source, replacement);
    const edited = `${replacement}\n\n本机继续编辑🙂。`;
    const editedAt = "2026-12-13T11:30:00.000Z";
    storage.setItem(notes.offlineNoteKey(book.offlineBookChapterId(copy, 2)),
      notes.serializeOfflineNote({ title: restored.chapters[1].title, body: edited }, editedAt));
    const reopened = book.readOfflineBook(storage, copy);
    checkChapters(reopened, source, edited);
    const provenance = book.readOfflineBookCandidateProvenance(storage, copy);
    assert.ok(provenance.source_archive_sha256 === sourceHash && provenance.candidate_archive_sha256 === candidateHash
      && provenance.candidate_status === "CANDIDATE_FOR_AUTHOR_REVIEW" && provenance.companion_freshness_status === "NOT_INCLUDED",
    "Reopening must retain candidate provenance after editing");
    stage = "re-export and validate";
    const exported = delivery.createOfflineBookDeliveryZip(delivery.buildOfflineBookDelivery(reopened).files);
    fs.writeFileSync(file("edited.zip"), exported);
    const finalBook = delivery.parseOfflineBookDeliveryZip(exported);
    checkChapters(finalBook, source, edited);
    assert.ok(finalBook.chapters[1].saved_at === editedAt, "Re-export must use the saved edit");
    const summary = runPython(directory, "validate_offline_delivery.py", ["edited.zip"], "READY_FOR_STRUCTURAL_HANDOFF");
    assert.equal(summary.check_type, "STRUCTURE_ONLY");
    assert.equal(summary.saved_chapter_count, 12);
    assert.equal(summary.missing_chapter_count, 0);
    assert.equal(summary.saved_character_count, finalBook.chapters.reduce((total, chapter) => total + Array.from(chapter.body).length, 0));
    assert.ok(sha256(fs.readFileSync(file("source.zip"))) === sourceHash, "Original source ZIP must stay byte-identical");
    assert.ok(sha256(fs.readFileSync(file("candidate", "candidate.zip"))) === candidateHash, "Editing the copy must leave the candidate intact");
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    assert.fail(`Offline handoff failed during ${stage}`);
  } finally {
    const resolved = fs.realpathSync(directory);
    assert.ok(path.dirname(resolved) === fs.realpathSync(root) && path.basename(resolved).startsWith(".tmp-offline-author-handoff-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
