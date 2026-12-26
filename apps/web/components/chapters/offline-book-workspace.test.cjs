const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const { createHash } = require("node:crypto");

const componentPath = path.join(__dirname, "offline-book-workspace.tsx");
const pagePath = path.join(__dirname, "../../app/offline-writing/page.tsx");
const componentSource = fs.readFileSync(componentPath, "utf8");
const pageSource = fs.readFileSync(pagePath, "utf8");
const notesSource = fs.readFileSync(path.join(__dirname, "../../app/offline-notes.ts"), "utf8");
const bookSource = fs.readFileSync(path.join(__dirname, "../../app/offline-book.ts"), "utf8");
const deliverySource = fs.readFileSync(path.join(__dirname, "../../app/offline-book-delivery.ts"), "utf8");
const epubSource = fs.readFileSync(path.join(__dirname, "../../app/offline-book-epub.ts"), "utf8");

function compileModule(source, filename, imports = {}, globals = {}) {
  const exports = {};
  const outputText = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: filename,
  }).outputText;
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(name in imports, `unexpected module import ${name}; this author workflow must stay local`);
      return imports[name];
    },
    TextDecoder,
    TextEncoder,
    Date,
    Error,
    Uint8Array,
    ArrayBuffer,
    DataView,
    ...globals,
  });
  return exports;
}

function compilePlainModule(source, filename) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText, { exports, TextDecoder, TextEncoder, Date, Error });
  return exports;
}

const notes = compilePlainModule(notesSource, "offline-notes.ts");
const book = compileModule(bookSource, "offline-book.ts", { "./offline-notes": notes });
const delivery = compileModule(deliverySource, "offline-book-delivery.ts", {
  "./offline-book": book,
  "./offline-notes": notes,
}, { crypto: require("node:crypto").webcrypto });
const epub = compileModule(epubSource, "offline-book-epub.ts", {
  "./offline-book": book,
  "./offline-book-delivery": delivery,
});
const localChapterId = book.offlineBookChapterId("local", 1);
const workingCopy = {
  schema_version: "offline-book.v1",
  title: "合成整书",
  exported_at: "2026-12-11T12:00:00.000Z",
  chapters: Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    title: `合成第${index + 1}章`,
    body: index === 0 ? "只用于离线合成测试。" : "",
    saved_at: index === 0 ? "2026-12-11T11:00:00.000Z" : null,
  })),
};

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

function makeCandidateHandoffZip(bookSource, {
  corruptCandidate = false,
  invalidQualityStatus = false,
} = {}) {
  const candidateBook = JSON.parse(JSON.stringify(bookSource));
  const files = delivery.buildOfflineBookDelivery(candidateBook).files;
  const candidateZip = Buffer.from(delivery.createOfflineBookDeliveryZip(files));
  const expectedCandidateHash = createHash("sha256").update(candidateZip).digest("hex");
  if (corruptCandidate) candidateZip[40] ^= 1;
  const sourceHash = "a".repeat(64);
  const status = {
    schema_version: "offline-candidate-handoff.v1",
    status: "CANDIDATE_FOR_AUTHOR_REVIEW",
    source_archive_type: "ELEVEN_FILE_FULL_BUNDLE",
    source_archive_sha256: sourceHash,
    candidate_archive_sha256: expectedCandidateHash,
    candidate_file_names: ["book.json", "delivery-check.json", "manuscript.md", "manuscript.txt"],
    source_companion_files_not_in_candidate: [
      "manuscript.epub",
      "人物设定集.md",
      "全书连续性审读清单.md",
      "潮汐回声_十二章离线交付与连续性清单.md",
      "版本记录.md",
      "章节摘要.md",
      "设定·时间线·伏笔索引.md",
    ],
    companion_freshness_status: "NOT_REASSESSED",
    check_type: "STRUCTURE_ONLY",
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: invalidQualityStatus ? "GRANTED" : "NOT_GRANTED",
    formal_quality_approval: "NOT_GRANTED",
    next_action: "合成测试待审查说明。",
  };
  const result = {
    schema_version: "author-decision-result.v1",
    status: "CANDIDATE_CREATED",
    check_type: "STRUCTURE_ONLY",
    source_archive_sha256: sourceHash,
    candidate_archive_sha256: expectedCandidateHash,
    decisions: Array.from({ length: 5 }, (_, index) => ({
      issue_id: `C-0${index + 1}`,
      resolution: index === 0 ? "REPLACE_CHAPTER" : "UNDECIDED",
      chapter_number: index === 0 ? 2 : null,
    })),
    changed_chapters: [{
      chapter_number: 2,
      before_body_sha256: "b".repeat(64),
      after_body_sha256: createHash("sha256").update(candidateBook.chapters[1].body, "utf8").digest("hex"),
    }],
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  };
  return createRawStoreZip([
    { name: "candidate.zip", content: candidateZip },
    { name: "decision-result.json", content: Buffer.from(JSON.stringify(result), "utf8") },
    { name: "candidate-status.json", content: Buffer.from(JSON.stringify(status), "utf8") },
    { name: "README.txt", content: Buffer.from("合成交接说明。", "utf8") },
  ]);
}

function createWorkspaceHarness(
  initialStorage = {},
  cryptoSource = { randomUUID: () => "synthetic-copy-id" },
  deliveryModule = delivery,
) {
  const storage = new Map(Object.entries(initialStorage));
  const downloads = [];
  const objectUrls = new Map();
  const urlEvents = [];
  const attachedAnchors = new Set();
  let downloadFailureSite = null;
  const timers = [];
  const listeners = new Map();
  const hookSlots = [];
  let hookIndex = 0;
  let effects = [];
  let pendingEffects = [];
  let nextId = 0;
  let component;
  let tree;
  let handoffParsing;
  let receiptCreation;
  let receiptParsing;

  const localStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  };
  const window = {
    localStorage,
    location: { href: "https://local.test/offline-writing?book=local&chapter=1", origin: "https://local.test" },
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
    setTimeout(callback, delay) { timers.push({ callback, delay }); return ++nextId; },
  };

  function useState(initial) {
    const index = hookIndex++;
    if (!(index in hookSlots)) hookSlots[index] = typeof initial === "function" ? initial() : initial;
    return [hookSlots[index], (value) => { hookSlots[index] = typeof value === "function" ? value(hookSlots[index]) : value; }];
  }
  function useRef(initial) {
    const index = hookIndex++;
    if (!(index in hookSlots)) hookSlots[index] = { current: initial };
    return hookSlots[index];
  }
  function useEffect(create, dependencies) {
    const index = hookIndex++;
    const previous = effects[index];
    const changed = !previous || !dependencies || !previous.dependencies
      || dependencies.length !== previous.dependencies.length
      || dependencies.some((value, dependencyIndex) => !Object.is(value, previous.dependencies[dependencyIndex]));
    if (changed) pendingEffects.push({ index, create, dependencies, previous });
  }

  class TestElement {
    constructor(anchor) { this.anchor = anchor; }
    closest(selector) { return selector === "a[href]" ? this.anchor : null; }
  }
  const jsx = (type, props) => typeof type === "function" ? type(props || {}) : ({ type, props: props || {} });
  const OfflineNotesPage = (props) => ({ type: "OfflineNotesPage", props: { ...props, simulatedUnsavedText: "编辑器尚未保存的合成正文。" } });
  const icons = { Download() {}, FileUp() {}, RefreshCw() {}, Save() {} };
  const imports = {
    react: { useEffect, useRef, useState },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "lucide-react": icons,
    "./offline-note-editor": { default: OfflineNotesPage },
    "./offline-author-decisions": { OfflineAuthorDecisions: () => ({ type: "OfflineAuthorDecisions", props: {} }) },
    "../../app/offline-notes": { offlineNoteCharacterCount: notes.offlineNoteCharacterCount },
    "../../app/offline-book": book,
    "../../app/offline-book-delivery": {
      ...deliveryModule,
      parseOfflineCandidateHandoffZip(bytes) {
        handoffParsing = deliveryModule.parseOfflineCandidateHandoffZip(bytes);
        return handoffParsing;
      },
      createOfflineCandidateProvenanceReceipt(...args) {
        receiptCreation = deliveryModule.createOfflineCandidateProvenanceReceipt(...args);
        return receiptCreation;
      },
      parseOfflineCandidateProvenanceReceipt(...args) {
        receiptParsing = deliveryModule.parseOfflineCandidateProvenanceReceipt(...args);
        return receiptParsing;
      },
    },
    "../../app/offline-book-epub": epub,
    "../ui/primitives": { SectionCard: "SectionCard" },
  };
  function walk(node, callback) {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, callback));
    if (!node || typeof node !== "object") return;
    callback(node);
    walk(node.props?.children, callback);
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node && typeof node === "object") return text(node.props?.children);
    return typeof node === "string" || typeof node === "number" ? String(node) : "";
  }
  function find(node, predicate) {
    let found = null;
    walk(node, (candidate) => { if (!found && predicate(candidate)) found = candidate; });
    return found;
  }
  const anchors = [];
  const document = {
    createElement(tag) {
      assert.equal(tag, "a");
      if (downloadFailureSite === "createElement") {
        throw new Error("PRIVATE_SYNTHETIC_CREATE_ELEMENT_FAILURE");
      }
      const anchor = {
        click() {
          if (downloadFailureSite === "click") {
            throw new Error("PRIVATE_SYNTHETIC_CLICK_FAILURE");
          }
          downloads.push({ filename: this.download, blob: objectUrls.get(this.href), url: this.href });
          urlEvents.push({ type: "click", url: this.href });
        },
        remove() {
          attachedAnchors.delete(this);
          urlEvents.push({ type: "remove", url: this.href });
        },
      };
      anchors.push(anchor);
      return anchor;
    },
    body: {
      appendChild(anchor) {
        attachedAnchors.add(anchor);
        urlEvents.push({ type: "append", url: anchor.href });
        if (downloadFailureSite === "appendChild") {
          throw new Error("PRIVATE_SYNTHETIC_APPEND_FAILURE");
        }
      },
    },
  };
  class TestBlob {
    constructor(parts, options) {
      this.type = options.type;
      this.bytes = Buffer.concat(parts.map((part) => ArrayBuffer.isView(part)
        ? Buffer.from(part.buffer, part.byteOffset, part.byteLength)
        : Buffer.from(part)));
    }
    async text() { return this.bytes.toString("utf8"); }
    async arrayBuffer() { return this.bytes.buffer.slice(this.bytes.byteOffset, this.bytes.byteOffset + this.bytes.byteLength); }
  }
  const documentListeners = new Map();
  document.addEventListener = (name, callback) => documentListeners.set(name, callback);
  document.removeEventListener = (name, callback) => { if (documentListeners.get(name) === callback) documentListeners.delete(name); };

  class TestURL extends URL {}
  TestURL.createObjectURL = (blob) => {
    const url = `blob:synthetic-${objectUrls.size + 1}`;
    objectUrls.set(url, blob);
    urlEvents.push({ type: "create", url });
    return url;
  };
  TestURL.revokeObjectURL = (url) => {
    objectUrls.delete(url);
    urlEvents.push({ type: "revoke", url });
  };
  const compiled = compileModule(componentSource, componentPath, imports, {
    window,
    document,
    Blob: TestBlob,
    URL: TestURL,
    crypto: cryptoSource,
    Element: TestElement,
  });
  component = compiled.OfflineBookWorkspace;

  function render(props = { bookId: "local", chapterNumber: 1 }) {
    hookIndex = 0;
    pendingEffects = [];
    tree = component(props);
    const root = find(tree, (node) => node.props?.ref && node.props.className === "home-shell stack");
    if (root) root.props.ref.current = { contains: () => true };
    walk(tree, (node) => {
      if (node.type === "input" && node.props.type === "file" && node.props.ref && !node.props.ref.current) {
        node.props.ref.current = { files: [], value: "", click() {} };
      }
    });
    for (const effect of pendingEffects) {
      effect.previous?.cleanup?.();
      effects[effect.index] = { dependencies: effect.dependencies, cleanup: effect.create() };
    }
    return tree;
  }

  const pageImports = {
    "../../components/chapters/offline-book-workspace": { OfflineBookWorkspace: component },
  };
  const route = compileModule(pageSource, pagePath, {
    ...pageImports,
    "react/jsx-runtime": { jsx, jsxs: jsx },
  }).default;
  return {
    anchors,
    downloads,
    objectUrls,
    urlEvents,
    attachedAnchors,
    timers,
    listeners,
    localStorage,
    render,
    storage,
    tree: () => tree,
    find,
    failDownloadAt(site) { downloadFailureSite = site; },
    collect(node, predicate) {
      const found = [];
      walk(node, (candidate) => { if (predicate(candidate)) found.push(candidate); });
      return found;
    },
    text,
    route,
    TestBlob,
    TestElement,
    document,
    documentListeners,
    dispatchDocument(name, event) { documentListeners.get(name)?.(event); },
    dispatchWindow(name, event) { listeners.get(name)?.(event); },
    window,
    urls: TestURL,
    crypto: { randomUUID: () => "synthetic-copy-id" },
    async finishHandoffParsing() {
      assert.ok(handoffParsing, "handoff parsing must have started");
      await handoffParsing;
      await Promise.resolve();
    },
    async finishReceiptCreation() {
      assert.ok(receiptCreation, "receipt creation must have started");
      for (let index = 0; index < 4; index += 1) {
        const current = receiptCreation;
        await current;
        await settleImport();
        if (current === receiptCreation) return;
      }
      assert.fail("receipt creation did not settle within its bounded snapshot checks");
    },
    async finishReceiptParsing() {
      assert.ok(receiptParsing, "receipt validation must have started");
      await receiptParsing;
      await settleImport();
    },
    cleanup() { for (const effect of effects) effect?.cleanup?.(); },
  };
}

function readStoredZipFiles(arrayBuffer) {
  const bytes = Buffer.from(arrayBuffer);
  const files = {};
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0, "download entries must use ZIP Store");
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const bodyStart = nameStart + nameLength + extraLength;
    const name = bytes.toString("utf8", nameStart, nameStart + nameLength);
    assert.equal(Object.hasOwn(files, name), false, "archive filenames must be unique");
    files[name] = bytes.toString("utf8", bodyStart, bodyStart + size);
    offset = bodyStart + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50, "download must contain a ZIP central directory");
  return files;
}

const backupInput = (harness, tree) => harness.find(tree, (node) => node.type === "input" && node.props.type === "file"
  && node.props["aria-label"] === "恢复整书 JSON 或本机保存稿 ZIP");
const receiptInput = (harness, tree) => harness.find(tree, (node) => node.type === "input" && node.props.type === "file"
  && /来源追踪收据/.test(node.props["aria-label"] || ""));
const receiptDownloadButton = (harness, tree) => harness.find(tree, (node) => node.type === "button"
  && harness.text(node).includes("下载来源追踪收据"));
const receiptProvenance = {
  source_archive_sha256: "a".repeat(64),
  candidate_archive_sha256: "b".repeat(64),
  companion_freshness_status: "NOT_REASSESSED",
  candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
};
function syntheticFile(name, content) {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  return {
    name,
    size: bytes.length,
    async text() { return bytes.toString("utf8"); },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
}
function selectReceipt(harness, tree, file) {
  const input = receiptInput(harness, tree);
  assert.ok(input, "receipt selection must be separate from the required manuscript backup");
  const target = input.props.ref?.current || { files: [], value: "" };
  target.files = file ? [file] : [];
  target.value = file?.name || "";
  input.props.onChange?.({ currentTarget: target, target });
  return target;
}
function restoreFile(harness, tree, file) {
  const target = { files: [file], value: file.name };
  backupInput(harness, tree).props.onChange({ currentTarget: target });
  return target;
}
function receiptBookFixture() {
  return {
    ...workingCopy,
    chapters: workingCopy.chapters.map((chapter) => ({
      ...chapter,
      body: `已保存合成第${chapter.number}章🌊。`,
      saved_at: workingCopy.exported_at,
    })),
  };
}
const jsonPlain = (value) => JSON.parse(JSON.stringify(value));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function settleImport() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

test("candidate receipt download uses only the saved snapshot and releases its download URL", async () => {
  const harness = createWorkspaceHarness();
  book.restoreOfflineBook(harness.localStorage, receiptBookFixture(), "local", receiptProvenance);
  harness.render();
  let tree = harness.render();
  const titleInput = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  titleInput.props.onChange({ target: { value: "尚未保存的合成书名" } });
  tree = harness.render();
  const savedBook = book.readOfflineBook(harness.localStorage, "local");
  const before = Array.from(harness.storage.entries());
  const button = receiptDownloadButton(harness, tree);
  assert.ok(button);
  button.props.onClick();
  await harness.finishReceiptCreation();
  assert.equal(harness.downloads.length, 1);
  const download = harness.downloads[0];
  assert.equal(download.filename, "candidate-provenance-receipt.json");
  assert.equal(download.blob.type, "application/json;charset=utf-8");
  const receiptJson = await download.blob.text();
  assert.deepEqual(jsonPlain(await delivery.parseOfflineCandidateProvenanceReceipt(receiptJson, savedBook)), receiptProvenance);
  assert.doesNotMatch(receiptJson, /已保存合成|尚未保存|编辑器尚未保存|body|title|author_note/);
  assert.deepEqual(Array.from(harness.storage.entries()), before, "receipt export must never write a saved draft or source record");
  assert.deepEqual(harness.urlEvents.map((event) => event.type), ["create", "append", "click", "remove"]);
  assert.equal(harness.objectUrls.get(download.url), download.blob);
  assert.equal(harness.timers.length, 1);
  harness.timers[0].callback();
  assert.equal(harness.objectUrls.size, 0);
  tree = harness.render();
  assert.match(harness.text(tree), /来源追踪收据已下载/);
  assert.match(harness.text(tree), /不是数字签名、来源认证或质量批准/);
  assert.equal(receiptDownloadButton(harness, tree).props.disabled, false);
  harness.cleanup();
});

test("ordinary saved books cannot manufacture a candidate receipt", () => {
  const harness = createWorkspaceHarness();
  book.restoreOfflineBook(harness.localStorage, receiptBookFixture(), "local");
  harness.render();
  const tree = harness.render();
  assert.equal(receiptDownloadButton(harness, tree), null);
  assert.ok(receiptInput(harness, tree), "ordinary backup restoration may still explicitly pair a valid receipt");
  assert.equal(harness.downloads.length, 0);
  harness.cleanup();
});

for (const format of ["json", "zip"]) {
  test(`${format} restore with its matching receipt preserves source provenance after reopening`, async () => {
    const source = receiptBookFixture();
    const receiptJson = JSON.stringify(await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance));
    const content = format === "json" ? book.serializeOfflineBook(source)
      : delivery.createOfflineBookDeliveryZip(delivery.buildOfflineBookDelivery(source).files);
    const harness = createWorkspaceHarness();
    book.restoreOfflineBook(harness.localStorage, source, "local");
    const beforeSource = book.serializeOfflineBook(book.readOfflineBook(harness.localStorage, "local"));
    let tree = harness.render();
    const receiptTarget = selectReceipt(harness, tree, syntheticFile("paired-receipt.json", receiptJson));
    tree = harness.render();
    const target = restoreFile(harness, tree, syntheticFile(`saved-book.${format}`, content));
    await settleImport();
    if (format === "zip") await assert.rejects(harness.finishHandoffParsing());
    await harness.finishReceiptParsing();
    tree = harness.render();
    const id = "restored-synthetic-copy-id";
    assert.deepEqual(jsonPlain(book.readOfflineBookCandidateProvenance(harness.localStorage, id)), receiptProvenance);
    assert.equal(target.value, "");
    assert.equal(receiptTarget.value, "", "a successful restore must clear the paired receipt selection");
    assert.ok(harness.find(tree, (node) => node.type === "a" && node.props.href === `/offline-writing?book=${id}&chapter=1`));
    assert.match(harness.text(tree), /不是签名或来源认证/);
    const afterSource = book.readOfflineBook(harness.localStorage, "local");
    assert.equal(book.serializeOfflineBook({ ...afterSource, exported_at: JSON.parse(beforeSource).exported_at }), beforeSource);
    const reopened = createWorkspaceHarness(Object.fromEntries(harness.storage.entries()));
    reopened.render({ bookId: id, chapterNumber: 1 });
    const reopenedTree = reopened.render({ bookId: id, chapterNumber: 1 });
    const provenanceBlock = reopened.find(reopenedTree, (node) => node.props?.["aria-label"] === "候选交接来源信息");
    assert.ok(provenanceBlock);
    assert.match(reopened.text(provenanceBlock), /aaaaaaaa…aaaaaaaa/);
    assert.ok(receiptDownloadButton(reopened, reopenedTree), "the restored copy must support the next paired export");
    assert.deepEqual(jsonPlain(await delivery.parseOfflineCandidateProvenanceReceipt(receiptJson, book.readOfflineBook(reopened.localStorage, id))), receiptProvenance);
    reopened.cleanup();
    harness.cleanup();
  });
}

for (const [description, change, fileOptions] of [
  ["a different saved body", (value) => { value.chapters[0].body += "different body"; }],
  ["a different saved title", (value) => { value.title = "different title"; }],
  ["malformed receipt JSON", null, { content: "{ SYNTHETIC_PRIVATE_PATH" }],
  ["a receipt larger than 16 KiB", null, { size: 16 * 1024 + 1 }],
  ["a receipt with a non-JSON extension", null, { name: "receipt.txt" }],
]) {
  test(`receipt pairing rejects ${description} before writing a copy`, async () => {
    const source = receiptBookFixture();
    const receiptJson = JSON.stringify(await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance));
    const importedBook = jsonPlain(source);
    change?.(importedBook);
    const harness = createWorkspaceHarness();
    book.restoreOfflineBook(harness.localStorage, source, "local", receiptProvenance);
    harness.render();
    let tree = harness.render();
    const before = Array.from(harness.storage.entries());
    const receiptFile = syntheticFile(fileOptions?.name || "receipt.json", fileOptions?.content || receiptJson);
    if (fileOptions?.size) receiptFile.size = fileOptions.size;
    selectReceipt(harness, tree, receiptFile);
    tree = harness.render();
    restoreFile(harness, tree, syntheticFile("saved-book.json", book.serializeOfflineBook(importedBook)));
    await settleImport();
    if (!fileOptions?.size && !fileOptions?.name) await assert.rejects(harness.finishReceiptParsing());
    tree = harness.render();
    assert.deepEqual(Array.from(harness.storage.entries()), before);
    const alert = harness.find(tree, (node) => node.props?.role === "alert");
    assert.ok(alert);
    assert.match(harness.text(alert), /来源追踪收据/);
    assert.doesNotMatch(harness.text(alert), /SYNTHETIC_PRIVATE_PATH|different body|different title/);
    assert.ok(harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息"), "an invalid pair must retain the current source metadata");
    assert.equal(harness.find(tree, (node) => node.type === "a" && harness.text(node) === "打开恢复副本"), null);
    assert.equal(backupInput(harness, tree).props.disabled, false);
    harness.cleanup();
  });
}

for (const conflicting of [false, true]) {
  test(`candidate handoff with ${conflicting ? "conflicting" : "matching"} paired provenance ${conflicting ? "is rejected without writes" : "restores its original source chain"}`, async () => {
    const source = receiptBookFixture();
    const bytes = makeCandidateHandoffZip(source);
    const handoff = await delivery.parseOfflineCandidateHandoffZip(new Uint8Array(bytes));
    const provenance = {
      ...receiptProvenance,
      candidate_archive_sha256: handoff.candidateArchiveSha256,
      source_archive_sha256: conflicting ? "c".repeat(64) : handoff.sourceArchiveSha256,
    };
    const receiptJson = JSON.stringify(await delivery.createOfflineCandidateProvenanceReceipt(source, provenance));
    const harness = createWorkspaceHarness();
    let tree = harness.render();
    const before = Array.from(harness.storage.entries());
    selectReceipt(harness, tree, syntheticFile("paired.json", receiptJson));
    tree = harness.render();
    restoreFile(harness, tree, syntheticFile("candidate-handoff.zip", bytes));
    await settleImport();
    await harness.finishHandoffParsing();
    await settleImport();
    await harness.finishReceiptParsing();
    tree = harness.render();
    if (conflicting) {
      assert.deepEqual(Array.from(harness.storage.entries()), before, "a matching manuscript hash cannot override conflicting handoff provenance");
      assert.match(harness.text(harness.find(tree, (node) => node.props?.role === "alert")), /来源追踪收据/);
    } else {
      assert.deepEqual(jsonPlain(book.readOfflineBookCandidateProvenance(harness.localStorage, "restored-synthetic-copy-id")), provenance);
      assert.equal(harness.find(tree, (node) => node.props?.role === "alert"), null);
    }
    harness.cleanup();
  });
}

test("a late receipt download cannot download for the old book or release the new book's lock", async () => {
  const pending = [];
  const harness = createWorkspaceHarness({}, undefined, {
    ...delivery,
    createOfflineCandidateProvenanceReceipt(source, provenance) {
      const task = deferred();
      pending.push({ task, source, provenance });
      return task.promise;
    },
  });
  const source = receiptBookFixture();
  book.restoreOfflineBook(harness.localStorage, source, "local", receiptProvenance);
  book.restoreOfflineBook(harness.localStorage, source, "new-book", receiptProvenance);
  harness.render();
  let tree = harness.render();
  const oldButton = receiptDownloadButton(harness, tree);
  oldButton.props.onClick();
  oldButton.props.onClick();
  assert.equal(pending.length, 1, "two callbacks before rerender must create only one digest request");
  harness.render({ bookId: "new-book", chapterNumber: 1 });
  tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
  receiptDownloadButton(harness, tree).props.onClick();
  assert.equal(pending.length, 2);
  pending[0].task.resolve(await delivery.createOfflineCandidateProvenanceReceipt(pending[0].source, pending[0].provenance));
  await settleImport();
  tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
  assert.equal(harness.downloads.length, 0);
  const active = harness.find(tree, (node) => node.type === "button" && /正在生成来源收据/.test(harness.text(node)));
  assert.ok(active);
  assert.equal(active.props.disabled, true, "old finally cannot release the current download request");
  assert.equal(active.props["aria-busy"], true);
  assert.equal(backupInput(harness, tree).props.disabled, true);
  pending[1].task.resolve(await delivery.createOfflineCandidateProvenanceReceipt(pending[1].source, pending[1].provenance));
  await settleImport();
  assert.equal(pending.length, 3, "current download must recheck the saved snapshot");
  pending[2].task.resolve(await delivery.createOfflineCandidateProvenanceReceipt(pending[2].source, pending[2].provenance));
  await harness.finishReceiptCreation();
  assert.equal(harness.downloads.length, 1);
  harness.cleanup();
});

for (const phase of ["first", "second"]) {
  test(`a saved change during the ${phase} receipt digest is rejected rather than downloading a stale pair`, async () => {
    const pending = [];
    const harness = createWorkspaceHarness({}, undefined, {
      ...delivery,
      createOfflineCandidateProvenanceReceipt(source, provenance) {
        const task = deferred();
        pending.push({ task, source, provenance });
        return task.promise;
      },
    });
    book.restoreOfflineBook(harness.localStorage, receiptBookFixture(), "local", receiptProvenance);
    harness.render();
    receiptDownloadButton(harness, harness.render()).props.onClick();
    const firstReceipt = await delivery.createOfflineCandidateProvenanceReceipt(pending[0].source, pending[0].provenance);
    const alterSavedBook = () => harness.localStorage.setItem(notes.offlineNoteKey(localChapterId), notes.serializeOfflineNote({ title: "合成保存章", body: "摘要期间真正保存了新正文。" }, workingCopy.exported_at));
    if (phase === "first") alterSavedBook();
    pending[0].task.resolve(firstReceipt);
    await settleImport();
    assert.equal(pending.length, 2);
    const secondReceipt = await delivery.createOfflineCandidateProvenanceReceipt(pending[1].source, pending[1].provenance);
    if (phase === "second") alterSavedBook();
    const afterSave = Array.from(harness.storage.entries());
    pending[1].task.resolve(secondReceipt);
    await harness.finishReceiptCreation();
    const tree = harness.render();
    assert.equal(harness.downloads.length, 0);
    assert.deepEqual(Array.from(harness.storage.entries()), afterSave, "rejecting a stale receipt must retain the author's latest save");
    assert.match(harness.text(harness.find(tree, (node) => node.props?.role === "alert")), /来源追踪收据下载失败或保存稿已变化/);
    assert.equal(receiptDownloadButton(harness, tree).props.disabled, false);
    harness.cleanup();
  });
}

test("unmount during receipt creation suppresses a late download", async () => {
  const task = deferred();
  const harness = createWorkspaceHarness({}, undefined, {
    ...delivery,
    createOfflineCandidateProvenanceReceipt() { return task.promise; },
  });
  const source = receiptBookFixture();
  book.restoreOfflineBook(harness.localStorage, source, "local", receiptProvenance);
  harness.render();
  receiptDownloadButton(harness, harness.render()).props.onClick();
  harness.cleanup();
  task.resolve(await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance));
  await harness.finishReceiptCreation();
  assert.equal(harness.downloads.length, 0);
  assert.equal(harness.objectUrls.size, 0);
});

for (const outcome of ["success", "failure"]) {
  test(`late receipt parse ${outcome} cannot write the old book or clear a new book's restore selection`, async () => {
    const pending = [];
    const harness = createWorkspaceHarness({}, undefined, {
      ...delivery,
      parseOfflineCandidateProvenanceReceipt() {
        const task = deferred();
        pending.push(task);
        return task.promise;
      },
    });
    const source = receiptBookFixture();
    book.restoreOfflineBook(harness.localStorage, source, "local", receiptProvenance);
    book.restoreOfflineBook(harness.localStorage, source, "new-book", receiptProvenance);
    const receiptJson = JSON.stringify(await delivery.createOfflineCandidateProvenanceReceipt(source, receiptProvenance));
    const before = Array.from(harness.storage.entries());
    const manuscript = syntheticFile("saved.json", book.serializeOfflineBook(source));
    harness.render();
    let tree = harness.render();
    selectReceipt(harness, tree, syntheticFile("old-receipt.json", receiptJson));
    tree = harness.render();
    restoreFile(harness, tree, manuscript);
    await settleImport();
    assert.equal(pending.length, 1);
    harness.render({ bookId: "new-book", chapterNumber: 1 });
    tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
    const currentReceiptInput = selectReceipt(harness, tree, syntheticFile("current-receipt.json", receiptJson));
    tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
    const currentManuscriptInput = restoreFile(harness, tree, manuscript);
    await settleImport();
    assert.equal(pending.length, 2);
    if (outcome === "success") pending[0].resolve(receiptProvenance);
    else pending[0].reject(new Error("SYNTHETIC_OLD_PRIVATE_PATH"));
    await settleImport();
    tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
    assert.deepEqual(Array.from(harness.storage.entries()), before);
    assert.equal(backupInput(harness, tree).props.disabled, true);
    assert.equal(currentReceiptInput.value, "current-receipt.json");
    assert.equal(currentManuscriptInput.value, "saved.json");
    assert.doesNotMatch(harness.text(tree), /恢复失败|SYNTHETIC_OLD_PRIVATE_PATH/);
    assert.ok(harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息"));
    pending[1].resolve(receiptProvenance);
    await harness.finishReceiptParsing();
    tree = harness.render({ bookId: "new-book", chapterNumber: 1 });
    assert.deepEqual(jsonPlain(book.readOfflineBookCandidateProvenance(harness.localStorage, "restored-synthetic-copy-id")), receiptProvenance);
    assert.equal(backupInput(harness, tree).props.disabled, false);
    assert.equal(currentReceiptInput.value, "");
    harness.cleanup();
  });
}

test("local route validates book/chapter and is independent of project-shell and API modules", () => {
  const harness = createWorkspaceHarness();
  const routeElement = harness.route({ searchParams: { book: "local", chapter: "12" } });
  const routeEditor = harness.find(routeElement, (node) => node.type === "OfflineNotesPage");
  assert.equal(routeEditor.props.params.id, book.offlineBookChapterId("local", 12));
  assert.equal(routeEditor.props.params.chapterNumber, 12);
  const invalid = harness.route({ searchParams: { book: "../private", chapter: "13" } });
  assert.equal(invalid.type, "main");
  assert.equal(harness.find(invalid, (node) => node.props?.role === "alert") !== null, true);
  for (const searchParams of [
    { book: ["local", "other"], chapter: "1" },
    { book: "local", chapter: ["1", "2"] },
  ]) {
    const duplicateParameter = harness.route({ searchParams });
    assert.equal(duplicateParameter.type, "main", "duplicate query values must not alias a different book or chapter");
    assert.ok(harness.find(duplicateParameter, (node) => node.props?.role === "alert"));
  }
  assert.equal(harness.find(harness.tree(), (node) => node.type === "OfflineNotesPage"), null);
});

test("the workbench presents twelve stable chapter links and gives the reused editor its chapter-local key", () => {
  const harness = createWorkspaceHarness();
  const tree = harness.render({ bookId: "local", chapterNumber: 5 });
  const links = [];
  // Restrict to the labeled chapter nav rather than the restore/book navigation links.
  const chapterNav = harness.find(tree, (node) => node.type === "nav" && node.props["aria-label"] === "本机稿章节");
  assert.ok(chapterNav);
  links.push(...harness.collect(chapterNav, (node) => node.type === "a"));
  assert.equal(links.length, 12);
  assert.equal(links[4].props["aria-current"], "page");
  assert.match(links[0].props.href, /^\/offline-writing\?book=local&chapter=1$/);
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  assert.ok(editor);
  assert.equal(editor.props.params.id, book.offlineBookChapterId("local", 5));
  assert.equal(editor.props.params.chapterNumber, 5);
  assert.equal(editor.props.defaultTitle, "第5章");
  assert.equal(typeof editor.props.onSaved, "function", "the reused editor must notify the book summary after a save");
  assert.ok(harness.find(tree, (node) => node.type === "OfflineAuthorDecisions"), "the offline writing workbench exposes the local author decision workflow");
  harness.localStorage.setItem(notes.offlineNoteKey(localChapterId), notes.serializeOfflineNote({ title: "第5章", body: "刚才保存的合成章节正文。" }));
  editor.props.onSaved();
  const refreshed = harness.render({ bookId: "local", chapterNumber: 5 });
  const progress = harness.find(refreshed, (node) => node.type === "p" && node.props.role === "status");
  assert.match(harness.text(progress), /已保存正文 1 \/ 12 章/);
});

test("whole-book export uses the saved local snapshot and labels it as working prose", async () => {
  const existing = notes.serializeOfflineNote({ title: "保存过的合成第一章", body: "明确保存后的合成正文。" }, workingCopy.chapters[0].saved_at);
  const harness = createWorkspaceHarness({ [notes.offlineNoteKey(localChapterId)]: existing });
  const tree = harness.render();
  const exportButton = harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("整书 JSON 备份"));
  assert.ok(exportButton);
  const backupSection = harness.find(tree, (node) => node.type === "SectionCard" && node.props.title === "整书备份与恢复");
  assert.match(backupSection.props.description, /只包含已保存稿/);
  exportButton.props.onClick();
  assert.equal(harness.downloads.length, 1);
  const exported = JSON.parse(await harness.downloads[0].blob.text());
  assert.equal(exported.chapters[0].body, "明确保存后的合成正文。");
  assert.notEqual(exported.chapters[0].body, "编辑器尚未保存的合成正文。");
  assert.equal(exported.chapters.length, 12);
  assert.equal(exported.schema_version, "offline-book.v1");
  assert.match(harness.downloads[0].filename, /^local-book-local-\d{17}\.json$/);
});

for (const [format, label, mimeType] of [
  ["json", "整书 JSON 备份", "application/json;charset=utf-8"],
  ["txt", "整书 TXT", "text/plain;charset=utf-8"],
  ["md", "整书 Markdown", "text/markdown;charset=utf-8"],
  ["zip", "下载本机保存稿 ZIP", "application/zip"],
]) {
  test(`${format} export keeps successful feedback and summary from its single saved-book read`, async () => {
    const harness = createWorkspaceHarness();
    harness.render();
    let tree = harness.render();
    const getItem = harness.localStorage.getItem;
    harness.localStorage.getItem = () => { throw new Error("SYNTHETIC_PRIOR_STORAGE_FAILURE"); };
    harness.find(tree, (node) => node.type === "button" && harness.text(node) === "刷新保存进度").props.onClick();
    tree = harness.render();
    assert.match(harness.text(harness.find(tree, (node) => node.props?.role === "alert")), /整书导出未执行/);

    const chapterKeys = new Set(Array.from({ length: 12 }, (_, index) => notes.offlineNoteKey(book.offlineBookChapterId("local", index + 1))));
    const chapterReads = new Map();
    let readsAfterSnapshot = 0;
    harness.localStorage.setItem(notes.offlineNoteKey(localChapterId), notes.serializeOfflineNote({ title: "合成第一章", body: "合成🌊正文" }, workingCopy.exported_at));
    harness.localStorage.setItem(notes.offlineNoteKey(book.offlineBookChapterId("local", 12)), notes.serializeOfflineNote({ title: "合成末章", body: "新稿" }, workingCopy.exported_at));
    harness.localStorage.getItem = (key) => {
      if (chapterReads.size === chapterKeys.size) {
        readsAfterSnapshot += 1;
        throw new Error("SYNTHETIC_SECOND_BOOK_READ_FAILURE");
      }
      if (chapterKeys.has(key)) chapterReads.set(key, (chapterReads.get(key) ?? 0) + 1);
      return getItem(key);
    };
    harness.find(tree, (node) => node.type === "button" && harness.text(node) === label).props.onClick();
    tree = harness.render();

    assert.equal(harness.downloads.length, 1, "a successful saved-book read must produce the requested download");
    assert.equal(harness.downloads[0].blob.type, mimeType);
    const content = format === "zip"
      ? readStoredZipFiles(await harness.downloads[0].blob.arrayBuffer())["book.json"]
      : await harness.downloads[0].blob.text();
    assert.match(content, /合成🌊正文/);
    assert.match(content, /新稿/);
    assert.equal(chapterReads.size, 12, "the download must read all twelve saved chapters");
    assert.ok(Array.from(chapterReads.values()).every((count) => count === 1), "each saved chapter must be read exactly once");
    assert.equal(readsAfterSnapshot, 0, "successful export must not reread storage to update its summary");
    assert.match(harness.text(tree), /已保存正文 2 \/ 12 章 · 共 7 字符/);
    assert.match(harness.text(tree), format === "zip" ? /已下载本机保存稿 ZIP/ : /已导出十二章本机保存稿/);
    assert.equal(harness.collect(tree, (node) => node.props?.role === "alert").length, 0, "successful export must clear the prior read error");
    assert.doesNotMatch(harness.text(tree), /整书导出未执行|导出失败|SYNTHETIC_SECOND_BOOK_READ_FAILURE/);
    harness.cleanup();
  });
}

test("explicit progress refresh rereads saved chapters and still reports a storage failure", () => {
  const harness = createWorkspaceHarness();
  harness.render();
  let tree = harness.render();
  assert.match(harness.text(tree), /已保存正文 0 \/ 12 章 · 共 0 字符/);
  harness.localStorage.setItem(notes.offlineNoteKey(localChapterId), notes.serializeOfflineNote({ title: "合成刷新章", body: "合成🌊正文" }, workingCopy.exported_at));
  harness.find(tree, (node) => node.type === "button" && harness.text(node) === "刷新保存进度").props.onClick();
  tree = harness.render();
  assert.match(harness.text(tree), /已保存正文 1 \/ 12 章 · 共 5 字符/);
  harness.localStorage.getItem = () => { throw new Error("SYNTHETIC_REFRESH_STORAGE_FAILURE"); };
  harness.find(tree, (node) => node.type === "button" && harness.text(node) === "刷新保存进度").props.onClick();
  tree = harness.render();
  assert.match(harness.text(harness.find(tree, (node) => node.props?.role === "alert")), /无法完整读取本机稿/);
  assert.doesNotMatch(harness.text(tree), /已保存正文 1 \/ 12 章|SYNTHETIC_REFRESH_STORAGE_FAILURE/);
  assert.equal(harness.downloads.length, 0);
  harness.cleanup();
});

test("ZIP download packages only freshly read saved chapters and title, then releases its object URL", async () => {
  const firstKey = notes.offlineNoteKey(localChapterId);
  const secondKey = notes.offlineNoteKey(book.offlineBookChapterId("local", 2));
  const savedTitle = "../Synthetic:潮🌊/Book*?";
  const metadata = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: savedTitle });
  const harness = createWorkspaceHarness({
    [book.offlineBookMetadataKey("local")]: metadata,
    [firstKey]: notes.serializeOfflineNote({ title: "合成一🌊", body: "早先已保存" }, workingCopy.exported_at),
    [secondKey]: notes.serializeOfflineNote({ title: "合成二", body: "🙂" }, workingCopy.exported_at),
  });
  harness.render();
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名")
    .props.onChange({ target: { value: "尚未保存的书名" } });
  tree = harness.render();
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  const savedBody = "保存🌊\n字e\u0301";
  harness.localStorage.setItem(firstKey, notes.serializeOfflineNote({ title: "合成一🌊", body: savedBody }, workingCopy.exported_at));
  const storageBeforeDownload = Array.from(harness.storage.entries());
  const button = harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP");
  assert.ok(button, "the author must have an explicit package download action");
  button.props.onClick();

  assert.equal(harness.downloads.length, 1);
  const download = harness.downloads[0];
  assert.equal(download.blob.type, "application/zip");
  assert.equal(download.filename, "Synthetic-Book-local-saved-manuscript-package.zip");
  assert.doesNotMatch(download.filename, /[\\/:*?"<>|\u0000-\u001f]/);
  const files = readStoredZipFiles(await download.blob.arrayBuffer());
  assert.deepEqual(Object.keys(files), ["manuscript.txt", "manuscript.md", "book.json", "delivery-check.json"]);
  const backup = book.parseOfflineBook(files["book.json"]);
  assert.equal(backup.title, savedTitle);
  assert.equal(backup.chapters[0].title, "合成一🌊");
  assert.equal(backup.chapters[0].body, savedBody);
  assert.equal(backup.chapters[0].saved_at, workingCopy.exported_at);
  assert.equal(backup.chapters[1].body, "🙂");
  assert.equal(files["manuscript.txt"], book.offlineBookText(backup));
  assert.equal(files["manuscript.md"], book.offlineBookMarkdown(backup));
  assert.ok(Object.values(files).every((content) => !content.includes(editor.props.simulatedUnsavedText)));
  assert.ok(Object.values(files).every((content) => !content.includes("尚未保存的书名")));
  const check = JSON.parse(files["delivery-check.json"]);
  assert.equal(check.status, "INCOMPLETE");
  assert.deepEqual(check.missing_chapters, Array.from({ length: 10 }, (_, index) => index + 3));
  assert.equal(check.total_han_character_count, 3, "Han counts must use freshly read saved bodies, not titles or unsaved prose");
  assert.equal(check.chapters[0].han_character_count, 3);
  assert.equal(check.chapters[1].han_character_count, 0);
  assert.equal(check.saved_character_count, 8, "the original code-point count must still include emoji and combining marks");
  assert.equal(check.chapters[0].length_reference_status, "BELOW_REFERENCE");
  assert.equal(check.chapter_length_reference.advisory_only, true);
  assert.equal(check.check_type, "STRUCTURE_ONLY");
  assert.equal(check.literary_quality_status, "NOT_ASSESSED");
  assert.equal(check.quality_approval, "NOT_GRANTED");
  assert.equal(check.formal_quality_approval, "NOT_GRANTED");
  assert.deepEqual(Array.from(harness.storage.entries()), storageBeforeDownload);
  assert.deepEqual(harness.urlEvents.map((event) => event.type), ["create", "append", "click", "remove"]);
  assert.equal(harness.objectUrls.get(download.url), download.blob, "the URL must remain valid while the click is dispatched");
  assert.equal(harness.timers.length, 1);
  assert.equal(harness.timers[0].delay, 1000);
  harness.timers[0].callback();
  assert.deepEqual(harness.urlEvents.map((event) => event.type), ["create", "append", "click", "remove", "revoke"]);
  assert.equal(harness.objectUrls.size, 0);
  tree = harness.render();
  assert.match(harness.text(tree), /结构检查发现缺少第 3、4、5、6、7、8、9、10、11、12 章/);
  harness.cleanup();
});

test("EPUB download builds a reader file from freshly read saved work and releases its object URL", async () => {
  const firstKey = notes.offlineNoteKey(localChapterId);
  const secondKey = notes.offlineNoteKey(book.offlineBookChapterId("local", 2));
  const savedTitle = "EPUB Book";
  const savedBody = "已保存的合成正文 <&>\n下一行";
  const harness = createWorkspaceHarness({
    [book.offlineBookMetadataKey("local")]: JSON.stringify({ schema_version: "offline-book-metadata.v1", title: savedTitle }),
    [firstKey]: notes.serializeOfflineNote({ title: "已保存第一章", body: savedBody }, workingCopy.exported_at),
    [secondKey]: notes.serializeOfflineNote({ title: "已保存第二章", body: "第二章合成正文。" }, workingCopy.exported_at),
  });
  harness.render();
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名")
    .props.onChange({ target: { value: "尚未保存的书名" } });
  tree = harness.render();
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  const storageBeforeDownload = Array.from(harness.storage.entries());
  const button = harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载 EPUB 阅读版");
  assert.ok(button, "the author must have an explicit EPUB download action");
  button.props.onClick();

  assert.equal(harness.downloads.length, 1);
  const download = harness.downloads[0];
  assert.equal(download.blob.type, "application/epub+zip");
  assert.equal(download.filename, "EPUB-Book-local-saved-manuscript.epub");
  const files = readStoredZipFiles(await download.blob.arrayBuffer());
  assert.equal(files.mimetype, "application/epub+zip");
  assert.match(files["EPUB/title.xhtml"], /EPUB Book/);
  assert.match(files["EPUB/chapter-01.xhtml"], /已保存的合成正文 &lt;&amp;&gt;/);
  assert.match(files["EPUB/chapter-01.xhtml"], /下一行/);
  assert.equal(Object.values(files).some((content) => content.includes(editor.props.simulatedUnsavedText)), false);
  assert.equal(Object.values(files).some((content) => content.includes("尚未保存的书名")), false);
  assert.deepEqual(Array.from(harness.storage.entries()), storageBeforeDownload, "EPUB generation must not alter local source values");
  assert.deepEqual(harness.urlEvents.map((event) => event.type), ["create", "append", "click", "remove"]);
  assert.equal(harness.objectUrls.get(download.url), download.blob, "the EPUB URL must remain valid while click dispatches");
  assert.equal(harness.timers.length, 1);
  harness.timers[0].callback();
  assert.deepEqual(harness.urlEvents.map((event) => event.type), ["create", "append", "click", "remove", "revoke"]);
  assert.equal(harness.objectUrls.size, 0);
  tree = harness.render();
  assert.match(harness.text(tree), /已下载本机保存稿 EPUB 阅读候选/);
  harness.cleanup();
});

test("EPUB download failure shows a generic message and does not leak storage errors", () => {
  const harness = createWorkspaceHarness();
  harness.render();
  const tree = harness.render();
  harness.localStorage.getItem = () => { throw new Error("PRIVATE_EPUB_STORAGE_FAILURE"); };
  harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载 EPUB 阅读版").props.onClick();
  const updated = harness.render();
  assert.equal(harness.downloads.length, 0);
  assert.equal(harness.urlEvents.length, 0);
  const alert = harness.find(updated, (node) => node.props?.role === "alert");
  assert.ok(alert);
  assert.match(harness.text(alert), /EPUB 阅读版导出失败；本机原稿未更改/);
  assert.doesNotMatch(harness.text(updated), /PRIVATE_EPUB_STORAGE_FAILURE/);
  harness.cleanup();
});

for (const [format, buttonText] of [
  ["book", "整书 JSON 备份"],
  ["delivery ZIP", "下载本机保存稿 ZIP"],
  ["EPUB", "下载 EPUB 阅读版"],
  ["provenance receipt", "下载来源追踪收据"],
]) {
  for (const failureSite of ["createElement", "appendChild", "click"]) {
    test(`${format} download releases browser resources when ${failureSite} fails`, async () => {
      const harness = createWorkspaceHarness();
      if (format === "provenance receipt") {
        book.restoreOfflineBook(harness.localStorage, receiptBookFixture(), "local", receiptProvenance);
      }
      let tree = harness.render();
      tree = harness.render();
      harness.failDownloadAt(failureSite);
      const button = harness.find(
        tree,
        (node) => node.type === "button" && harness.text(node) === buttonText,
      );
      assert.ok(button, `${format} must have an author download action`);
      button.props.onClick();
      if (format === "provenance receipt") await harness.finishReceiptCreation();

      const updated = harness.render();
      assert.equal(harness.downloads.length, 0);
      assert.equal(harness.objectUrls.size, 0, `${format} must revoke the URL after a download-stage failure`);
      assert.equal(harness.attachedAnchors.size, 0, `${format} must remove any link attached before failure`);
      assert.ok(harness.urlEvents.some((event) => event.type === "create"));
      assert.ok(harness.urlEvents.some((event) => event.type === "revoke"));
      if (failureSite === "createElement") {
        assert.equal(harness.anchors.length, 0);
        assert.equal(harness.urlEvents.some((event) => event.type === "remove"), false);
      } else {
        assert.equal(harness.anchors.length, 1);
        assert.equal(harness.urlEvents.some((event) => event.type === "remove"), true);
      }
      const alert = harness.find(updated, (node) => node.props?.role === "alert");
      assert.ok(alert, `${format} must show its existing failure feedback`);
      assert.doesNotMatch(harness.text(updated), /PRIVATE_SYNTHETIC_(?:CREATE_ELEMENT|APPEND|CLICK)_FAILURE/);
      harness.cleanup();
    });
  }
}

test("corrupt saved storage blocks ZIP download and preserves raw data and the unsaved editor", () => {
  for (const corruptKey of [notes.offlineNoteKey(localChapterId), book.offlineBookMetadataKey("local")]) {
    const corruptRaw = "{PRIVATE_SYNTHETIC_CORRUPT_STORAGE";
    const harness = createWorkspaceHarness({ [corruptKey]: corruptRaw });
    harness.render();
    const tree = harness.render();
    const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
    const before = Array.from(harness.storage.entries());
    harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP").props.onClick();
    const updated = harness.render();
    assert.equal(harness.downloads.length, 0);
    assert.equal(harness.anchors.length, 0);
    assert.equal(harness.urlEvents.length, 0);
    assert.deepEqual(Array.from(harness.storage.entries()), before);
    assert.equal(harness.find(updated, (node) => node.type === "OfflineNotesPage").props.simulatedUnsavedText, editor.props.simulatedUnsavedText);
    assert.ok(harness.collect(updated, (node) => node.props?.role === "alert")
      .some((node) => /ZIP 导出失败，已有内容未更改/.test(harness.text(node))));
    assert.doesNotMatch(harness.text(updated), /PRIVATE_SYNTHETIC_CORRUPT_STORAGE/);
    harness.cleanup();
  }
});

test("unavailable local storage prevents a ZIP download without writing or deleting chapters", () => {
  const chapterKey = notes.offlineNoteKey(localChapterId);
  const raw = notes.serializeOfflineNote({ title: "合成章", body: "保留🌊" }, workingCopy.exported_at);
  const harness = createWorkspaceHarness({ [chapterKey]: raw });
  harness.render();
  const tree = harness.render();
  harness.localStorage.getItem = () => { throw new Error("PRIVATE_SYNTHETIC_STORAGE_FAILURE"); };
  harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP").props.onClick();
  const updated = harness.render();
  assert.equal(harness.downloads.length, 0);
  assert.equal(harness.urlEvents.length, 0);
  assert.equal(harness.storage.get(chapterKey), raw);
  assert.match(harness.text(updated), /ZIP 导出失败，已有内容未更改/);
  assert.doesNotMatch(harness.text(updated), /PRIVATE_SYNTHETIC_STORAGE_FAILURE/);
  harness.cleanup();
});

test("backup import writes a new copy and offers an explicit link without replacing the source book", async () => {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceRaw = notes.serializeOfflineNote({ title: "原书合成稿", body: "保持不变。" }, workingCopy.chapters[0].saved_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw });
  const tree = harness.render();
  const input = backupInput(harness, tree);
  assert.match(input.props.accept, /\.json/);
  assert.match(input.props.accept, /\.zip|application\/zip/);
  assert.ok(input);
  await input.props.onChange({
    currentTarget: {
      files: [{ name: "synthetic-book.json", size: 1024, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }],
      value: "synthetic-book.json",
    },
  });
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  assert.equal(harness.storage.get(sourceKey), sourceRaw);
  const restoredKey = notes.offlineNoteKey(book.offlineBookChapterId("restored-synthetic-copy-id", 1));
  const restored = notes.parseOfflineNote(harness.storage.get(restoredKey));
  assert.equal(restored.body, workingCopy.chapters[0].body);
  const updated = harness.render();
  const openCopy = harness.find(updated, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.ok(openCopy);
  assert.equal(openCopy.props.href, "/offline-writing?book=restored-synthetic-copy-id&chapter=1");
  assert.match(harness.text(updated), /原稿和当前编辑内容保留/);
  harness.cleanup();
});

test("successful backup import clears pending state and allows a second import", async () => {
  let copyNumber = 0;
  const harness = createWorkspaceHarness({}, { randomUUID: () => `retry-copy-${++copyNumber}` });
  let tree = harness.render();
  const firstInput = backupInput(harness, tree);
  const firstTarget = { files: [{ name: "first.json", size: 1, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }], value: "first.json" };
  await firstInput.props.onChange({ currentTarget: firstTarget });
  await settleImport();
  tree = harness.render();
  let importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, false);
  assert.equal(importButton.props["aria-busy"], false);
  assert.equal(firstTarget.value, "");

  const secondInput = backupInput(harness, tree);
  const secondTarget = { files: [{ name: "second.json", size: 1, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }], value: "second.json" };
  await secondInput.props.onChange({ currentTarget: secondTarget });
  await settleImport();
  tree = harness.render();
  importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, false, "a later import must remain available after success");
  assert.equal(importButton.props["aria-busy"], false);
  assert.equal(secondTarget.value, "");
  assert.equal(copyNumber, 2);
  harness.cleanup();
});

test("failed backup import clears pending state and can be retried", async () => {
  const harness = createWorkspaceHarness();
  let tree = harness.render();
  const firstInput = backupInput(harness, tree);
  const badTarget = { files: [{ name: "broken.json", size: 1, async arrayBuffer() { return new TextEncoder().encode("not json").buffer; } }], value: "broken.json" };
  await firstInput.props.onChange({ currentTarget: badTarget });
  await settleImport();
  tree = harness.render();
  let importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, false);
  assert.equal(importButton.props["aria-busy"], false);
  assert.equal(badTarget.value, "");
  assert.ok(harness.collect(tree, (node) => node.props?.role === "alert").some((node) => /恢复失败/.test(harness.text(node))));

  const retryInput = backupInput(harness, tree);
  const retryTarget = { files: [{ name: "retry.json", size: 1, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }], value: "retry.json" };
  await retryInput.props.onChange({ currentTarget: retryTarget });
  await settleImport();
  tree = harness.render();
  importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, false);
  assert.equal(importButton.props["aria-busy"], false);
  assert.equal(retryTarget.value, "");
  assert.ok(harness.find(tree, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本")));
  harness.cleanup();
});

test("an old project import cannot clear a newer project's pending request", async () => {
  let finishFirstRead;
  let finishSecondRead;
  const harness = createWorkspaceHarness();
  let tree = harness.render({ bookId: "project-a", chapterNumber: 1 });
  const firstInput = backupInput(harness, tree);
  const firstTarget = { files: [{ name: "a.json", size: 1, arrayBuffer() { return new Promise((resolve) => { finishFirstRead = () => resolve(new TextEncoder().encode(JSON.stringify(workingCopy)).buffer); }); } }], value: "a.json" };
  const firstPromise = firstInput.props.onChange({ currentTarget: firstTarget });
  tree = harness.render({ bookId: "project-b", chapterNumber: 1 });
  const secondInput = backupInput(harness, tree);
  const secondTarget = { files: [{ name: "b.json", size: 1, arrayBuffer() { return new Promise((resolve) => { finishSecondRead = () => resolve(new TextEncoder().encode(JSON.stringify(workingCopy)).buffer); }); } }], value: "b.json" };
  const secondPromise = secondInput.props.onChange({ currentTarget: secondTarget });
  tree = harness.render({ bookId: "project-b", chapterNumber: 1 });
  let importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, true);
  assert.equal(importButton.props["aria-busy"], true);

  finishFirstRead();
  await firstPromise;
  await settleImport();
  tree = harness.render({ bookId: "project-b", chapterNumber: 1 });
  importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, true, "stale A finally must not clear B pending state");
  assert.equal(importButton.props["aria-busy"], true);
  assert.equal(secondTarget.value, "b.json", "stale A finally must not clear B file input");

  finishSecondRead();
  await secondPromise;
  await settleImport();
  tree = harness.render({ bookId: "project-b", chapterNumber: 1 });
  importButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(importButton.props.disabled, false);
  assert.equal(importButton.props["aria-busy"], false);
  assert.equal(secondTarget.value, "");
  assert.equal(Array.from(harness.storage.keys()).some((key) => key.includes("project-a")), false);
  harness.cleanup();
});

test("backup import can open a restored copy when randomUUID is unavailable", async () => {
  const harness = createWorkspaceHarness({}, {
    getRandomValues(bytes) { bytes.set([1, 2, 3, 4]); return bytes; },
  });
  const tree = harness.render();
  const input = backupInput(harness, tree);
  assert.ok(input);
  input.props.onChange({
    currentTarget: {
      files: [{ name: "synthetic-book.json", size: 1024, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(workingCopy)).buffer; } }],
      value: "synthetic-book.json",
    },
  });
  for (let index = 0; index < 8; index += 1) await Promise.resolve();

  const updated = harness.render();
  const openCopy = harness.find(updated, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.ok(openCopy);
  const search = new URL(`https://local.test${openCopy.props.href}`).searchParams;
  const bookId = search.get("book");
  assert.match(bookId, /^restored-/);
  assert.equal(search.get("chapter"), "1");
  const reopened = harness.route({ searchParams: { book: bookId, chapter: "1" } });
  const reopenedEditor = harness.find(reopened, (node) => node.type === "OfflineNotesPage");
  assert.equal(reopenedEditor.props.params.id, book.offlineBookChapterId(bookId, 1));
  assert.equal(notes.parseOfflineNote(harness.localStorage.getItem(notes.offlineNoteKey(reopenedEditor.props.params.id))).body, workingCopy.chapters[0].body);
  harness.cleanup();
});

test("downloaded delivery ZIP restores a new editable copy without changing the source or unsaved editor", async () => {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceBody = "留在原书的已保存章节🌊";
  const sourceRaw = notes.serializeOfflineNote({ title: "原书第一章", body: sourceBody }, workingCopy.exported_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw });
  harness.render();
  let tree = harness.render();
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  const unsavedBody = editor.props.simulatedUnsavedText;
  const exportButton = harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP");
  exportButton.props.onClick();
  assert.equal(harness.downloads.length, 1);
  const downloaded = harness.downloads[0];
  assert.equal(downloaded.blob.type, "application/zip");
  const beforeRestore = Array.from(harness.storage.entries());
  const input = backupInput(harness, tree);
  const zipFile = {
    name: "local-book-package.zip",
    size: downloaded.blob.bytes.length,
    async arrayBuffer() { return downloaded.blob.arrayBuffer(); },
  };
  await input.props.onChange({ currentTarget: { files: [zipFile], value: zipFile.name } });
  await settleImport();
  const restoredId = "restored-synthetic-copy-id";
  const restoredKey = notes.offlineNoteKey(book.offlineBookChapterId(restoredId, 1));
  assert.equal(notes.parseOfflineNote(harness.storage.get(restoredKey)).body, sourceBody);
  assert.equal(harness.storage.get(sourceKey), sourceRaw, "restoring must preserve the source book's saved chapter bytes");
  assert.equal(harness.storage.get(book.offlineBookMetadataKey("local")), undefined);
  assert.equal(harness.storage.get(restoredKey).includes(unsavedBody), false, "ZIP imports only saved chapters");

  tree = harness.render();
  assert.equal(harness.find(tree, (node) => node.type === "OfflineNotesPage").props.simulatedUnsavedText, unsavedBody, "the currently edited source chapter remains mounted as-is");
  const link = harness.find(tree, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.equal(link.props.href, "/offline-writing?book=restored-synthetic-copy-id&chapter=1");
  const reopened = harness.route({ searchParams: { book: restoredId, chapter: "1" } });
  const reopenedEditor = harness.find(reopened, (node) => node.type === "OfflineNotesPage");
  assert.equal(reopenedEditor.props.params.id, book.offlineBookChapterId(restoredId, 1));
  assert.equal(notes.parseOfflineNote(harness.localStorage.getItem(notes.offlineNoteKey(reopenedEditor.props.params.id))).body, sourceBody);
  assert.equal(harness.storage.get(sourceKey), sourceRaw);
  assert.ok(harness.storage.size > beforeRestore.length, "the restored copy is stored separately from the original");
  harness.cleanup();
});

test("author candidate handoff ZIP restores a separate copy and flags unrefreshed companion files", async () => {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceBody = "保留在来源书稿中的合成章节🌊";
  const sourceRaw = notes.serializeOfflineNote({ title: "原书第一章", body: sourceBody }, workingCopy.exported_at);
  let generatedBookId = 0;
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw }, { randomUUID: () => `synthetic-copy-${++generatedBookId}` });
  let tree = harness.render();
  const unsavedBody = harness.find(tree, (node) => node.type === "OfflineNotesPage").props.simulatedUnsavedText;
  const candidateBook = JSON.parse(JSON.stringify(workingCopy));
  candidateBook.chapters[1].body = "作者候选替换的第二章合成正文。";
  candidateBook.chapters[1].saved_at = candidateBook.exported_at;
  const bytes = makeCandidateHandoffZip(candidateBook);
  const expectedCandidateHash = (await delivery.parseOfflineCandidateHandoffZip(new Uint8Array(bytes))).candidateArchiveSha256;
  const handoffFile = {
    name: "author-candidate-handoff.zip",
    size: bytes.length,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
  const input = backupInput(harness, tree);
  const handoffInputEvent = { currentTarget: { files: [handoffFile], value: handoffFile.name } };
  await input.props.onChange(handoffInputEvent);
  await settleImport();
  await harness.finishHandoffParsing();
  await settleImport();
  assert.equal(handoffInputEvent.currentTarget.value, "", "successful import must clear the selected file input");
  tree = harness.render();
  const restoreButton = harness.find(tree, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(restoreButton.props.disabled, false, "successful import must re-enable another restore");
  assert.equal(restoreButton.props["aria-busy"], false);

  const restoredId = "restored-synthetic-copy-1";
  const restoredFirstKey = notes.offlineNoteKey(book.offlineBookChapterId(restoredId, 1));
  const restoredSecondKey = notes.offlineNoteKey(book.offlineBookChapterId(restoredId, 2));
  assert.equal(notes.parseOfflineNote(harness.storage.get(restoredSecondKey)).body, candidateBook.chapters[1].body);
  assert.equal(harness.storage.get(sourceKey), sourceRaw, "the existing source book bytes must remain unchanged");
  assert.equal(harness.storage.get(book.offlineBookMetadataKey("local")), undefined);
  assert.notEqual(harness.storage.get(restoredFirstKey), sourceRaw, "the candidate is stored under a distinct book id");
  assert.equal(harness.find(tree, (node) => node.type === "OfflineNotesPage").props.simulatedUnsavedText, unsavedBody,
    "the active editor's unsaved text must remain mounted and unchanged");
  const feedback = harness.collect(tree, (node) => node.props?.role === "status")
    .find((node) => /作者候选已恢复/.test(harness.text(node)));
  assert.ok(feedback);
  assert.match(harness.text(feedback), /作者候选已恢复为独立本机副本/);
  assert.match(harness.text(feedback), /来源包中的配套资料未随候选更新，需人工复核/);
  assert.match(harness.text(feedback), /章节摘要\.md/);
  assert.match(harness.text(feedback), /NOT_ASSESSED/);
  assert.match(harness.text(feedback), /NOT_GRANTED/);
  const provenance = harness.collect(tree, (node) => node.props?.role === "status")
    .find((node) => /候选交接完整性与来源声明/.test(harness.text(node)));
  assert.ok(provenance, "candidate restoration must expose a provenance status block");
  assert.match(harness.text(provenance), /待作者审阅候选/);
  assert.match(harness.text(provenance), /来源指纹 aaaaaaaa…aaaaaaaa/);
  assert.match(harness.text(provenance), /候选指纹 [a-f0-9]{8}…[a-f0-9]{8}/);
  assert.match(harness.text(provenance), /包内声明的来源指纹/);
  assert.match(harness.text(provenance), /导入时核验的候选指纹/);
  assert.match(harness.text(provenance), /未提供原始来源 ZIP，来源声明未经独立核验/);
  assert.match(harness.text(provenance), /这些指纹也不核验后续本机编辑/);
  assert.doesNotMatch(harness.text(provenance), /候选交接来源核验/);
  assert.match(harness.text(provenance), /来源配套资料尚未随候选重新核对/);
  assert.doesNotMatch(harness.text(provenance), /作者候选替换的第二章合成正文|author-candidate-handoff\.zip|C-01/);
  assert.deepEqual(JSON.parse(harness.localStorage.getItem(book.offlineBookCandidateProvenanceKey(restoredId))), {
    source_archive_sha256: "a".repeat(64),
    candidate_archive_sha256: expectedCandidateHash,
    companion_freshness_status: "NOT_REASSESSED",
    candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
  });

  // A fresh page instance can recover the metadata by the restored copy ID.
  const reopenedHarness = createWorkspaceHarness(Object.fromEntries(harness.storage.entries()));
  let reopenedTree = reopenedHarness.render({ bookId: restoredId, chapterNumber: 1 });
  reopenedTree = reopenedHarness.render({ bookId: restoredId, chapterNumber: 1 });
  const refreshedProvenance = reopenedHarness.find(reopenedTree, (node) => node.props?.["aria-label"] === "候选交接来源信息");
  assert.ok(refreshedProvenance);
  assert.match(reopenedHarness.text(refreshedProvenance), /来源指纹 aaaaaaaa…aaaaaaaa/);
  assert.match(reopenedHarness.text(refreshedProvenance), /来源声明未经独立核验/);
  reopenedHarness.cleanup();

  // The active page can open the restored copy and recover its metadata too.
  harness.render({ bookId: restoredId, chapterNumber: 1 });
  tree = harness.render({ bookId: restoredId, chapterNumber: 1 });
  const reopenedProvenance = harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息");
  assert.ok(reopenedProvenance);
  assert.match(harness.text(reopenedProvenance), /来源指纹 aaaaaaaa…aaaaaaaa/);
  assert.match(harness.text(reopenedProvenance), /来源声明未经独立核验/);
  assert.equal(harness.find(tree, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本")), null);

  // A route switch hides old-copy provenance and links on the first render, before its effect runs.
  tree = harness.render({ bookId: "other-copy", chapterNumber: 1 });
  assert.equal(harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息"), null);
  assert.equal(harness.find(tree, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本")), null);
  tree = harness.render();

  // Importing an ordinary delivery ZIP must clear candidate-only provenance.
  const deliveryButton = harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP");
  deliveryButton.props.onClick();
  const deliveryDownload = harness.downloads[harness.downloads.length - 1];
  const deliveryFile = {
    name: "ordinary-delivery.zip",
    size: deliveryDownload.blob.bytes.length,
    async arrayBuffer() { return deliveryDownload.blob.arrayBuffer(); },
  };
  const deliveryInput = backupInput(harness, tree);
  await deliveryInput.props.onChange({ currentTarget: { files: [deliveryFile], value: deliveryFile.name } });
  await settleImport();
  tree = harness.render();
  assert.equal(harness.localStorage.getItem(book.offlineBookCandidateProvenanceKey("restored-synthetic-copy-2")), null,
    "ordinary delivery restore must not persist candidate-only provenance");
  assert.equal(harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息"), null,
    "ordinary delivery restore must not retain candidate provenance");
  const openCopy = harness.find(tree, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本"));
  assert.equal(openCopy.props.href, "/offline-writing?book=restored-synthetic-copy-2&chapter=1");
  harness.cleanup();
});

async function assertInvalidCandidateHandoffCreatesNoCopy(options) {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceRaw = notes.serializeOfflineNote({ title: "来源合成章", body: "不得覆盖的来源正文。" }, workingCopy.exported_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw });
  const tree = harness.render();
  const before = Array.from(harness.storage.entries());
  const bytes = makeCandidateHandoffZip(workingCopy, options);
  const handoffFile = {
    name: "invalid-author-candidate-handoff.zip",
    size: bytes.length,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
  const input = backupInput(harness, tree);
  const invalidInputEvent = { currentTarget: { files: [handoffFile], value: handoffFile.name } };
  await input.props.onChange(invalidInputEvent);
  await settleImport();
  await assert.rejects(harness.finishHandoffParsing());
  await settleImport();
  assert.equal(invalidInputEvent.currentTarget.value, "", "failed import must clear the selected file input so it can be retried");
  const updated = harness.render();

  assert.deepEqual(Array.from(harness.storage.entries()), before, "an invalid handoff must not write any restoration keys");
  assert.equal(Array.from(harness.storage.keys()).some((key) => key.includes("restored-")), false);
  assert.ok(harness.collect(updated, (node) => node.props?.role === "alert")
    .some((node) => /恢复失败/.test(harness.text(node))));
  const restoreButton = harness.find(updated, (node) => node.type === "button" && Object.hasOwn(node.props || {}, "aria-busy"));
  assert.equal(restoreButton.props.disabled, false, "failed import must re-enable another restore");
  assert.equal(restoreButton.props["aria-busy"], false);
  assert.equal(harness.find(updated, (node) => node.type === "a" && harness.text(node).includes("打开恢复副本")), null);
  harness.cleanup();
}

test("tampered author handoff candidate hash creates no local copy", async () => {
  await assertInvalidCandidateHandoffCreatesNoCopy({ corruptCandidate: true });
});

test("author handoff with changed approval status creates no local copy", async () => {
  await assertInvalidCandidateHandoffCreatesNoCopy({ invalidQualityStatus: true });
});

test("late handoff rejection preserves the newly opened book's candidate provenance and pending restore", async () => {
  let rejectHandoff;
  let fallbackCalls = 0;
  const harness = createWorkspaceHarness({}, undefined, {
    ...delivery,
    parseOfflineCandidateHandoffZip() {
      return new Promise((resolve, reject) => { rejectHandoff = reject; });
    },
    parseOfflineBookDeliveryZip(bytes) {
      fallbackCalls += 1;
      return delivery.parseOfflineBookDeliveryZip(bytes);
    },
  });
  const nextBook = { bookId: "another-candidate", chapterNumber: 1 };
  book.restoreOfflineBook(harness.localStorage, workingCopy, nextBook.bookId, {
    source_archive_sha256: "c".repeat(64),
    candidate_archive_sha256: "d".repeat(64),
    companion_freshness_status: "NOT_REASSESSED",
    candidate_status: "CANDIDATE_FOR_AUTHOR_REVIEW",
  });
  const before = Array.from(harness.storage.entries());
  const bytes = delivery.createOfflineBookDeliveryZip(delivery.buildOfflineBookDelivery(workingCopy).files);
  const input = { value: "" };
  async function beginRestore(tree, name) {
    rejectHandoff = undefined;
    input.files = [{ name, size: bytes.byteLength, async arrayBuffer() { return bytes.buffer; } }];
    input.value = name;
    backupInput(harness, tree).props.onChange({ currentTarget: input });
    await settleImport();
    assert.equal(typeof rejectHandoff, "function", `${name} must be awaiting handoff validation`);
    return rejectHandoff;
  }
  const rejectFirst = await beginRestore(harness.render(), "old.zip");
  harness.render(nextBook);
  const provenance = (tree) => harness.find(tree, (node) => node.props?.["aria-label"] === "候选交接来源信息");
  const expected = harness.text(provenance(harness.render(nextBook)));
  assert.match(expected, /来源指纹 cccccccc…cccccccc/);

  rejectFirst(new Error("synthetic late validation error"));
  await settleImport();
  const updated = harness.render(nextBook);
  assert.equal(harness.text(provenance(updated)), expected);
  assert.doesNotMatch(harness.text(updated), /恢复失败/);
  assert.deepEqual(Array.from(harness.storage.entries()), before);
  assert.equal(fallbackCalls, 0, "the previous book must stop before ordinary ZIP fallback");

  harness.render();
  const rejectOld = await beginRestore(harness.render(), "old-again.zip");
  harness.render(nextBook);
  const rejectCurrent = await beginRestore(harness.render(nextBook), "current.zip");
  rejectOld(new Error("previous book is no longer active"));
  await settleImport();
  const pending = harness.render(nextBook);
  const busy = harness.find(pending, (node) => node.type === "button" && node.props["aria-busy"] === true);
  assert.ok(busy, "the stale rejection must not clear the current restore's busy state");
  assert.equal(busy.props.disabled, true);
  assert.equal(backupInput(harness, pending).props.disabled, true);
  assert.equal(input.value, "current.zip");
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(Array.from(harness.storage.entries()), before);

  rejectCurrent(new Error("ordinary delivery ZIP"));
  await settleImport();
  const completed = harness.render(nextBook);
  assert.equal(fallbackCalls, 1, "only the current book may parse the ordinary ZIP");
  assert.match(harness.text(completed), /已恢复为独立本机副本/);
  assert.equal(backupInput(harness, completed).props.disabled, false);
  assert.equal(input.value, "");
  harness.cleanup();
});

test("unmount during handoff SHA verification prevents restoring the candidate", async () => {
  let markDigestStarted;
  let finishDigest;
  let digestCalls = 0;
  const digestStarted = new Promise((resolve) => { markDigestStarted = resolve; });
  const deferredCrypto = {
    subtle: {
      digest(algorithm, data) {
        digestCalls += 1;
        if (digestCalls > 1) return require("node:crypto").webcrypto.subtle.digest(algorithm, data);
        markDigestStarted();
        return new Promise((resolve, reject) => {
          finishDigest = () => require("node:crypto").webcrypto.subtle.digest(algorithm, data).then(resolve, reject);
        });
      },
    },
  };
  const delayedDelivery = compileModule(deliverySource, "offline-book-delivery.ts", {
    "./offline-book": book,
    "./offline-notes": notes,
  }, { crypto: deferredCrypto });
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceRaw = notes.serializeOfflineNote({ title: "未卸载来源章", body: "本机来源合成正文。" }, workingCopy.exported_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw }, undefined, delayedDelivery);
  const tree = harness.render();
  const before = Array.from(harness.storage.entries());
  const bytes = makeCandidateHandoffZip(workingCopy);
  const file = {
    name: "pending-hash-candidate-handoff.zip",
    size: bytes.length,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
  const input = backupInput(harness, tree);
  input.props.onChange({ currentTarget: { files: [file], value: file.name } });

  await digestStarted;
  harness.cleanup();
  finishDigest();
  await harness.finishHandoffParsing();

  assert.deepEqual(Array.from(harness.storage.entries()), before,
    "the unmounted workspace must not restore a candidate after async SHA verification completes");
  assert.equal(Array.from(harness.storage.keys()).some((key) => key.includes("restored-")), false);
});

test("ZIP restore rejects corrupt bytes without writing storage and keeps the source copy intact", async () => {
  const sourceKey = notes.offlineNoteKey(localChapterId);
  const sourceRaw = notes.serializeOfflineNote({ title: "原书合成章", body: "原书仍有效🌊" }, workingCopy.exported_at);
  const harness = createWorkspaceHarness({ [sourceKey]: sourceRaw });
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "button" && harness.text(node) === "下载本机保存稿 ZIP").props.onClick();
  const bytes = Buffer.from(harness.downloads[0].blob.bytes);
  const firstNameLength = bytes.readUInt16LE(26);
  const firstExtraLength = bytes.readUInt16LE(28);
  bytes[30 + firstNameLength + firstExtraLength] ^= 1;
  const before = Array.from(harness.storage.entries());
  const file = { name: "broken.zip", size: bytes.length, async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
  const input = backupInput(harness, tree);
  await input.props.onChange({ currentTarget: { files: [file], value: file.name } });
  await settleImport();
  tree = harness.render();
  assert.deepEqual(Array.from(harness.storage.entries()), before, "a failed archive parse must not create a partial copy");
  assert.equal(harness.downloads.length, 1);
  assert.ok(harness.collect(tree, (node) => node.props?.role === "alert").some((node) => /恢复失败/.test(harness.text(node))));
  assert.doesNotMatch(harness.text(tree), /CRC|checksum|损坏细节/);
  harness.cleanup();
});

test("oversized JSON and ZIP files are rejected before reading their bytes", async () => {
  const harness = createWorkspaceHarness();
  const tree = harness.render();
  const input = backupInput(harness, tree);
  for (const [name, size] of [
    ["large.json", 16 * 1024 * 1024 + 1],
    ["large.zip", delivery.offlineBookCandidateHandoffMaxBytes + 1],
  ]) {
    let read = false;
    const file = { name, size, async arrayBuffer() { read = true; return new ArrayBuffer(0); } };
    await input.props.onChange({ currentTarget: { files: [file], value: name } });
    await settleImport();
    assert.equal(read, false, `${name} must be rejected without buffering its contents`);
  }
  const updated = harness.render();
  assert.ok(harness.collect(updated, (node) => node.props?.role === "alert").some((node) => /恢复失败/.test(harness.text(node))));
  assert.equal(Array.from(harness.storage.keys()).some((key) => key.includes("restored-")), false);
  harness.cleanup();
});

test("the explicit book title save updates the persisted title used by whole-book backup", async () => {
  const harness = createWorkspaceHarness();
  harness.render();
  let tree = harness.render();
  const titleInput = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  assert.ok(titleInput);
  assert.equal(titleInput.props.value, "十二章本机写作稿");
  titleInput.props.onChange({ target: { value: "  合成命名作品🌊  " } });
  tree = harness.render();
  const editor = harness.find(tree, (node) => node.type === "OfflineNotesPage");
  editor.props.onSaved();
  tree = harness.render();
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "  合成命名作品🌊  ", "chapter progress refresh must preserve an unsaved title edit");
  assert.equal(harness.localStorage.getItem(book.offlineBookMetadataKey("local")), null, "editing the title alone must not persist it");

  const saveButton = harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("保存书名"));
  assert.ok(saveButton);
  assert.equal(saveButton.props.disabled, false);
  saveButton.props.onClick();
  tree = harness.render();
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "合成命名作品🌊");
  assert.ok(harness.collect(tree, (node) => node.props?.role === "status").some((node) => /书名已保存到本机/.test(harness.text(node))));
  harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("整书 JSON 备份")).props.onClick();
  const backup = JSON.parse(await harness.downloads[0].blob.text());
  assert.equal(backup.title, "合成命名作品🌊");
  harness.cleanup();
});

test("a failed title save keeps the latest input and prior metadata, then can be retried", () => {
  const metadataKey = book.offlineBookMetadataKey("local");
  const prior = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "原有合成书名" });
  const harness = createWorkspaceHarness({ [metadataKey]: prior });
  harness.render();
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.onChange({ target: { value: "待重试合成书名" } });
  tree = harness.render();
  const setItem = harness.localStorage.setItem;
  harness.localStorage.setItem = () => { throw new Error("PRIVATE_SYNTHETIC_STORAGE_DETAIL"); };
  harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("保存书名")).props.onClick();
  tree = harness.render();
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "待重试合成书名");
  assert.equal(harness.localStorage.getItem(metadataKey), prior);
  assert.ok(harness.collect(tree, (node) => node.props?.role === "alert").some((node) => /书名保存失败/.test(harness.text(node))));
  assert.doesNotMatch(harness.text(tree), /PRIVATE_SYNTHETIC_STORAGE_DETAIL/);
  harness.localStorage.setItem = setItem;
  harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("保存书名")).props.onClick();
  tree = harness.render();
  assert.equal(book.readOfflineBookTitle(harness.localStorage, "local"), "待重试合成书名");
  assert.equal(harness.collect(tree, (node) => node.props?.role === "alert").length, 0);
  harness.cleanup();
});

test("blank titles surface a local error and correcting the input clears it without overwriting saved metadata", () => {
  const metadataKey = book.offlineBookMetadataKey("local");
  const prior = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "先前合成书名" });
  const harness = createWorkspaceHarness({ [metadataKey]: prior });
  harness.render();
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.onChange({ target: { value: "  " } });
  tree = harness.render();
  harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("保存书名")).props.onClick();
  tree = harness.render();
  let input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  assert.equal(input.props["aria-invalid"], true);
  assert.equal(harness.localStorage.getItem(metadataKey), prior);
  assert.ok(harness.collect(tree, (node) => node.props?.role === "alert").some((node) => /书名不能为空/.test(harness.text(node))));
  input.props.onChange({ target: { value: "已修正合成书名" } });
  tree = harness.render();
  input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  assert.equal(input.props["aria-invalid"], false);
  assert.equal(harness.collect(tree, (node) => node.props?.role === "alert").length, 0);
  assert.equal(harness.localStorage.getItem(metadataKey), prior, "correcting input still requires the explicit save action");
  harness.cleanup();
});

test("blur saves a trimmed title and makes it available to later whole-book reads and exports", async () => {
  const harness = createWorkspaceHarness();
  harness.render();
  let tree = harness.render();
  const input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  input.props.onChange({ target: { value: "  失潮之后🌊  " } });
  tree = harness.render();
  const editedInput = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  assert.equal(harness.localStorage.getItem(book.offlineBookMetadataKey("local")), null, "typing alone must not persist before the blur boundary");
  editedInput.props.onBlur();
  tree = harness.render();
  assert.equal(book.readOfflineBookTitle(harness.localStorage, "local"), "失潮之后🌊");
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "失潮之后🌊");
  harness.find(tree, (node) => node.type === "button" && harness.text(node).includes("整书 JSON 备份")).props.onClick();
  assert.equal(JSON.parse(await harness.downloads[0].blob.text()).title, "失潮之后🌊");
  harness.cleanup();
});

test("a failed blur save blocks internal chapter navigation and browser unload without discarding the title", () => {
  const metadataKey = book.offlineBookMetadataKey("local");
  const prior = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "原有合成标题" });
  const harness = createWorkspaceHarness({ [metadataKey]: prior });
  harness.render();
  let tree = harness.render();
  const input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  input.props.onChange({ target: { value: "尚未持久化的合成标题" } });
  tree = harness.render();
  const edited = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  const originalSetItem = harness.localStorage.setItem;
  harness.localStorage.setItem = () => { throw new Error("synthetic storage unavailable"); };
  edited.props.onBlur();
  tree = harness.render();
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "尚未持久化的合成标题");
  assert.equal(harness.localStorage.getItem(metadataKey), prior);
  const chapterLink = harness.find(tree, (node) => node.type === "a" && /chapter=2$/.test(node.props.href));
  const anchor = { href: new URL(chapterLink.props.href, harness.window.location.href).href, target: "", hasAttribute() { return false; } };
  const click = {
    defaultPrevented: false,
    button: 0,
    target: new harness.TestElement(anchor),
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() {},
  };
  harness.dispatchDocument("click", click);
  assert.equal(click.defaultPrevented, true, "failed title persistence must keep the current chapter open");
  const beforeUnload = { preventDefaultCalled: false, preventDefault() { this.preventDefaultCalled = true; }, returnValue: undefined };
  harness.dispatchWindow("beforeunload", beforeUnload);
  assert.equal(beforeUnload.preventDefaultCalled, true, "dirty local book titles must warn before browser unload");
  assert.equal(harness.localStorage.getItem(metadataKey), prior);
  harness.localStorage.setItem = originalSetItem;
  harness.cleanup();
});

test("a changed metadata baseline blocks blur overwrite and preserves both the external value and local edit", () => {
  const metadataKey = book.offlineBookMetadataKey("local");
  const original = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "初始合成标题" });
  const external = JSON.stringify({ schema_version: "offline-book-metadata.v1", title: "另一标签页已保存标题" });
  const harness = createWorkspaceHarness({ [metadataKey]: original });
  harness.render();
  let tree = harness.render();
  harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.onChange({ target: { value: "当前标签页草稿" } });
  tree = harness.render();
  harness.localStorage.setItem(metadataKey, external);
  tree = harness.render();
  const input = harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名");
  assert.equal(input.props.value, "当前标签页草稿");
  input.props.onBlur();
  tree = harness.render();
  assert.equal(harness.localStorage.getItem(metadataKey), external, "stale title baseline must never overwrite the other tab");
  assert.equal(harness.find(tree, (node) => node.type === "input" && node.props["aria-label"] === "整书书名").props.value, "当前标签页草稿");
  assert.ok(harness.collect(tree, (node) => node.props?.role === "alert").some((node) => /其他标签页|冲突/.test(harness.text(node))));
  harness.cleanup();
});
