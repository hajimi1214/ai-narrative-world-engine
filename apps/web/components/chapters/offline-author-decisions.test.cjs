const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const componentPath = path.join(__dirname, "offline-author-decisions.tsx");
const componentSource = fs.readFileSync(componentPath, "utf8");
const issueIds = ["C-01", "C-02", "C-03", "C-04", "C-05"];
const resolutions = ["UNDECIDED", "DEFER", "KEEP", "REPLACE_CHAPTER"];
const sourceBytes = new Uint8Array([0x73, 0x79, 0x6e, 0x74, 0x68, 0x65, 0x74, 0x69, 0x63]);
const sourceHash = "a".repeat(64);
const sentinel = "SYNTHETIC_PRIVATE_AUTHOR_NOTE_NOT_A_REAL_SOURCE";
const indexRows = Array.from({ length: 12 }, (_, index) => ({ chapter_number: index + 1, body_sha256: `${index.toString(16).padStart(2, "0")}`.repeat(32) }));
const decisionRows = issueIds.map((issue_id) => ({ issue_id, resolution: "UNDECIDED", chapter_number: null, expected_body_sha256: null, replacement_file: null, author_note: "" }));

function file(name, value) {
  const bytes = Buffer.from(value, "utf8");
  return { name, size: bytes.byteLength, async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
}

function binaryFile(name, value) {
  const bytes = Buffer.from(value);
  return { name, size: bytes.byteLength, async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createComponentHarness({ savedDrafts = new Map(), saveMode = "success", saveGate = null, exportGate = null } = {}) {
  const hookSlots = [];
  let hookIndex = 0;
  let component;
  let tree;
  let effectCleanup = null;
  let saveCalls = 0;
  let exportCalls = 0;
  const downloads = [];
  const objectUrls = new Map();
  const windowListeners = new Map();
  const documentListeners = new Map();
  const fileInputs = new Map();
  const messages = [];
  const exportedBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]);
  let exportedDraft = null;
  let fileInputClicks = 0;

  const mocks = {
    authorDecisionIssueIds: issueIds,
    authorDecisionResolutions: resolutions,
    authorDecisionBackupMaxBytes: 82 * 1024 * 1024,
    authorDecisionJsonMaxBytes: 1024 * 1024,
    authorDecisionReplacementMaxBytes: 16 * 1024 * 1024,
    loadOfflineAuthorDecisionSourceHash: async () => sourceHash,
    async loadOfflineAuthorDecisionDraft(hash) { return savedDrafts.has(hash) ? structuredClone(savedDrafts.get(hash)) : null; },
    createOfflineAuthorDecisionDraft(hash, decisionsJson, sourceIndexJson) {
      const decisions = JSON.parse(decisionsJson);
      const source_index = JSON.parse(sourceIndexJson);
      if (decisions.source_archive_sha256 !== hash) throw new Error("mismatch");
      return { schema_version: "offline-author-decision-draft.v1", source_archive_sha256: hash, decisions: decisions.decisions, source_index, replacements: {}, updated_at: new Date().toISOString() };
    },
    validateOfflineAuthorDecisionDraft(value) { return structuredClone(value); },
    async saveOfflineAuthorDecisionDraft(value) {
      saveCalls += 1;
      if (saveGate) await saveGate.promise;
      if (saveMode === "fail") throw new Error(sentinel);
      savedDrafts.set(value.source_archive_sha256, structuredClone(value));
      return value;
    },
    async createOfflineAuthorDecisionWorkspaceZip(value) {
      exportCalls += 1;
      exportedDraft = structuredClone(value);
      if (exportGate) await exportGate.promise;
      return new Uint8Array(exportedBytes);
    },
    serializeOfflineAuthorDecisionBackup(value) {
      return JSON.stringify({
        schema_version: "offline-author-decision-backup.v1",
        source_archive_sha256: value.source_archive_sha256,
        draft: structuredClone(value),
        literary_quality_status: "NOT_ASSESSED",
        quality_approval: "NOT_GRANTED",
      });
    },
    parseOfflineAuthorDecisionBackup(raw, hash) {
      const backup = JSON.parse(raw);
      if (backup.schema_version !== "offline-author-decision-backup.v1"
        || backup.source_archive_sha256 !== hash
        || backup.draft.source_archive_sha256 !== hash
        || backup.literary_quality_status !== "NOT_ASSESSED"
        || backup.quality_approval !== "NOT_GRANTED") throw new Error("invalid backup");
      return structuredClone(backup.draft);
    },
    parseOfflineAuthorDecisionWorkspaceZip(bytes, hash) {
      if (hash !== sourceHash || Buffer.from(bytes).toString("hex") !== Buffer.from(exportedBytes).toString("hex")) throw new Error("invalid archive");
      const draft = savedDrafts.get(hash);
      if (!draft) throw new Error("missing saved draft");
      return structuredClone(draft);
    },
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
    if (hookSlots[`effect-${index}`]) return;
    hookSlots[`effect-${index}`] = true;
    effectCleanup = create();
  }
  const jsx = (type, props) => typeof type === "function" ? type(props || {}) : ({ type, props: props || {} });
  const window = {
    location: { href: "http://offline.test/offline-writing", origin: "http://offline.test" },
    addEventListener(name, callback) { windowListeners.set(name, callback); },
    removeEventListener(name, callback) { if (windowListeners.get(name) === callback) windowListeners.delete(name); },
    confirm() { return true; },
    setTimeout(callback, delay) { return { callback, delay }; },
  };
  const document = {
    addEventListener(name, callback) { documentListeners.set(name, callback); },
    removeEventListener(name, callback) { if (documentListeners.get(name) === callback) documentListeners.delete(name); },
    body: { appendChild() {} },
    createElement(name) {
      assert.equal(name, "a");
      return {
        href: "",
        download: "",
        click() { downloads.push({ href: this.href, filename: this.download, blob: objectUrls.get(this.href) }); },
        remove() {},
      };
    },
  };
  class TestBlob {
    constructor(parts, options) {
      this.type = options.type;
      this.bytes = Buffer.concat(parts.map((part) => ArrayBuffer.isView(part)
        ? Buffer.from(part.buffer, part.byteOffset, part.byteLength)
        : Buffer.from(part)));
    }
    async arrayBuffer() { return this.bytes.buffer.slice(this.bytes.byteOffset, this.bytes.byteOffset + this.bytes.byteLength); }
    async text() { return this.bytes.toString("utf8"); }
  }
  class TestURL extends URL {}
  TestURL.createObjectURL = (blob) => { const url = `blob:offline-${objectUrls.size + 1}`; objectUrls.set(url, blob); return url; };
  TestURL.revokeObjectURL = (url) => { objectUrls.delete(url); };
  class TestElement {
    constructor(anchor = null) { this.anchor = anchor; }
    closest(selector) { return selector === "a[href]" ? this.anchor : null; }
  }
  const icons = { Download() {}, FileUp() {}, Save() {} };
  const exports = {};
  const compiled = ts.transpileModule(componentSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: componentPath,
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      if (name === "react") return { useEffect, useRef, useState };
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "lucide-react") return icons;
      if (name === "../ui/primitives") return { SectionCard: "SectionCard" };
      if (name === "../../app/offline-author-decisions") return mocks;
      throw new Error(`unexpected dependency ${name}`);
    },
    window,
    document,
    Blob: TestBlob,
    URL: TestURL,
    Element: TestElement,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    Date,
    Error,
    Promise,
    Symbol,
    Set,
    Map,
    RegExp,
  });
  component = exports.OfflineAuthorDecisions;

  function walk(node, callback) {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, callback));
    if (!node || typeof node !== "object") return;
    callback(node);
    walk(node.props?.children, callback);
  }
  function find(node, predicate) {
    let result = null;
    walk(node, (candidate) => { if (!result && predicate(candidate)) result = candidate; });
    return result;
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node && typeof node === "object") return text(node.props?.children);
    return typeof node === "string" || typeof node === "number" ? String(node) : "";
  }
  function render() {
    hookIndex = 0;
    tree = component();
    walk(tree, (node) => {
      const label = node.props?.["aria-label"];
      if (!label || node.type !== "input" || node.props.type !== "file") return;
      const ref = node.props.ref;
      if (!ref || !ref.current) {
        const input = { files: [], _value: "", get value() { return this._value; }, set value(value) { this._value = value; if (value === "") this.files = []; }, click() { fileInputClicks += 1; } };
        if (ref) ref.current = input;
        fileInputs.set(label, input);
      }
    });
    return tree;
  }
  function button(label) {
    return find(tree, (node) => node.type === "button" && text(node).includes(label));
  }
  function setFile(label, selectedFile) {
    const input = fileInputs.get(label);
    assert.ok(input, `file input exists: ${label}`);
    input.files = [selectedFile];
  }
  function setTextInput(label, value) {
    const input = find(tree, (node) => (node.type === "textarea" || node.type === "input") && node.props?.["aria-label"] === label);
    assert.ok(input, `text field exists: ${label}`);
    input.props.onChange({ target: { value } });
    render();
  }
  function select(label, value) {
    const input = find(tree, (node) => node.type === "select" && node.props?.["aria-label"] === label);
    assert.ok(input, `select exists: ${label}`);
    input.props.onChange({ target: { value } });
    render();
  }
  return {
    render,
    button,
    find,
    text,
    walk,
    setFile,
    setTextInput,
    select,
    fileInputs,
    downloads,
    objectUrls,
    mocks,
    messages,
    savedDrafts,
    get tree() { return tree; },
    get saveCalls() { return saveCalls; },
    get exportCalls() { return exportCalls; },
    get exportedDraft() { return exportedDraft; },
    get fileInputClicks() { return fileInputClicks; },
    unmount() { effectCleanup?.(); },
    window,
    document,
  };
}

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

const decisionsFile = JSON.stringify({
  schema_version: "author-decisions.v1",
  source_archive_sha256: sourceHash,
  decisions: decisionRows,
});
const indexFile = JSON.stringify(indexRows);

function loadFirstWorkspace(harness) {
  harness.setFile("选择来源 ZIP", file("synthetic-source.zip", "synthetic zip bytes"));
  harness.setFile("选择作者决定 JSON", file("author-decisions.json", decisionsFile));
  harness.setFile("选择来源章节哈希索引", file("source-index.json", indexFile));
  const load = harness.button("载入并恢复此来源工作区");
  assert.ok(load);
  load.props.onClick();
  return flush();
}

test("the integrated workbench exposes all five undecided items and keeps quality unapproved", async () => {
  const harness = createComponentHarness();
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  for (const issueId of issueIds) {
    const select = harness.find(harness.tree, (node) => node.type === "select" && node.props["aria-label"] === `${issueId} 作者决定`);
    assert.ok(select);
    assert.equal(select.props.value, "UNDECIDED");
    assert.match(harness.text(select), /未决定 · 待作者处理/);
  }
  assert.match(harness.text(harness.tree), /NOT_ASSESSED/);
  assert.match(harness.text(harness.tree), /NOT_GRANTED/);
  assert.match(harness.text(harness.tree), /来源 ZIP 正文与索引哈希是否一致由 CLI apply 再次验证/);
  const importAction = harness.find(harness.tree, (node) => node.type === "button" && harness.text(node).includes("导入已导出的决定工作区"));
  assert.ok(importAction, "ZIP import has a keyboard-focusable button");
  assert.equal(importAction.props.type, "button");
  importAction.props.onClick();
  assert.equal(harness.fileInputClicks, 1, "the accessible button opens the file chooser");
  const importInput = harness.find(harness.tree, (node) => node.type === "input" && node.props["aria-label"] === "导入决定工作区或填写草稿备份");
  assert.ok(importInput);
  assert.match(importInput.props.accept, /\.zip/);
  assert.match(importInput.props.accept, /\.json/);
  harness.unmount();
});

test("the author form permits a partial replacement draft, disables chapter three and saves it locally", async () => {
  const harness = createComponentHarness();
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  harness.select("C-01 作者决定", "REPLACE_CHAPTER");
  const replacementSelect = harness.find(harness.tree, (node) => node.type === "select" && node.props["aria-label"] === "C-01 替换章节");
  assert.ok(replacementSelect);
  const frozen = harness.find(replacementSelect, (node) => node.type === "option" && node.props.value === 3);
  assert.equal(frozen.props.disabled, true);
  harness.select("C-01 替换章节", "4");
  harness.setTextInput("C-01 替换章节正文", "未完成的合成替换文本");
  harness.setTextInput("C-01 作者说明", "合成判断和证据来源");
  assert.match(harness.text(harness.tree), /有未保存修改/);

  const save = harness.button("保存作者决定到本机");
  save.props.onClick();
  await flush();
  harness.render();
  assert.equal(harness.saveCalls, 1);
  assert.equal(harness.savedDrafts.get(sourceHash).replacements["C-01"], "未完成的合成替换文本");
  assert.equal(harness.savedDrafts.get(sourceHash).decisions[0].chapter_number, 4);
  assert.match(harness.text(harness.tree), /已保存到本机浏览器/);
  harness.unmount();
});

test("reopening the same source ZIP restores the IndexedDB draft and changing the source does not reuse it", async () => {
  const savedDrafts = new Map();
  const first = createComponentHarness({ savedDrafts });
  first.render();
  await loadFirstWorkspace(first);
  first.render();
  first.setTextInput("C-01 作者说明", "synthetic saved author note");
  first.button("保存作者决定到本机").props.onClick();
  await flush();
  first.unmount();

  const reopened = createComponentHarness({ savedDrafts });
  reopened.render();
  reopened.setFile("选择来源 ZIP", file("same-source.zip", "same source archive"));
  reopened.button("载入并恢复此来源工作区").props.onClick();
  await flush();
  reopened.render();
  assert.match(reopened.text(reopened.tree), /按来源 ZIP 哈希恢复此前保存/);
  assert.equal(reopened.find(reopened.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "synthetic saved author note");
  reopened.unmount();

  const otherHash = "b".repeat(64);
  const different = createComponentHarness({ savedDrafts });
  different.mocks.loadOfflineAuthorDecisionSourceHash = async () => otherHash;
  different.render();
  different.setFile("选择来源 ZIP", file("other-source.zip", "different source archive"));
  different.setFile("选择作者决定 JSON", file("author-decisions.json", JSON.stringify({ ...JSON.parse(decisionsFile), source_archive_sha256: otherHash })));
  different.setFile("选择来源章节哈希索引", file("source-index.json", indexFile));
  different.button("载入并恢复此来源工作区").props.onClick();
  await flush();
  different.render();
  assert.equal(different.find(different.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "");
  assert.equal(different.savedDrafts.has(otherHash), false);
  different.unmount();
});

test("a failed local save keeps the current inputs and never reports them saved", async () => {
  const harness = createComponentHarness({ saveMode: "fail" });
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  harness.setTextInput("C-01 作者说明", sentinel);
  harness.button("保存作者决定到本机").props.onClick();
  await flush();
  harness.render();
  assert.match(harness.text(harness.tree), /本机保存失败/);
  assert.doesNotMatch(harness.text(harness.tree), new RegExp(sentinel));
  assert.equal(harness.find(harness.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, sentinel);
  assert.match(harness.text(harness.tree), /有未保存修改/);
  harness.unmount();
});

test("failed local save can be recovered through a JSON backup, explicit save and same-source reopen", async () => {
  const failed = createComponentHarness({ saveMode: "fail" });
  failed.render();
  await loadFirstWorkspace(failed);
  failed.render();
  failed.select("C-01 作者决定", "REPLACE_CHAPTER");
  failed.setTextInput("C-01 替换章节正文", "unfinished synthetic replacement body");
  failed.setTextInput("C-01 作者说明", "synthetic decision note");
  failed.button("保存作者决定到本机").props.onClick();
  await flush();
  failed.render();
  assert.match(failed.text(failed.tree), /本机保存失败/);
  assert.equal(failed.savedDrafts.has(sourceHash), false);

  const backupButton = failed.button("下载填写草稿 JSON");
  assert.equal(backupButton.props.disabled, false, "portable backup remains available after storage failure");
  backupButton.props.onClick();
  await flush();
  failed.render();
  assert.equal(failed.downloads.length, 1);
  assert.equal(failed.downloads[0].filename, "author-decision-draft.json");
  assert.equal(failed.downloads[0].blob.type, "application/json;charset=utf-8");
  const backupText = failed.downloads[0].blob.bytes.toString("utf8");
  const backup = JSON.parse(backupText);
  assert.equal(backup.draft.replacements["C-01"], "unfinished synthetic replacement body");
  assert.equal(backup.draft.decisions[0].author_note, "synthetic decision note");
  assert.equal(failed.saveCalls, 1, "downloading the backup does not retry IndexedDB");
  assert.equal(failed.savedDrafts.has(sourceHash), false, "downloading the backup does not claim a local save");
  assert.match(failed.text(failed.tree), /有未保存修改/);
  failed.unmount();

  const savedDrafts = new Map();
  const imported = createComponentHarness({ savedDrafts });
  imported.render();
  imported.setFile("选择来源 ZIP", file("synthetic-source.zip", "synthetic source bytes"));
  imported.setFile("导入决定工作区或填写草稿备份", file("author-decision-draft.json", backupText));
  imported.find(imported.tree, (node) => node.type === "input" && node.props["aria-label"] === "导入决定工作区或填写草稿备份").props.onChange();
  await flush();
  imported.render();
  assert.match(imported.text(imported.tree), /填写草稿 JSON 已恢复/);
  assert.match(imported.text(imported.tree), /有未保存修改/);
  assert.equal(imported.find(imported.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 替换章节正文").props.value, "unfinished synthetic replacement body");
  assert.equal(imported.find(imported.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "synthetic decision note");
  assert.equal(savedDrafts.has(sourceHash), false, "import requires an explicit save");
  imported.button("保存作者决定到本机").props.onClick();
  await flush();
  assert.equal(savedDrafts.get(sourceHash).replacements["C-01"], "unfinished synthetic replacement body");
  assert.equal(savedDrafts.get(sourceHash).decisions[0].author_note, "synthetic decision note");
  imported.unmount();

  const reopened = createComponentHarness({ savedDrafts });
  reopened.render();
  reopened.setFile("选择来源 ZIP", file("synthetic-source.zip", "synthetic source bytes"));
  reopened.button("载入并恢复此来源工作区").props.onClick();
  await flush();
  reopened.render();
  assert.match(reopened.text(reopened.tree), /按来源 ZIP 哈希恢复此前保存/);
  assert.equal(reopened.find(reopened.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 替换章节正文").props.value, "unfinished synthetic replacement body");
  assert.equal(reopened.find(reopened.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "synthetic decision note");
  reopened.unmount();
});

test("save is single-flight, mutually exclusive with export, and pending controls are disabled", async () => {
  const gate = deferred();
  const harness = createComponentHarness({ saveGate: gate });
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  harness.setTextInput("C-01 作者说明", "synthetic note");
  const save = harness.button("保存作者决定到本机");
  save.props.onClick();
  save.props.onClick();
  assert.equal(harness.saveCalls, 1);
  harness.render();
  assert.equal(harness.button("正在保存本机草稿…").props.disabled, true);
  assert.equal(harness.button("下载填写草稿 JSON").props.disabled, true);
  assert.equal(harness.button("导出 CLI 决定工作区 ZIP").props.disabled, true);
  for (const label of ["选择来源 ZIP", "选择作者决定 JSON", "选择来源章节哈希索引", "导入决定工作区或填写草稿备份"]) {
    assert.equal(harness.find(harness.tree, (node) => node.type === "input" && node.props["aria-label"] === label).props.disabled, true);
  }
  gate.resolve();
  await flush();
  harness.render();
  assert.match(harness.text(harness.tree), /已保存到本机浏览器/);
  harness.unmount();
});

test("unsaved text is not exported and a saved draft downloads a portable ZIP", async () => {
  const exportGate = deferred();
  const harness = createComponentHarness({ exportGate });
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  let exportButton = harness.button("导出 CLI 决定工作区 ZIP");
  assert.equal(exportButton.props.disabled, true, "a newly loaded, not-yet-saved form cannot export");
  harness.button("保存作者决定到本机").props.onClick();
  await flush();
  harness.render();
  exportButton = harness.button("导出 CLI 决定工作区 ZIP");
  assert.equal(exportButton.props.disabled, false);
  harness.setTextInput("C-01 作者说明", "unsaved local value");
  exportButton = harness.button("导出 CLI 决定工作区 ZIP");
  assert.equal(exportButton.props.disabled, true);
  const draftBackupButton = harness.button("下载填写草稿 JSON");
  assert.equal(draftBackupButton.props.disabled, false, "a draft backup can include unsaved input");
  draftBackupButton.props.onClick();
  await flush();
  harness.render();
  assert.equal(harness.downloads.length, 1);
  assert.equal(harness.downloads[0].filename, "author-decision-draft.json");
  assert.equal(harness.exportCalls, 0, "a JSON backup does not invoke the strict CLI ZIP exporter");
  assert.equal(harness.savedDrafts.get(sourceHash).decisions[0].author_note, "", "backup does not mutate the last saved IndexedDB value");
  assert.equal(JSON.parse(harness.downloads[0].blob.bytes.toString("utf8")).draft.decisions[0].author_note, "unsaved local value");
  assert.match(harness.text(harness.tree), /有未保存修改/);
  exportButton = harness.button("导出 CLI 决定工作区 ZIP");
  assert.equal(exportButton.props.disabled, true, "the CLI ZIP retains its saved-workspace gate");
  exportButton.props.onClick();
  await flush();
  assert.equal(harness.exportCalls, 0);
  assert.match(harness.text(harness.tree), /有未保存修改/);

  harness.button("保存作者决定到本机").props.onClick();
  await flush();
  harness.render();
  harness.button("导出 CLI 决定工作区 ZIP").props.onClick();
  await Promise.resolve();
  assert.equal(harness.exportCalls, 1);
  harness.render();
  assert.equal(harness.button("导出 CLI 决定工作区 ZIP").props.disabled, true);
  assert.equal(harness.button("保存作者决定到本机").props.disabled, true);
  exportGate.resolve();
  await flush();
  harness.render();
  assert.equal(harness.downloads.length, 2);
  assert.equal(harness.downloads[1].filename, "author-decision-workspace.zip");
  assert.equal(harness.downloads[1].blob.type, "application/zip");
  assert.deepEqual(Array.from(harness.downloads[1].blob.bytes), Array.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]));
  assert.equal(harness.exportedDraft.decisions[0].author_note, "unsaved local value");
  assert.match(harness.text(harness.tree), /已导出 CLI 工作区 ZIP/);
  harness.unmount();
});

test("workspace import refuses a different source and leaves the current draft untouched", async () => {
  const harness = createComponentHarness();
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  harness.setTextInput("C-01 作者说明", "keep this synthetic input");
  harness.setFile("导入决定工作区或填写草稿备份", file("workspace.zip", "synthetic invalid ZIP"));
  const input = harness.find(harness.tree, (node) => node.type === "input" && node.props["aria-label"] === "导入决定工作区或填写草稿备份");
  input.props.onChange();
  await flush();
  harness.render();
  assert.match(harness.text(harness.tree), /导入失败/);
  assert.equal(harness.find(harness.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "keep this synthetic input");
  harness.unmount();
});

test("a JSON backup for a different source cannot replace the current workspace", async () => {
  const harness = createComponentHarness();
  harness.render();
  await loadFirstWorkspace(harness);
  harness.render();
  harness.setTextInput("C-01 作者说明", "keep this current synthetic value");
  const otherHash = "b".repeat(64);
  const otherDraft = {
    schema_version: "offline-author-decision-draft.v1",
    source_archive_sha256: otherHash,
    decisions: decisionRows.map((row, index) => ({ ...row, author_note: index === 0 ? "different source note" : "" })),
    source_index: indexRows,
    replacements: {},
    updated_at: new Date().toISOString(),
  };
  const backup = JSON.stringify({
    schema_version: "offline-author-decision-backup.v1",
    source_archive_sha256: otherHash,
    draft: otherDraft,
    literary_quality_status: "NOT_ASSESSED",
    quality_approval: "NOT_GRANTED",
  });
  harness.mocks.loadOfflineAuthorDecisionSourceHash = async () => sourceHash;
  harness.setFile("选择来源 ZIP", file("current-source.zip", "current source bytes"));
  harness.setFile("导入决定工作区或填写草稿备份", file("wrong-source.json", backup));
  harness.find(harness.tree, (node) => node.type === "input" && node.props["aria-label"] === "导入决定工作区或填写草稿备份").props.onChange();
  await flush();
  harness.render();
  assert.match(harness.text(harness.tree), /导入失败/);
  assert.equal(harness.find(harness.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "keep this current synthetic value");
  assert.match(harness.text(harness.tree), /有未保存修改/);
  harness.unmount();
});

test("a portable workspace ZIP can be imported with only its matching source ZIP", async () => {
  const portableDraft = {
    schema_version: "offline-author-decision-draft.v1",
    source_archive_sha256: sourceHash,
    decisions: decisionRows.map((row, index) => ({ ...row, author_note: index === 0 ? "portable synthetic note" : "" })),
    source_index: indexRows,
    replacements: {},
    updated_at: new Date().toISOString(),
  };
  const savedDrafts = new Map([[sourceHash, portableDraft]]);
  const harness = createComponentHarness({ savedDrafts });
  harness.render();
  harness.setFile("选择来源 ZIP", file("synthetic-source.zip", "synthetic source"));
  harness.setFile("导入决定工作区或填写草稿备份", binaryFile("author-decision-workspace.zip", [0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]));
  const input = harness.find(harness.tree, (node) => node.type === "input" && node.props["aria-label"] === "导入决定工作区或填写草稿备份");
  assert.ok(input);
  input.props.onChange();
  await flush();
  harness.render();
  assert.match(harness.text(harness.tree), /CLI 决定工作区 ZIP 已读入当前页面/);
  assert.equal(harness.find(harness.tree, (node) => node.type === "textarea" && node.props["aria-label"] === "C-01 作者说明").props.value, "portable synthetic note");
  assert.match(harness.text(harness.tree), /有未保存修改/);
  harness.unmount();
});
