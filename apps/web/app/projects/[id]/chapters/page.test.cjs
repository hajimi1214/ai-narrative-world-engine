const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["lengthProgressPercent", "editorLengthProgress", "adjacentChapterNumbers", "canStartManualChapterEdit", "decodeChapterTextFile", "stableTaskJson", "formatTaskItems", "formatChapterTaskBrief"].includes(statement.name?.text));
assert.equal(declarations.length, 8, "shared chapter calculations, navigation, TXT validation, and task-brief formatting should stay available");
const importSizeConstant = sourceFile.statements.find((statement) => ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => declaration.name.getText(sourceFile) === "MAX_CHAPTER_IMPORT_BYTES"));
assert.ok(importSizeConstant, "the TXT input size cap should stay explicit");
const compiled = ts.transpileModule(`${importSizeConstant.getText(sourceFile)}\n${declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n")}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper, TextDecoder });

let canImportEditInitializer;
const findCanImportEdit = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "canImportEdit") {
    canImportEditInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findCanImportEdit);
};
findCanImportEdit(sourceFile);
assert.ok(canImportEditInitializer, "the chapter editor should calculate TXT import eligibility");
const canImportEditCompiled = ts.transpileModule(`exports.canImportEdit = (state) => { const { editing, restoringVersion, isCurrentDraft, editBase, draft, row, planChapter, chapterId } = state; return ${canImportEditInitializer.getText(sourceFile)}; };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const canImportEditHelper = {};
vm.runInNewContext(canImportEditCompiled, { exports: canImportEditHelper, canStartManualChapterEdit: helper.canStartManualChapterEdit });

const chapterFilterSource = fs.readFileSync(path.join(__dirname, "../../../chapter-list-filter.ts"), "utf8");
const chapterFilterCompiled = ts.transpileModule(chapterFilterSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const chapterFilterHelper = {};
vm.runInNewContext(chapterFilterCompiled, { exports: chapterFilterHelper });
let filteredChaptersCallback;
const findFilteredChapters = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "filteredChapters"
    && node.initializer && ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)
    && node.initializer.expression.text === "useMemo") {
    filteredChaptersCallback = node.initializer.arguments[0];
  }
  ts.forEachChild(node, findFilteredChapters);
};
findFilteredChapters(sourceFile);
assert.ok(filteredChaptersCallback, "chapter-list filtering should stay testable as the production memo callback");
const filteredChaptersCompiled = ts.transpileModule(`exports.filterChapters = (${filteredChaptersCallback.getText(sourceFile)})();`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
function filterChapters(chapters, query = "", missingOnly = false) {
  const result = {};
  vm.runInNewContext(filteredChaptersCompiled, {
    exports: result,
    filterChapterList: chapterFilterHelper.filterChapterList,
    evaluation: { chapters },
    chapterFilter: query,
    onlyMissingProse: missingOnly,
  });
  return result.filterChapters;
}

let downloadEditInitializer;
const findDownloadEdit = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "downloadEdit") {
    downloadEditInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findDownloadEdit);
};
findDownloadEdit(sourceFile);
assert.ok(downloadEditInitializer, "the chapter editor should expose its local download handler");
const downloadCompiled = ts.transpileModule(`exports.downloadEdit = ${downloadEditInitializer.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

let downloadDraftComparisonInitializer;
const findDownloadDraftComparison = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "downloadDraftComparison") {
    downloadDraftComparisonInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findDownloadDraftComparison);
};
findDownloadDraftComparison(sourceFile);
assert.ok(downloadDraftComparisonInitializer, "the chapter editor should expose its local draft comparison download handler");
const downloadDraftComparisonCompiled = ts.transpileModule(`exports.downloadDraftComparison = ${downloadDraftComparisonInitializer.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const draftDiffSource = fs.readFileSync(path.join(__dirname, "../../../draft-diff.ts"), "utf8");
const draftDiffCompiled = ts.transpileModule(draftDiffSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const draftDiffHelper = {};
vm.runInNewContext(draftDiffCompiled, { exports: draftDiffHelper, Uint32Array });

test("editing counts match Writer CJK characters and contiguous alphanumeric runs", () => {
  const result = helper.editorLengthProgress("潮汐，回声！ A12 test_42\n㐀豈 🌊", 20);
  assert.equal(result.wordCount, 9);
  assert.equal(result.percent, 45);
  assert.equal(helper.editorLengthProgress(" \n，。🌊", 20).wordCount, 0);
});

test("manual authoring opens only for a planned chapter row without a current draft", () => {
  assert.equal(helper.canStartManualChapterEdit(true, "chapter-1", null), true);
  assert.equal(helper.canStartManualChapterEdit(false, "chapter-1", null), false, "unplanned rows stay unavailable");
  assert.equal(helper.canStartManualChapterEdit(true, null, null), false, "a persisted chapter row is required");
  assert.equal(helper.canStartManualChapterEdit(true, "chapter-1", undefined), false, "an unknown current-draft field fails closed");
  assert.equal(helper.canStartManualChapterEdit(true, "chapter-1", "draft-1"), false, "existing current drafts use the existing edit action");

  const manualEdit = source.slice(source.indexOf("const beginManualEdit = () => {"), source.indexOf("const restoreVersion = () => {"));
  assert.match(manualEdit, /canStartManualChapterEdit\(Boolean\(planChapter\), chapterId, row\?\.chapter\?\.current_writer_draft_id\)/);
  assert.match(manualEdit, /setEditContent\(""\)/);
  assert.match(manualEdit, /setEditBase\(\{ draftId: null, currentId: null/);
  assert.match(source, /base_draft_id: editBase\.draftId, expected_current_draft_id: editBase\.currentId/);
  assert.match(source, /canStartManualChapterEdit\(Boolean\(planChapter\), chapterId, row\?\.chapter\?\.current_writer_draft_id\) && <button className="secondary" onClick=\{beginManualEdit\}[^\n]*>开始手写正文<\/button>/);
  assert.match(source, /editBase\?\.draftId === null \? Boolean\(editContent\.trim\(\)\)/, "a blank new editor starts clean and becomes dirty after prose is entered");
});

test("chapter task brief formats Chinese fields and event objects without leaking undefined", () => {
  const brief = helper.formatChapterTaskBrief({
    number: 9,
    title: "北向信号",
    objective: "核对北向信号的原始来源",
    conflict: "母亲愿意解释节奏，却不肯公开姓名",
    start_state: { signal: "来源未知" },
    end_state: { signal: "物理记录已核，身份仍未知" },
    must_events: [{ id: "signal-check", description: "林遥完成原始记录核对" }],
    forbidden_events: [{ id: "no-reveal", description: "不得公开幸存者姓名" }],
    allowed_reveals: ["纸带时间码可确认"],
    foreshadow_create: [{ ref: "tide-echo", description: "留下北向短波痕迹" }],
    foreshadow_payoff: [{ ref: "old-register", description: "回收旧名册线索" }],
    target_words: 3200,
  });

  for (const text of ["第 9 章", "北向信号", "核对北向信号的原始来源", "母亲愿意解释节奏", "来源未知", "物理记录已核", "林遥完成原始记录核对", "不得公开幸存者姓名", "纸带时间码可确认", "留下北向短波痕迹", "回收旧名册线索", "3200"]) {
    assert.ok(brief.includes(text), `task brief should include ${text}`);
  }
  assert.doesNotMatch(brief, /undefined|null/);
});

test("chapter task brief accepts missing optional fields and arrays", () => {
  const brief = helper.formatChapterTaskBrief({ number: 10, title: "低潮窗", objective: "守住撤离窗口", target_words: 0 });
  assert.ok(brief.includes("第 10 章"));
  assert.ok(brief.includes("低潮窗"));
  assert.ok(brief.includes("守住撤离窗口"));
  assert.ok(brief.includes("目标字数：0"), "a zero target should remain explicit rather than being treated as absent");
  assert.doesNotMatch(brief, /undefined|null/);
});

test("copy chapter task brief uses the planned task, is a non-submit button, and reports success or failure", async () => {
  assert.match(source, /<button type="button"[^>]*onClick=\{\(\) => void copyChapterTaskBrief\(\)\}[^>]*>[^\n]*复制任务提纲/);
  assert.match(source, /formatChapterTaskBrief\(planChapter\)/, "copying should use the currently loaded plan task, including when there is no Chapter row");

  let copyHandlerInitializer;
  const findCopyHandler = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "copyChapterTaskBrief") {
      copyHandlerInitializer = node.initializer;
      return;
    }
    ts.forEachChild(node, findCopyHandler);
  };
  findCopyHandler(sourceFile);
  assert.ok(copyHandlerInitializer, "the task-brief copy handler should exist");
  const copyHandlerCompiled = ts.transpileModule(`exports.copy = async (planChapter, formatChapterTaskBrief, navigator, setTaskBriefStatus, setTaskBriefError, setCopyingTaskBrief) => (${copyHandlerInitializer.getText(sourceFile)})();`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runCopy = async (writeText) => {
    const events = [];
    const compiled = {};
    vm.runInNewContext(copyHandlerCompiled, { exports: compiled });
    const task = { number: 9, title: "北向信号" };
    await compiled.copy(task, (value) => `brief:${value.title}`, { clipboard: { writeText } },
      (value) => events.push(["message", value]), (value) => events.push(["error", value]), (value) => events.push(["busy", value]));
    return events;
  };

  const success = await runCopy(async (text) => { assert.equal(text, "brief:北向信号"); });
  assert.deepEqual(success, [
    ["error", ""], ["message", ""], ["busy", true],
    ["message", "任务提纲已复制，可粘贴到本地写作工具。"], ["busy", false],
  ], "successful copy should clear old feedback and announce the completed copy");
  const failure = await runCopy(async () => { throw new Error("clipboard unavailable"); });
  assert.deepEqual(failure, [
    ["error", ""], ["message", ""], ["busy", true],
    ["error", "复制失败，请检查剪贴板权限后重试。"], ["busy", false],
  ], "clipboard failure should clear stale feedback, explain the failure, and clear busy state");
});

test("chapter TXT import accepts an explicitly empty manual first draft and a current-draft edit only", () => {
  const manualFirstDraft = {
    editing: true,
    restoringVersion: false,
    isCurrentDraft: false,
    editBase: { draftId: null, currentId: null, key: "author-1" },
    draft: null,
    row: { chapter: { id: "chapter-1", current_writer_draft_id: null } },
    planChapter: { id: "plan-1" },
    chapterId: "chapter-1",
  };
  const canImport = (overrides = {}) => canImportEditHelper.canImportEdit({ ...manualFirstDraft, ...overrides });

  assert.equal(canImport(), true, "a planned persisted chapter with an explicitly empty first draft can import TXT");
  assert.equal(canImport({ planChapter: null }), false, "unplanned chapters cannot import into a blank first draft");
  assert.equal(canImport({ chapterId: null }), false, "a persisted chapter record is required");
  assert.equal(canImport({ chapterId: undefined, row: { chapter: null } }), false, "a missing chapter record cannot import");
  assert.equal(canImport({ row: { chapter: { id: "chapter-1", current_writer_draft_id: undefined } } }), false, "unknown current-draft state fails closed");
  assert.equal(canImport({ row: { chapter: { id: "chapter-1", current_writer_draft_id: "draft-1" } } }), false, "an existing draft cannot use the blank first-draft path");
  assert.equal(canImport({ editBase: { draftId: undefined, currentId: null } }), false, "an unknown edit base cannot use the blank first-draft path");
  assert.equal(canImport({ editBase: { draftId: null, currentId: undefined } }), false, "an unknown base current-draft field fails closed");
  assert.equal(canImport({ editBase: null }), false, "an edit base is required before import");
  assert.equal(canImport({ editing: false }), false, "TXT import is unavailable outside the editor");
  assert.equal(canImport({ restoringVersion: true }), false, "historical restoration cannot import TXT");

  const currentDraftEdit = {
    isCurrentDraft: true,
    editBase: { draftId: "draft-1", currentId: "draft-1", key: "author-2" },
    draft: { id: "draft-1" },
    row: { chapter: { id: "chapter-1", current_writer_draft_id: "draft-1" } },
  };
  assert.equal(canImport(currentDraftEdit), true, "an edit based on the current saved draft keeps TXT import available");
  assert.equal(canImport({ ...currentDraftEdit, restoringVersion: true }), false, "historical restoration cannot use the existing-draft path");
});

test("delivery package note explains both formats are included regardless of format selection", () => {
  assert.match(source, /阶段七完整交付包始终同时包含 Markdown 和 TXT，格式选择不会改变 ZIP 内容/);
});

test("delivery package uses a fixed ZIP filename for its fixed dual-format contents", () => {
  assert.match(source, /anchor\.download = "小说-阶段七完整交付包\.zip"/);
});

test("delivery package failures can retry the GET download and clear stale errors", () => {
  assert.match(source, /const \[deliveryExportError, setDeliveryExportError\] = useState\(""\)/);
  const deliveryDownload = source.slice(source.indexOf("const downloadDeliveryPackage = async () => {"), source.indexOf("const downloadVersionHistory = async () => {"));
  assert.match(deliveryDownload, /^const downloadDeliveryPackage = async \(\) => \{\s*setDeliveryExportError\(""\)/);
  assert.match(deliveryDownload, /setDeliveryExportError\(typeof detail\?\.message === "string"[^\n]+\);/);
  assert.match(deliveryDownload, /catch \{ setDeliveryExportError\("阶段七完整交付包导出失败。请检查服务连接后重试。"\); \}/);
  assert.match(source, /\{deliveryExportError && <div className="error-state" role="alert"><span>\{deliveryExportError\}<\/span><button type="button" className="button secondary" onClick=\{\(\) => void downloadDeliveryPackage\(\)\} disabled=\{busy\}>重试下载<\/button><\/div>\}/);
  assert.ok(deliveryDownload.indexOf("setDeliveryExportError(\"\")") < deliveryDownload.indexOf("fetch(`${apiUrl}/projects/${params.id}/manuscript/delivery-package"), "a new download clears the previous failure before retrying the GET");
});

test("editing downloads the current editor text locally as a chapter-numbered UTF-8 text file", () => {
  const text = "潮汐回声\n未保存的编辑稿。🌊";
  const calls = { blobs: [], urls: [], appended: [], clicked: 0, removed: 0, timers: [] };
  class BlobStub {
    constructor(parts, options) { this.parts = parts; this.type = options.type; calls.blobs.push(this); }
  }
  const anchor = {
    href: "", download: "",
    click() { calls.clicked += 1; },
    remove() { calls.removed += 1; },
  };
  const downloadHelper = {};
  vm.runInNewContext(downloadCompiled, {
    exports: downloadHelper,
    editContent: text,
    row: { number: 7 },
    Blob: BlobStub,
    URL: {
      createObjectURL(blob) { calls.urls.push(blob); return "blob:chapter-edit"; },
      revokeObjectURL(url) { calls.revoked = url; },
    },
    document: {
      createElement(tag) { assert.equal(tag, "a"); return anchor; },
      body: { appendChild(value) { calls.appended.push(value); } },
    },
    window: { setTimeout(callback, delay) { calls.timers.push({ callback, delay }); } },
  });

  downloadHelper.downloadEdit();

  assert.equal(calls.blobs.length, 1);
  assert.equal(calls.blobs[0].parts[0], text);
  assert.equal(calls.blobs[0].type, "text/plain;charset=utf-8");
  assert.equal(calls.urls[0], calls.blobs[0]);
  assert.equal(anchor.href, "blob:chapter-edit");
  assert.equal(anchor.download, "第7章-编辑稿.txt");
  assert.deepEqual(calls.appended, [anchor]);
  assert.equal(calls.clicked, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.timers[0].delay, 1000);
  calls.timers[0].callback();
  assert.equal(calls.revoked, "blob:chapter-edit");
});

test("editor download is wired to the local handler without an API request", () => {
  assert.match(source, /const downloadEdit = \(\) => \{/);
  const handler = source.slice(source.indexOf("const downloadEdit = () => {"), source.indexOf("const downloadManuscript = async () => {"));
  assert.doesNotMatch(handler, /\b(?:api|fetch|run)\s*\(/);
  assert.match(source, /<button className="secondary" onClick=\{downloadEdit\} disabled=\{importingEdit\}><Download size=\{15\} \/>下载编辑稿 TXT<\/button>/);
});

test("historical draft comparison downloads a marked UTF-8 diff locally and preserves blank lines", () => {
  const calls = { blobs: [], urls: [], appended: [], clicked: 0, removed: 0, timers: [] };
  class BlobStub {
    constructor(parts, options) { this.parts = parts; this.type = options.type; calls.blobs.push(this); }
  }
  const anchor = {
    href: "", download: "",
    click() { calls.clicked += 1; },
    remove() { calls.removed += 1; },
  };
  const downloadHelper = {};
  vm.runInNewContext(downloadDraftComparisonCompiled, {
    exports: downloadHelper,
    row: { number: 7 },
    draft: { version: 2, content: "开头\n旧句\n\n结尾" },
    compareCurrent: { version: 3, content: "开头\n新句\n\n结尾" },
    compareDraftLines: draftDiffHelper.compareDraftLines,
    Blob: BlobStub,
    URL: {
      createObjectURL(blob) { calls.urls.push(blob); return "blob:chapter-diff"; },
      revokeObjectURL(url) { calls.revoked = url; },
    },
    document: {
      createElement(tag) { assert.equal(tag, "a"); return anchor; },
      body: { appendChild(value) { calls.appended.push(value); } },
    },
    window: { setTimeout(callback, delay) { calls.timers.push({ callback, delay }); } },
  });

  downloadHelper.downloadDraftComparison();

  assert.equal(calls.blobs.length, 1);
  assert.equal(calls.blobs[0].type, "text/plain;charset=utf-8");
  assert.equal(Array.from(calls.blobs[0].parts).join(""), "第 7 章版本对比\n历史版本：v2\n当前工作稿：v3\n\n  开头\n- 旧句\n+ 新句\n  \n  结尾");
  assert.equal(calls.urls[0], calls.blobs[0]);
  assert.equal(anchor.href, "blob:chapter-diff");
  assert.equal(anchor.download, "第7章-版本对比.txt");
  assert.deepEqual(calls.appended, [anchor]);
  assert.equal(calls.clicked, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.timers[0].delay, 1000);
  calls.timers[0].callback();
  assert.equal(calls.revoked, "blob:chapter-diff");
});

test("draft comparison download stays local and is only rendered with comparable drafts", () => {
  assert.match(source, /const downloadDraftComparison = \(\) => \{/);
  const handler = source.slice(source.indexOf("const downloadDraftComparison = () => {"), source.indexOf("const importEdit = async"));
  assert.doesNotMatch(handler, /\b(?:api|fetch|run)\s*\(/);
  assert.match(source, /showDiff && draft && compareCurrent && <SectionCard[\s\S]*onClick=\{downloadDraftComparison\}[^\n]*>下载差异 TXT<\/button>/);
});

test("chapter editor Ctrl/Cmd+S saves only an eligible edit and preserves the button action", () => {
  let keyHandler;
  const visit = (node) => {
    if (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === "onKeyDown" && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      keyHandler = node.initializer.expression;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(keyHandler, "the chapter editor should expose a keyboard save handler");
  const keyHandlerCompiled = ts.transpileModule(`exports.handle = ${keyHandler.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const calls = [];
  const runtime = { exports: {}, busy: false, importingEdit: false, editContent: "正文", hasUnsavedChanges: true, restoringVersion: false, saveEdit: () => calls.push("save") };
  vm.runInNewContext(keyHandlerCompiled, runtime);
  const press = (overrides = {}) => runtime.exports.handle({ key: "s", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault: () => calls.push("prevent"), ...overrides });

  press({ ctrlKey: true });
  assert.deepEqual(calls, ["prevent", "save"], "Ctrl+S should prevent the browser save and persist a changed edit");
  calls.length = 0;
  press({ metaKey: true });
  assert.deepEqual(calls, ["prevent", "save"], "Cmd+S should persist a changed edit");
  for (const blocked of [
    { ctrlKey: true, shiftKey: true },
    { ctrlKey: true, altKey: true },
    { ctrlKey: true, key: "x" },
    { ctrlKey: true, editContent: "" },
    { ctrlKey: true, busy: true },
    { ctrlKey: true, importingEdit: true },
    { ctrlKey: true, hasUnsavedChanges: false, restoringVersion: false },
  ]) {
    calls.length = 0;
    Object.assign(runtime, blocked);
    press(blocked);
    const isShortcut = !blocked.shiftKey && !blocked.altKey && blocked.key !== "x";
    const canSave = !runtime.busy && !runtime.importingEdit && runtime.editContent.trim() && (runtime.hasUnsavedChanges || runtime.restoringVersion);
    assert.deepEqual(calls, isShortcut ? canSave ? ["prevent", "save"] : ["prevent"] : []);
    Object.assign(runtime, { busy: false, importingEdit: false, editContent: "正文", hasUnsavedChanges: true, restoringVersion: false });
  }
  calls.length = 0;
  Object.assign(runtime, { hasUnsavedChanges: false, restoringVersion: true });
  press({ ctrlKey: true });
  assert.deepEqual(calls, ["prevent", "save"], "a historical restore can be saved even without a normal dirty flag");
  assert.match(source, /<button onClick=\{\(\) => void saveEdit\(\)\} disabled=\{busy \|\| importingEdit \|\| !editContent\.trim\(\) \|\| \(!hasUnsavedChanges && !restoringVersion\)\}/, "the existing Save button should retain its eligibility guard");
});

test("chapter TXT import decodes valid UTF-8 while preserving line endings and removing a BOM", () => {
  const bytes = new TextEncoder().encode("\uFEFF第一行\r\n第二行\n");
  const content = helper.decodeChapterTextFile("chapter.txt", bytes.byteLength, bytes.buffer);
  assert.equal(content, "第一行\r\n第二行\n");
});

test("chapter TXT import rejects non-TXT, empty, oversized, and invalid UTF-8 files", () => {
  const valid = new TextEncoder().encode("正文");
  assert.throws(() => helper.decodeChapterTextFile("chapter.md", valid.byteLength, valid.buffer), /只能导入/);
  assert.throws(() => helper.decodeChapterTextFile("chapter.txt", 0, new ArrayBuffer(0)), /内容为空/);
  assert.throws(() => helper.decodeChapterTextFile("chapter.txt", 5 * 1024 * 1024 + 1, new ArrayBuffer(0)), /不能超过 5 MiB/);
  assert.throws(() => helper.decodeChapterTextFile("chapter.txt", 1, new Uint8Array([0xff]).buffer), /有效的 UTF-8/);
});

test("chapter TXT selection stages editor text locally and requires explicit save", () => {
  const start = source.indexOf("const importEdit = async (event: ChangeEvent<HTMLInputElement>) => {");
  const end = source.indexOf("const downloadManuscript = async () => {", start);
  assert.ok(start >= 0 && end > start, "the file selection handler should remain a bounded operation");
  const handler = source.slice(start, end);
  assert.match(handler, /if \(!file \|\| !canImportEdit \|\| !editBase \|\| !chapterId\) return;/);
  assert.match(handler, /hasUnsavedChanges && !window\.confirm\(/);
  assert.doesNotMatch(handler, /\b(?:api|fetch|run)\s*\(/);
  assert.ok(handler.indexOf("decodeChapterTextFile(") < handler.indexOf("setEditContent(content)"), "validate the local file before staging it in the editor");
  assert.match(handler, /setMessage\("本地 TXT 已载入编辑框；内容尚未保存/);
  assert.match(source, /const saveEdit = async \(\) => \{[\s\S]*await run\(`\/projects\/\$\{params\.id\}\/chapters\/\$\{chapterId\}\/writer\/edit`/);
});

test("chapter TXT import is hidden for historical restore drafts", () => {
  assert.match(source, /const canImportEdit = Boolean\(/);
  assert.match(source, /\{canImportEdit && <>[\s\S]*type="file" accept="\.txt,text\/plain" onChange=\{importEdit\}/);
  assert.match(source, /!canImportEdit \|\| !editBase/);
});

test("editing progress updates from content, handles empty text and caps over-target length", () => {
  assert.equal(helper.editorLengthProgress("", 3).percent, 0);
  assert.equal(helper.editorLengthProgress("潮", 3).percent, 33);
  const overTarget = helper.editorLengthProgress("潮汐回声", 3);
  assert.equal(overTarget.wordCount, 4);
  assert.equal(overTarget.percent, 100);
});

test("saved and editing word progress does not round up before reaching the target", () => {
  assert.equal(helper.lengthProgressPercent(2999, 3000), 99);
  assert.equal(helper.lengthProgressPercent(3000, 3000), 100);
  assert.equal(helper.lengthProgressPercent(3001, 3000), 100);
  assert.equal(helper.editorLengthProgress("潮".repeat(2999), 3000).percent, 99);
  assert.equal(helper.editorLengthProgress("潮".repeat(3000), 3000).percent, 100);
  assert.equal(helper.editorLengthProgress("潮".repeat(3001), 3000).percent, 100);
});

test("whole-book saved progress reuses the downward-rounded chapter target helper", () => {
  assert.match(source, /const bookLengthProgress = totalTargetWords !== null && totalSavedWords !== null\s*\?\s*lengthProgressPercent\(totalSavedWords, totalTargetWords\)\s*:\s*null;/);
});

test("a missing target retains the live count without inventing progress", () => {
  const result = helper.editorLengthProgress("潮汐回声", null);
  assert.equal(result.wordCount, 4);
  assert.equal(result.percent, null);
  assert.equal(helper.lengthProgressPercent(3000, null), null);
});

test("chapter navigation follows chapter number and disables at both ends", () => {
  const chapters = [{ number: 5 }, { number: 1 }, { number: 3 }];
  const first = helper.adjacentChapterNumbers(chapters, 1);
  assert.equal(first.previous, null);
  assert.equal(first.next, 3);
  const middle = helper.adjacentChapterNumbers(chapters, 3);
  assert.equal(middle.previous, 1);
  assert.equal(middle.next, 5);
  const last = helper.adjacentChapterNumbers(chapters, 5);
  assert.equal(last.previous, 3);
  assert.equal(last.next, null);
});

test("chapter navigation reuses guarded chapter selection and the full chapter list", () => {
  assert.match(source, /adjacentChapterNumbers\(evaluation\?\.chapters \|\| \[\], selectedNumber\)/);
  assert.match(source, /aria-label="上一章" onClick=\{\(\) => \{ if \(adjacentChapters\.previous !== null\) selectChapter\(adjacentChapters\.previous\); \}\} disabled=\{busy \|\| adjacentChapters\.previous === null\}/);
  assert.match(source, /aria-label="下一章" onClick=\{\(\) => \{ if \(adjacentChapters\.next !== null\) selectChapter\(adjacentChapters\.next\); \}\} disabled=\{busy \|\| adjacentChapters\.next === null\}/);
  assert.match(source, /const selectChapter = \(number: number, alreadyConfirmed = false\) => \{ if \(!alreadyConfirmed && !leaveEditor\(\)\) return;/);
  assert.match(source, /router\.replace\(`\/projects\/\$\{params\.id\}\/chapters\?chapter_number=\$\{number\}`/);
});

test("the next-workflow chapter can be opened directly without changing completion messaging", () => {
  const start = source.indexOf('<div className="chapter-next">');
  const end = source.indexOf('<div className={styles.bookLengthProgress}>', start);
  assert.ok(start >= 0 && end > start, "the next-chapter progress card should remain a bounded section");
  const nextCard = source.slice(start, end);
  assert.match(nextCard, /next\?\.task\?\.number\s*(?:&&|\?)\s*<button/, "the open action should only exist when a next task number is available");
  assert.match(nextCard, /onClick=\{\(\) => selectChapter\(next\.task\.number\)\}/, "opening the next task should reuse guarded chapter selection");
  assert.match(nextCard, /disabled=\{busy\}/, "the shortcut should be disabled while the workspace is busy");
  assert.match(nextCard, /打开第 \{next\.task\.number\} 章/, "the action should identify its destination chapter");
  assert.match(nextCard, /next\?\.status === "PLAN_COMPLETE" \? "规划已完成"/, "completed plans should keep their existing status message");
});

test("the default prose filter leaves the existing chapter search result unchanged", () => {
  const chapters = [
    { number: 1, title: "风暴将至", chapter: { id: "chapter-1" } },
    { number: 2, title: "潮汐回声", chapter: null },
  ];
  assert.equal(filterChapters(chapters), chapters, "with no active filters, the full list should be preserved");
  assert.deepEqual(Array.from(filterChapters(chapters, "风暴").map((item) => item.number)), [1], "existing text search still controls results when the new toggle is off");
});

test("the missing-prose filter includes absent and zero-word chapter records in order", () => {
  const chapters = [
    { number: 5, title: "已有正文但无草稿关联", chapter: { id: "chapter-5", word_count: 120 } },
    { number: 2, title: "待创作 A", chapter: null },
    { number: 9, title: "待创作 B" },
    { number: 1, title: "空正文记录", chapter: { id: "chapter-1", status: "DRAFT", word_count: 0, current_writer_draft_id: null } },
    { number: 4, title: "纯空白正文记录", chapter: { id: "chapter-4", status: "DRAFT", word_count: 0, current_writer_draft_id: "draft-4" } },
    { number: 7, title: "字数缺失", chapter: { id: "chapter-7", status: "DRAFT", current_writer_draft_id: null } },
    { number: 8, title: "无效字数", chapter: { id: "chapter-8", status: "DRAFT", word_count: "0", current_writer_draft_id: null } },
  ];
  assert.deepEqual(Array.from(filterChapters(chapters, "", true).map((item) => item.number)), [2, 9, 1, 4]);
});

test("the missing-prose filter combines with chapter search", () => {
  const chapters = [
    { number: 2, title: "潮汐观测", chapter: { id: "chapter-2", word_count: 120 } },
    { number: 12, title: "潮汐记录", chapter: null },
    { number: 3, title: "风暴预案", chapter: null },
    { number: 7, title: "潮汐空正文", chapter: { id: "chapter-7", word_count: 0, current_writer_draft_id: "draft-7" } },
  ];
  assert.deepEqual(Array.from(filterChapters(chapters, "潮汐", true).map((item) => item.number)), [12, 7]);
  assert.deepEqual(Array.from(filterChapters(chapters, "没有匹配", true).map((item) => item.number)), []);
});

test("the chapter list announces active filter counts, empty results, and a hidden selected chapter", () => {
  assert.match(source, /const chapterListFilterActive = Boolean\(chapterFilter\.trim\(\) \|\| onlyMissingProse\)/);
  assert.match(source, /\{chapterListFilterActive \? `\$\{filteredChapters\.length\} \/ \$\{evaluation\.chapters\.length\} 章`/);
  assert.match(source, /id="chapter-missing-prose" type="checkbox" checked=\{onlyMissingProse\}/);
  assert.match(source, /selectedNumber !== null && chapterListFilterActive && !filteredChapters\.some\(\(item\) => item\.number === selectedNumber\)/);
  assert.match(source, /没有尚无正文的章节。|没有符合筛选条件的章节。/);
  assert.match(source, /setChapterFilter\(""\); setOnlyMissingProse\(false\)/, "clear filter should reset both search and missing-prose selection");
});

test("page-level retry reloads the current chapter workspace instead of only dismissing the error", () => {
  assert.match(source, /\{error && <ErrorState message=\{error\} retry=\{\(\) => \{ setError\(""\); void load\(true\); \}\} \/>\}/);
  assert.match(source, /const load = async \(keepSelection = false\)/);
});

test("chapter findings distinguish a failed detail read from a successful empty assessment", () => {
  assert.match(source, /setQualityFindingsStatus\(assessmentId \? "loading" : qualityValue\?\.current_assessment \? "failed" : "idle"\)/);
  assert.match(source, /if \(Array\.isArray\(findings\)\) \{[\s\S]*setQualityFindingsStatus\(findings\.length \? "ready" : "empty"\)/);
  assert.match(source, /setQualityFindingsStatus\(qualityValue\?\.current_assessment \? "failed" : "idle"\)/);
  assert.match(source, /逐条审阅意见暂不可用，请刷新状态重试/);
  assert.match(source, /本次评估没有逐条审阅意见/);
  assert.ok(source.indexOf("const latest = drafts?") > source.indexOf("quality\/assessments\/${assessmentId}") , "draft loading should continue after the optional assessment detail request");
});

test("whole-book literary evidence export requires and maps current assessment findings details", () => {
  const handler = source.slice(source.indexOf("const downloadLiteraryQualityReport = async () => {"), source.indexOf("if (!evaluation && !error) return <LoadingState />;"));
  assert.match(handler, /if \(!currentAssessment\) return \[item\.number, \{ \.\.\.quality, assessment_findings_status: "NO_ASSESSMENT" \}\] as const/);
  assert.match(handler, /quality\/assessments\/\$\{currentAssessment\.id\}/);
  assert.match(handler, /!Array\.isArray\(detail\.findings\)/, "a summary or incomplete detail response must not be exported as complete");
  assert.match(handler, /assessment_findings_status: detail\.findings\.length \? "AVAILABLE" : "EMPTY",\s*assessment_findings: detail\.findings/);
  assert.ok(handler.indexOf("!Array.isArray(detail.findings)") < handler.indexOf("assessment_findings: detail.findings"), "validate the details before adding them to the export map");
  assert.ok(handler.indexOf("assessment_findings: detail.findings") < handler.indexOf("buildLiteraryQualityReport(params.id, evaluation!, qualityByChapter)"), "the report builder must receive validated assessment details");
});
