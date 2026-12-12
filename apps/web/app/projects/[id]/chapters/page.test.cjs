const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const projectShellSource = fs.readFileSync(path.join(__dirname, "../../../../components/layout/project-shell.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let exportBlockerAction;
const findExportBlockerAction = (node) => {
  if (ts.isConditionalExpression(node) && node.condition.getText(sourceFile) === "chapterExists"
    && node.whenTrue.getText(sourceFile).includes("打开本章")) {
    exportBlockerAction = node;
    return;
  }
  ts.forEachChild(node, findExportBlockerAction);
};
findExportBlockerAction(sourceFile);
assert.ok(exportBlockerAction, "export blocker navigation should remain a testable chapter/planning/fallback choice");
const exportBlockerActionCompiled = ts.transpileModule(`exports.render = (chapterExists, blocker, params, selectChapter, busy) => (${exportBlockerAction.getText(sourceFile)});`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
}).outputText;
const exportBlockerActionHelper = {};
vm.runInNewContext(exportBlockerActionCompiled, {
  exports: exportBlockerActionHelper,
  React: { createElement: (type, props, ...children) => ({ type: typeof type === "string" ? type : "Link", props: { ...props, children: children.length === 1 ? children[0] : children } }) },
  Link: "Link",
});
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["lengthProgressPercent", "editorLengthProgress", "isWorkspaceProjectCurrent", "adjacentChapterNumbers", "canStartManualChapterEdit", "decodeChapterTextFile", "parseOfflineChapterDraftJsonFile", "offlineChapterDraftStorageKey", "safeOfflineChapterProjectId", "chapterCharacterCount", "stableTaskJson", "formatTaskItems", "formatChapterTaskBrief"].includes(statement.name?.text));
assert.equal(declarations.length, 13, "shared chapter calculations, project ownership, navigation, TXT/JSON validation, local-draft helpers, and task-brief formatting should stay available");
const importSizeConstant = sourceFile.statements.find((statement) => ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => declaration.name.getText(sourceFile) === "MAX_CHAPTER_IMPORT_BYTES"));
assert.ok(importSizeConstant, "the TXT input size cap should stay explicit");
const offlineNotesHelper = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../../offline-notes.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, { exports: offlineNotesHelper, TextEncoder, TextDecoder, Error });
const offlineBookHelper = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../../offline-book.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, {
  exports: offlineBookHelper, TextEncoder, Error,
  require(name) { assert.equal(name, "./offline-notes"); return offlineNotesHelper; },
});
const compiled = ts.transpileModule(`${importSizeConstant.getText(sourceFile)}\n${declarations.map((declaration) => `export ${declaration.getText(sourceFile)}`).join("\n")}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper, TextDecoder, Error, ...offlineBookHelper });
const chapterVersionHistorySource = fs.readFileSync(path.join(__dirname, "../../../chapter-version-history.ts"), "utf8");
const chapterVersionHistoryCompiled = ts.transpileModule(chapterVersionHistorySource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const chapterVersionHistoryHelper = {};
vm.runInNewContext(chapterVersionHistoryCompiled, { exports: chapterVersionHistoryHelper });

function variableInitializer(name) {
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      initializer = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(initializer, `the ${name} handler should exist`);
  return initializer;
}

function compileVisibleQualityFindings() {
  const initializer = variableInitializer("visibleQualityFindings");
  const compiledFilter = ts.transpileModule(
    `exports.filter = (qualityFindings, qualityFindingSeverity, qualityFindingSearch) => ${initializer.getText(sourceFile)};`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  const exports = {};
  vm.runInNewContext(compiledFilter, {
    exports,
    useMemo: (callback) => callback(),
    String,
  });
  return exports.filter;
}

function compileHandler(name, parameters, globals = {}) {
  const initializer = variableInitializer(name);
  const handlerCompiled = ts.transpileModule(`exports.run = (${parameters}) => (${initializer.getText(sourceFile)})();`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(handlerCompiled, {
    exports,
    importingOfflineWriting: false,
    offlineImportGeneration: { current: 0 },
    setImportingOfflineWriting() {},
    setOfflineImportPendingSave() {},
    setOfflineDiffOpen() {},
    ...globals,
  });
  return exports.run;
}

function compileEventHandler(name, globals = {}) {
  const initializer = variableInitializer(name);
  const handlerCompiled = ts.transpileModule(`exports.run = (event) => (${initializer.getText(sourceFile)})(event);`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(handlerCompiled, { exports, ...globals });
  return exports.run;
}

function createChapterEditorImport(file, overrides = {}) {
  const events = [];
  const refs = {
    chapterLoad: { current: 4 },
    currentChapterId: { current: "chapter-9" },
  };
  const input = { files: [file], value: file.name };
  const handler = compileEventHandler("importEdit", {
    MAX_CHAPTER_IMPORT_BYTES: 5 * 1024 * 1024,
    offlineBookMaxBytes: offlineBookHelper.offlineBookMaxBytes,
    Error,
    canImportEdit: true,
    editBase: { draftId: "draft-9" },
    chapterId: "chapter-9",
    hasUnsavedChanges: true,
    params: { id: "project-2" },
    planChapter: { id: "plan-chapter-9", number: 9 },
    row: { number: 9 },
    ...refs,
    editing: true,
    restoringVersion: false,
    decodeChapterTextFile: helper.decodeChapterTextFile,
    parseOfflineChapterDraftJsonFile: helper.parseOfflineChapterDraftJsonFile,
    chapterCharacterCount: helper.chapterCharacterCount,
    window: { confirm() { events.push(["confirm"]); return true; } },
    setError(value) { events.push(["error", value]); },
    setMessage(value) { events.push(["message", value]); },
    setImportingEdit(value) { events.push(["importing", value]); },
    setEditContent(value) { events.push(["content", value]); },
    setSelectedFinding(value) { events.push(["finding", value]); },
    api() { events.push(["api"]); throw new Error("chapter file import must not call API"); },
    fetch() { events.push(["fetch"]); throw new Error("chapter file import must not call fetch"); },
    run() { events.push(["run"]); throw new Error("chapter file import must not start a mutation"); },
    saveEdit() { events.push(["save"]); throw new Error("chapter file import must require explicit save"); },
    ...overrides,
  });
  return { events, handler, input, refs };
}

function syntheticOfflineBook() {
  return {
    schema_version: "offline-book.v1",
    title: "合成整书导入夹具",
    exported_at: "2026-12-10T01:02:03.000Z",
    chapters: Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `合成第${index + 1}章`,
      body: `合成第${index + 1}章正文。\r\n\n第二段🌊`,
      saved_at: "2026-12-10T01:02:03.000Z",
    })),
  };
}

function createChapterJsonExport(options = {}) {
  const calls = { blobs: [], urls: [], appended: [], clicked: 0, removed: 0, timers: [], messages: [], errors: [] };
  const anchor = {
    href: "", download: "",
    click() { calls.clicked += 1; },
    remove() { calls.removed += 1; },
  };
  class BlobStub {
    constructor(parts, blobOptions) { this.parts = parts; this.type = blobOptions.type; calls.blobs.push(this); }
  }
  const context = {
    row: { number: 9, title: "风暴预警" },
    planChapter: { id: "plan-chapter-9", number: 9, title: "风暴预警" },
    params: { id: "project-2" },
    safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
    importingEdit: false,
    editContent: "编辑框中的未保存内容🌊",
    chapterCharacterCount: helper.chapterCharacterCount,
    Blob: BlobStub,
    URL: {
      createObjectURL(blob) { calls.urls.push(blob); return "blob:chapter-json"; },
      revokeObjectURL(url) { calls.revoked = url; },
    },
    document: {
      createElement(tag) { assert.equal(tag, "a"); return anchor; },
      body: { appendChild(value) { calls.appended.push(value); } },
    },
    window: { setTimeout(callback, delay) { calls.timers.push({ callback, delay }); } },
    setError(value) { calls.errors.push(value); },
    setMessage(value) { calls.messages.push(value); },
    ...options,
  };
  const handler = compileHandler("downloadEditJson", "row, planChapter, importingEdit, editContent, params, safeOfflineChapterProjectId, chapterCharacterCount, Blob, URL, document, window, setError, setMessage");
  return {
    calls,
    handler: () => handler(context.row, context.planChapter, context.importingEdit, context.editContent,
      context.params, context.safeOfflineChapterProjectId, context.chapterCharacterCount,
      context.Blob, context.URL, context.document, context.window, context.setError, context.setMessage),
    anchor,
  };
}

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
function filterChapters(chapters, query = "", missingOnly = false, qualityFilter = "all") {
  const result = {};
  vm.runInNewContext(filteredChaptersCompiled, {
    exports: result,
    filterChapterList: chapterFilterHelper.filterChapterList,
    filterChapterQuality: chapterFilterHelper.filterChapterQuality,
    evaluation: { chapters },
    chapterFilter: query,
    chapterQualityFilter: qualityFilter,
    onlyMissingProse: missingOnly,
  });
  return result.filterChapters;
}

test("chapter workspace hides stale project data and blocks chapter detail loads until the new project is ready", () => {
  assert.equal(helper.isWorkspaceProjectCurrent("project-a", "project-a"), true);
  assert.equal(helper.isWorkspaceProjectCurrent("project-a", "project-b"), false);
  assert.match(source, /const projectLoaded = isWorkspaceProjectCurrent\(loadedProjectId, params\.id\)/);
  assert.match(source, /const row = useMemo\(\(\) => projectLoaded \? evaluation\?\.chapters/);
  assert.match(source, /if \(!projectLoaded \|\| !evaluation\) return; void loadChapterData\(\)/);
  assert.match(source, /if \(!projectLoaded \|\| \(!evaluation && !error\)\) return <LoadingState \/>/);
  assert.match(source, /setEvaluation\(evaluationValue\); setNext\(nextValue\); setPlan\(planValue\?\.plan === null \? null : planValue\);\s*setLoadedProjectId\(params\.id\)/);
});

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

test("an absent planning blocker links back to the same project's planning page", () => {
  const action = exportBlockerActionHelper.render(false, { chapterNumber: 12, planningIssue: true }, { id: "tidal-echo-project" }, () => {}, false);

  assert.equal(action.type, "Link");
  assert.equal(action.props.href, "/projects/tidal-echo-project/planning");
  assert.equal(action.props.children, "检查整本规划");
});

test("a blocker with an existing chapter keeps the chapter action even when it is also a planning issue", () => {
  const action = exportBlockerActionHelper.render(true, { chapterNumber: 3, planningIssue: true }, { id: "tidal-echo-project" }, () => {}, false);

  assert.equal(action.type, "button");
  assert.equal(action.props.children, "打开本章");
});

test("opening an export-blocked chapter preserves the last blocker list", () => {
  const calls = [];
  const action = exportBlockerActionHelper.render(true, { chapterNumber: 3, planningIssue: false }, { id: "tidal-echo-project" }, (...args) => calls.push(args), false);

  action.props.onClick();

  assert.deepEqual(calls, [[3, false, true]], "opening one chapter must ask selection to preserve the full blocker list");
  assert.match(source, /if \(!preserveExportBlockers\) \{ setExportBlockers\(null\); setExportBlockerListLong\(false\); \}/, "ordinary chapter navigation keeps its existing blocker-clearing behavior");
});

test("the export blocker list is identified as a previous check that may be stale", () => {
  assert.match(source, /<SectionCard title="全书 ZIP 暂未就绪" description="列表来自上一次全书导出检查；处理下列章节后，再试一次导出。章节修改后这份列表可能已过时。">/);
});

test("an absent non-planning blocker keeps its informational fallback", () => {
  const action = exportBlockerActionHelper.render(false, { chapterNumber: 8, planningIssue: false }, { id: "tidal-echo-project" }, () => {}, false);

  assert.equal(action.type, "span");
  assert.equal(action.props.children, "该章节不在当前计划列表中");
});

test("editing counts match Writer CJK characters and contiguous alphanumeric runs", () => {
  const result = helper.editorLengthProgress("潮汐，回声！ A12 test_42\n㐀豈 🌊", 20);
  assert.equal(result.wordCount, 9);
  assert.equal(result.percent, 45);
  assert.equal(helper.editorLengthProgress(" \n，。🌊", 20).wordCount, 0);
});

test("editing progress counts supplementary CJK Extension B characters like Writer", () => {
  const result = helper.editorLengthProgress("𠀀汉A𠀁BC", 6);
  assert.equal(result.wordCount, 5);
  assert.equal(result.percent, 83);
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

test("blank manual first-draft editor discovers the matching local plan draft", () => {
  const calls = [];
  const begin = compileHandler("beginManualEdit", "planChapter, chapterId, row, params, setError, setMessage, setRestoringVersion, setSelectedFinding, setShowDiff, setCompareCurrent, setOfflinePlanDraftAvailable, setOfflinePlanDraftImported, setOfflinePlanDraftError, window, setEditContent, setEditBase, setEditing, crypto", {
    canStartManualChapterEdit: helper.canStartManualChapterEdit,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  const callbacks = [
    ...["error", "message", "restoring", "finding", "diff", "compare", "available", "imported", "offline-error", "content", "base", "editing"].map((name) => (value) => calls.push([name, value])),
  ];
  const runBegin = (planChapter, chapterId, currentDraftId, localCopy) => begin(
    planChapter,
    chapterId,
    { chapter: { current_writer_draft_id: currentDraftId } },
    { id: "project-2" },
    ...callbacks.slice(0, 9),
    { localStorage: { getItem(key) { calls.push(["get", key]); return localCopy; } } },
    ...callbacks.slice(9),
    { randomUUID: () => "manual-key" },
  );

  runBegin({ id: "plan-chapter-9" }, "chapter-9", null, "saved local prose");
  const key = helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9");
  assert.ok(calls.some(([type, value]) => type === "get" && value === key), "lookup must use this project and planned chapter ID");
  assert.ok(calls.some(([type, value]) => type === "available" && value === true), "non-empty backup exposes the import action");
  assert.match(source, /offlinePlanDraftAvailable && canImportEdit && <button type="button" className="secondary" onClick=\{importOfflinePlanDraft\}/, "the import button is available only in an eligible editor with a matching local copy");

  calls.length = 0;
  runBegin({ id: "plan-chapter-9" }, "chapter-9", "draft-1", "saved local prose");
  assert.deepEqual(calls, [], "a chapter with a current draft cannot enter the blank first-draft path");
});

test("local plan-draft import cancel leaves current edits and local backup untouched", () => {
  const calls = [];
  const backup = "saved local prose";
  const handler = compileHandler("importOfflinePlanDraft", "offlinePlanDraftAvailable, planChapter, chapterId, row, editBase, editContent, hasUnsavedChanges, params, window, setEditContent, setOfflinePlanDraftAvailable, setOfflinePlanDraftImported, setOfflinePlanDraftError, setMessage", {
    canStartManualChapterEdit: helper.canStartManualChapterEdit,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
    canImportEdit: true, busy: false, importingEdit: false,
  });
  const runImport = (confirm) => handler(true, { id: "plan-chapter-9" }, "chapter-9", { chapter: { current_writer_draft_id: null } },
    { draftId: null, currentId: null }, "already typed edit", true, { id: "project-2" }, { confirm },
    (value) => calls.push(["content", value]), (value) => calls.push(["available", value]),
    (value) => calls.push(["imported", value]), (value) => calls.push(["error", value]), (value) => calls.push(["message", value]));

  runImport(() => { calls.push(["confirm"]); return false; });
  assert.deepEqual(calls, [["confirm"]], "cancel must not read, replace, or alter import state");
  assert.equal(backup, "saved local prose");
  assert.doesNotMatch(variableInitializer("importOfflinePlanDraft").getText(sourceFile), /\bapi\s*\(/, "local import must not invoke the API");
});

test("local plan-draft import copies into editor, preserves backup, and reports success or read failure", () => {
  const key = helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9");
  const backup = new Map([[key, "离线正文🌊"]]);
  const events = [];
  let deleteCalls = 0;
  const handler = compileHandler("importOfflinePlanDraft", "offlinePlanDraftAvailable, planChapter, chapterId, row, editBase, editContent, hasUnsavedChanges, params, window, setEditContent, setOfflinePlanDraftAvailable, setOfflinePlanDraftImported, setOfflinePlanDraftError, setMessage", {
    canStartManualChapterEdit: helper.canStartManualChapterEdit,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
    canImportEdit: true, busy: false, importingEdit: false,
  });
  const callbacks = [
    (value) => events.push(["content", value]), (value) => events.push(["available", value]),
    (value) => events.push(["imported", value]), (value) => events.push(["error", value]),
    (value) => events.push(["message", value]),
  ];
  handler(true, { id: "plan-chapter-9" }, "chapter-9", { chapter: { current_writer_draft_id: null } },
    { draftId: null, currentId: null }, "", false, { id: "project-2" }, { localStorage: {
      getItem(storageKey) { assert.equal(storageKey, key); return backup.get(storageKey); },
      removeItem() { deleteCalls += 1; backup.delete(key); },
    } }, ...callbacks);

  assert.deepEqual(events, [
    ["content", "离线正文🌊"], ["available", false], ["imported", true], ["error", ""],
    ["message", ""],
  ]);
  assert.equal(backup.get(key), "离线正文🌊", "importing must retain the local backup");
  assert.equal(deleteCalls, 0);

  const failed = [];
  handler(true, { id: "plan-chapter-9" }, "chapter-9", { chapter: { current_writer_draft_id: null } },
    { draftId: null, currentId: null }, "", false, { id: "project-2" }, { localStorage: { getItem() { throw new Error("storage denied"); } } },
    (value) => failed.push(["content", value]), (value) => failed.push(["available", value]),
    (value) => failed.push(["imported", value]), (value) => failed.push(["error", value]), (value) => failed.push(["message", value]));
  assert.deepEqual(failed, [["error", "读取本机离线稿失败；当前编辑内容和本机备份均未更改。"]], "storage failure must be visible without changing editor content");

  assert.match(source, /offlinePlanDraftAvailable && canImportEdit && <button type="button" className="secondary" onClick=\{importOfflinePlanDraft\}/, "both eligible first-draft and current-draft editors can offer a matching local import");
  assert.match(source, /offlinePlanDraftError && <p className="field-error" role="alert">\{offlinePlanDraftError\}<\/p>/, "storage errors must be visible to the author");
  assert.match(source, /offlinePlanDraftImported && <p className="muted" role="status">\{offlinePlanDraftMatchesCurrent \? "本机离线稿与当前工作稿一致；本机备份已保留，无需另存。" : "本机备份仍保留；当前内容尚未保存为作者稿版本。"\}/,
    "the status announces either a matching backup or an unsaved staged draft");
});

function createOfflineToCurrentChapterHandoff(overrides = {}) {
  const key = helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9");
  const entries = new Map();
  const events = [];
  const state = {
    params: { id: "project-2" }, planChapter: { id: "plan-chapter-9", number: 9 }, chapterId: "chapter-9",
    events,
    row: { chapter: { id: "chapter-9", current_writer_draft_id: "draft-3" } },
    draft: { id: "draft-3", version: 3, content: "当前已保存的第三版正文" },
    isCurrentDraft: true, busy: false, importingEdit: false, restoringVersion: false, editing: false,
    editContent: "", editBase: null, offlinePlanDraftAvailable: false, offlinePlanDraftImported: false,
    offlinePlanDraftError: "", error: "", message: "", compareCurrent: null, selectedFinding: null,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
    crypto: { randomUUID: () => "edit-request-key" },
    window: {
      confirm(message) { events.push(["confirm", message]); return true; },
      localStorage: {
        getItem(storageKey) { events.push(["read", storageKey]); return entries.get(storageKey) ?? null; },
        setItem(storageKey, value) { events.push(["local-set", storageKey, value]); entries.set(storageKey, value); },
        removeItem() { throw new Error("local import must not delete the backup"); },
      },
    },
    run: async (url, options, message) => {
      events.push(["run", url, options]);
      state.message = message;
      return { id: "draft-4", version: 4, content: JSON.parse(options.body).content };
    },
    api() { throw new Error("handoff must not call API directly"); },
    fetch() { throw new Error("handoff must not fetch"); },
    ...overrides,
  };
  Object.defineProperty(state, "canImportEdit", { get: () => state.editing && !state.restoringVersion && state.isCurrentDraft
    && state.editBase?.draftId === state.draft.id && state.editBase?.currentId === state.row.chapter.current_writer_draft_id });
  Object.defineProperty(state, "hasUnsavedChanges", { get: () => state.editing && (state.editBase?.draftId === null
    ? Boolean(state.editContent.trim()) : state.editContent !== (state.draft?.content || state.draft?.prose || "")) });
  for (const name of ["error", "message", "restoringVersion", "editing", "editContent", "editBase", "offlinePlanDraftAvailable", "offlinePlanDraftImported", "offlinePlanDraftError", "draft", "compareCurrent", "selectedFinding"]) {
    state[`set${name[0].toUpperCase()}${name.slice(1)}`] = (value) => { state[name] = value; };
  }
  const handlerSource = ["beginEdit", "importOfflinePlanDraft", "saveEdit"].map((name) => `exports.${name} = ${variableInitializer(name).getText(sourceFile)};`).join("\n");
  const compiled = ts.transpileModule(handlerSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  state.exports = {};
  vm.runInNewContext(compiled, state);
  return { state, actions: state.exports, entries, key, events };
}

function saveOfflineLocalCopy(state, content) {
  const save = compileHandler("saveOfflineWriting", "planChapter, chapterId, offlineWriting, offlineContent, params, window, chapterCharacterCount, offlineChapterDraftStorageKey, setOfflineSavedContent, setOfflineError, setOfflineMessage", {
    chapterCharacterCount: helper.chapterCharacterCount,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  save(state.planChapter, null, true, content, state.params, state.window,
    helper.chapterCharacterCount, helper.offlineChapterDraftStorageKey,
    (value) => state.events.push(["local-saved-content", value]),
    (value) => state.events.push(["local-error", value]),
    (value) => state.events.push(["local-message", value]));
}

test("an offline chapter draft becomes a visible new working version only after the author's explicit save", async () => {
  const { state, actions, entries, key, events } = createOfflineToCurrentChapterHandoff();
  const savedContent = state.draft.content;
  const offlineContent = "本机离线新稿\n第二段🌊";
  saveOfflineLocalCopy(state, offlineContent);
  assert.equal(entries.get(key), offlineContent, "the first workflow step must persist the local draft under this chapter key");
  assert.equal(events.some(([kind]) => kind === "api" || kind === "fetch" || kind === "run"), false, "saving locally must not call project endpoints");
  events.length = 0;

  actions.beginEdit();
  assert.equal(state.editing, true);
  assert.equal(state.editContent, savedContent, "opening the editor must initially preserve the saved working version");
  assert.equal(state.offlinePlanDraftAvailable, true, "the matching local copy exposes the load action");
  assert.equal(events[0][1], key, "discovery must be bound to project and planned chapter identity");

  actions.importOfflinePlanDraft();
  assert.equal(events.some(([kind]) => kind === "confirm"), false, "loading into the unchanged current editor must not ask the author to discard saved text");
  assert.equal(state.editContent, offlineContent, "the loaded local text is visible as the current unsaved edit");
  assert.equal(state.draft.content, savedContent, "loading local text must not replace the persisted working version");
  assert.equal(state.offlinePlanDraftImported, true);
  assert.equal(entries.get(key), offlineContent, "the local recovery copy stays intact");
  assert.equal(state.message, "", "loading local text clears stale operation feedback without claiming a save");
  assert.match(source, /offlinePlanDraftImported \? \(offlinePlanDraftMatchesCurrent \? "本机离线稿与当前工作稿一致；无需另存。" : "本机离线稿与当前工作稿不同；保存为新版本后需要重新审核。"\)/,
    "the author should see whether the staged local draft matches the saved version before choosing to save");
  assert.match(source, /offlinePlanDraftImported && <p className="muted" role="status">\{offlinePlanDraftMatchesCurrent \? "本机离线稿与当前工作稿一致；本机备份已保留，无需另存。" : "本机备份仍保留；当前内容尚未保存为作者稿版本。"\}<\/p>/,
    "the live status must distinguish an unchanged backup from pending content");
  assert.equal(events.filter(([kind]) => kind === "run").length, 0, "loading must not create a server version");

  await actions.saveEdit();
  const requests = events.filter(([kind]) => kind === "run");
  assert.equal(requests.length, 1, "only the author's explicit Save creates one versioned edit request");
  assert.equal(requests[0][1], "/projects/project-2/chapters/chapter-9/writer/edit");
  assert.equal(requests[0][2].method, "POST");
  assert.deepEqual(JSON.parse(requests[0][2].body), {
    content: offlineContent, base_draft_id: "draft-3", expected_current_draft_id: "draft-3", client_request_id: "author-edit-request-key",
  });
  assert.equal(state.editing, false);
  assert.equal(state.draft.id, "draft-4");
  assert.equal(state.draft.content, offlineContent, "the returned version is shown after Save succeeds");
  assert.equal(entries.get(key), offlineContent);
});

test("canceling a current working draft handoff preserves typed changes and its recovery copy", () => {
  const { state, actions, entries, key, events } = createOfflineToCurrentChapterHandoff();
  saveOfflineLocalCopy(state, "本机离线新稿\n第二段🌊");
  actions.beginEdit();
  state.editContent = "作者尚未保存的手写修改";
  state.window.confirm = () => { events.push(["confirm"]); return false; };
  const readCount = events.filter(([kind]) => kind === "read").length;

  actions.importOfflinePlanDraft();

  assert.equal(state.editContent, "作者尚未保存的手写修改");
  assert.equal(state.offlinePlanDraftAvailable, true);
  assert.equal(entries.get(key), "本机离线新稿\n第二段🌊");
  assert.equal(events.filter(([kind]) => kind === "confirm").length, 1, "only the genuinely dirty edit asks before replacement");
  assert.equal(events.filter(([kind]) => kind === "read").length, readCount, "Cancel must not read or replace the local copy");
  assert.equal(events.some(([kind]) => kind === "run"), false);
});

test("current-draft handoff reports missing or unreadable local data without replacing the editor", () => {
  for (const problem of ["missing", "blank", "denied"]) {
    const { state, actions, entries, key, events } = createOfflineToCurrentChapterHandoff();
    saveOfflineLocalCopy(state, "可载入的本机离线稿");
    actions.beginEdit();
    const content = state.editContent;
    if (problem === "missing") entries.delete(key);
    else if (problem === "blank") entries.set(key, " \n ");
    else state.window.localStorage.getItem = () => { throw new Error("storage unavailable"); };

    actions.importOfflinePlanDraft();

    assert.equal(state.editContent, content, `${problem} data must leave the current editor untouched`);
    assert.ok(state.offlinePlanDraftError, `${problem} data must have visible recovery guidance`);
    assert.equal(state.offlinePlanDraftImported, false);
    assert.equal(events.some(([kind]) => kind === "run"), false);
  }
});

test("loading a local draft identical to the current version leaves the formal Save action ineligible", () => {
  const currentContent = "本机稿与当前工作稿相同";
  const { state, actions, entries, key, events } = createOfflineToCurrentChapterHandoff();
  saveOfflineLocalCopy(state, currentContent);
  state.draft.content = currentContent;
  events.length = 0;

  actions.beginEdit();
  actions.importOfflinePlanDraft();

  assert.equal(state.editContent, currentContent);
  assert.equal(entries.get(key), currentContent);
  assert.equal(events.some(([kind]) => kind === "run" || kind === "api" || kind === "fetch"), false);
  assert.match(source, /offlinePlanDraftMatchesCurrent \? "本机离线稿与当前工作稿一致；本机备份已保留，无需另存。"/,
    "an identical local copy must be described as already matching the saved version");
  assert.match(source, /disabled=\{busy \|\| importingEdit \|\| !editContent\.trim\(\) \|\| \(!hasUnsavedChanges && !restoringVersion\)\}[\s\S]*?<Save size=\{15\} \/>\{restoringVersion \? "另存恢复版本" : "保存工作稿"\}/, "an unchanged imported copy must not create a no-op version");
});

test("local handoff is unavailable for historical or mismatched editor bases and excludes prose from page-draft autosave", () => {
  const history = createOfflineToCurrentChapterHandoff({ isCurrentDraft: false });
  history.actions.beginEdit();
  assert.equal(history.state.offlinePlanDraftAvailable, false);
  assert.equal(history.events.some(([kind]) => kind === "read"), false);

  for (const change of [
    (state) => { state.restoringVersion = true; },
    (state) => { state.editBase.currentId = "replaced-draft"; },
    (state) => { state.busy = true; },
    (state) => { state.importingEdit = true; },
  ]) {
    const { state, actions, events } = createOfflineToCurrentChapterHandoff();
    actions.beginEdit();
    const content = state.editContent;
    const count = events.length;
    change(state);
    actions.importOfflinePlanDraft();
    assert.equal(state.editContent, content);
    assert.equal(events.length, count, "ineligible editors must not read storage, prompt, or save");
  }
  assert.match(source, /editing \? <div className=\{styles\.editor\} data-no-page-draft>/, "the formal manuscript editor must also be excluded from page form drafts");
  assert.match(projectShellSource, /!field\.closest\("\[data-no-page-draft\]"\)/, "the shared page draft scanner must honor the manuscript exclusion marker");
});

test("offline chapter draft storage is isolated by project and planned chapter", () => {
  assert.equal(helper.offlineChapterDraftStorageKey("project / one", "plan:chapter-9"), "nwe-offline-chapter-draft:project%20%2F%20one:plan%3Achapter-9");
  assert.notEqual(helper.offlineChapterDraftStorageKey("project-1", "plan-9"), helper.offlineChapterDraftStorageKey("project-2", "plan-9"));
  assert.notEqual(helper.offlineChapterDraftStorageKey("project-1", "plan-9"), helper.offlineChapterDraftStorageKey("project-1", "plan-10"));
});

test("offline chapter length cap counts Unicode code points", () => {
  assert.equal(helper.chapterCharacterCount("潮汐🌊"), 3, "two CJK characters and one astral character count as three characters");
  assert.equal(helper.chapterCharacterCount("a".repeat(500_000)), 500_000, "the exact maximum stays saveable");
  assert.equal(helper.chapterCharacterCount("a".repeat(500_001)), 500_001, "one character over the limit is rejected");
});

test("planned chapter offline editor opens only without a persisted Chapter and loads its local draft", () => {
  const calls = [];
  const begin = compileHandler("beginOfflineWriting", "planChapter, chapterId, leaveEditor, params, window, setOfflineWriting, setOfflineContent, setOfflineSavedContent, setOfflineError, setOfflineMessage", {
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  const planChapter = { id: "plan-chapter-9" };
  const args = [planChapter, null, () => true, { id: "project-2" }, { localStorage: {
    getItem(key) { calls.push(["get", key]); return "saved local prose"; },
  } },
  (value) => calls.push(["writing", value]),
  (value) => calls.push(["content", value]),
  (value) => calls.push(["saved-content", value]),
  (value) => calls.push(["error", value]),
  (value) => calls.push(["message", value])];

  begin(...args);
  assert.deepEqual(calls, [
    ["writing", true], ["content", ""], ["saved-content", ""], ["error", ""], ["message", ""],
    ["get", helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9")],
    ["content", "saved local prose"], ["saved-content", "saved local prose"],
  ]);
  calls.length = 0;
  begin({ ...planChapter }, "chapter-9", () => true, { id: "project-2" }, { localStorage: { getItem() { calls.push(["get"]); } } }, ...args.slice(5));
  assert.deepEqual(calls, [], "a real Chapter must keep using the existing server-backed editor");
  calls.length = 0;
  begin(null, null, () => true, { id: "project-2" }, { localStorage: { getItem() { calls.push(["get"]); } } }, ...args.slice(5));
  assert.deepEqual(calls, [], "an unplanned row cannot open offline writing");
  assert.match(source, /!chapterId \? offlineWriting && planChapter \? <section className=\{styles\.editor\} data-no-page-draft/);
  assert.match(source, /planChapter && <button type="button" className="secondary" onClick=\{beginOfflineWriting\}[^\n]*>[^\n]*本机离线写作/);
});

test("offline save writes only to project-and-plan localStorage and accepts the exact limit", () => {
  const entries = new Map([["nwe-offline-chapter-draft:project-2:plan-chapter-9", "old local copy"]]);
  const events = [];
  let apiCalls = 0;
  const save = compileHandler("saveOfflineWriting", "planChapter, chapterId, offlineWriting, offlineContent, params, window, chapterCharacterCount, offlineChapterDraftStorageKey, setOfflineSavedContent, setOfflineError, setOfflineMessage", {
    chapterCharacterCount: helper.chapterCharacterCount,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  const localStorage = {
    getItem(key) { return entries.get(key) ?? null; },
    setItem(key, value) { entries.set(key, value); events.push(["setItem", key, value]); },
  };
  const exactLimit = "a".repeat(500_000);
  save({ id: "plan-chapter-9" }, null, true, exactLimit, { id: "project-2" }, { localStorage },
    helper.chapterCharacterCount, helper.offlineChapterDraftStorageKey,
    (value) => events.push(["saved", value]), (value) => events.push(["error", value]), (value) => events.push(["message", value]));
  const key = helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9");
  assert.equal(entries.get(key), exactLimit);
  assert.deepEqual(events, [
    ["setItem", key, exactLimit], ["saved", exactLimit], ["error", ""],
    ["message", "已保存到本机浏览器；不会上传到项目服务器。"],
  ]);
  assert.equal(apiCalls, 0);
  const saveSource = variableInitializer("saveOfflineWriting").getText(sourceFile);
  assert.doesNotMatch(saveSource, /\bapi\s*\(/, "offline save must not call the project API");
  assert.match(saveSource, /window\.localStorage\.setItem/);
});

test("offline save rejects one-over-limit text without replacing the previous local copy", () => {
  const key = helper.offlineChapterDraftStorageKey("project-2", "plan-chapter-9");
  const entries = new Map([[key, "previous good text"]]);
  const events = [];
  let writes = 0;
  const save = compileHandler("saveOfflineWriting", "planChapter, chapterId, offlineWriting, offlineContent, params, window, chapterCharacterCount, offlineChapterDraftStorageKey, setOfflineSavedContent, setOfflineError, setOfflineMessage", {
    chapterCharacterCount: helper.chapterCharacterCount,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  save({ id: "plan-chapter-9" }, null, true, "x".repeat(500_001), { id: "project-2" }, { localStorage: {
    setItem(storageKey, value) { writes += 1; entries.set(storageKey, value); },
  } }, helper.chapterCharacterCount, helper.offlineChapterDraftStorageKey,
  (value) => events.push(["saved", value]), (value) => events.push(["error", value]), (value) => events.push(["message", value]));
  assert.equal(writes, 0, "oversized content must be rejected before storage is touched");
  assert.equal(entries.get(key), "previous good text", "the prior saved version must remain intact");
  assert.deepEqual(events, [["error", "本机草稿超过 500,000 字，未保存。请先下载或拆分文本后重试。"], ["message", ""]]);
});

test("offline storage failure reports recovery guidance and preserves editor memory", () => {
  const events = [];
  const content = "仍在内存中的正文";
  const save = compileHandler("saveOfflineWriting", "planChapter, chapterId, offlineWriting, offlineContent, params, window, chapterCharacterCount, offlineChapterDraftStorageKey, setOfflineSavedContent, setOfflineError, setOfflineMessage", {
    chapterCharacterCount: helper.chapterCharacterCount,
    offlineChapterDraftStorageKey: helper.offlineChapterDraftStorageKey,
  });
  save({ id: "plan-chapter-9" }, null, true, content, { id: "project-2" }, { localStorage: {
    setItem() { throw new Error("quota exceeded"); },
  } }, helper.chapterCharacterCount, helper.offlineChapterDraftStorageKey,
  (value) => events.push(["saved", value]), (value) => events.push(["error", value]), (value) => events.push(["message", value]));
  assert.deepEqual(events, [
    ["error", "本机存储不可用或空间不足；编辑内容仍保留在当前页面，请立即下载 TXT 留存。"], ["message", ""],
  ]);
  assert.equal(content, "仍在内存中的正文");
});

test("offline writing blocks closing with unsaved changes and marks prose as excluded from page autosave", () => {
  const events = [];
  const close = compileHandler("closeOfflineWriting", "leaveEditor, setOfflineWriting, setOfflineContent, setOfflineSavedContent, setOfflineError, setOfflineMessage");
  close(() => false,
    (value) => events.push(["writing", value]), (value) => events.push(["content", value]),
    (value) => events.push(["saved-content", value]), (value) => events.push(["error", value]), (value) => events.push(["message", value]));
  assert.deepEqual(events, [], "canceling the unsaved-changes prompt must leave the in-memory draft intact");
  assert.match(source, /const offlineHasUnsavedChanges = offlineWriting && \(offlineContent !== offlineSavedContent \|\| offlineImportPendingSave\)/);
  assert.match(source, /window\.addEventListener\("beforeunload", protect\)/);
  assert.match(source, /const protectNavigation = \(event: MouseEvent\) =>/);
  assert.match(source, /if \(!leaveEditor\(\)\) event\.preventDefault\(\)/);
  assert.match(source, /const protectBack = \(event: PopStateEvent\) => \{\s*if \(leaveEditor\(\)\) return;\s*event\.stopImmediatePropagation\(\);\s*window\.history\.pushState\(window\.history\.state, "", protectedUrl\);\s*\};\s*document\.addEventListener\("click", protectNavigation, true\);\s*window\.addEventListener\("popstate", protectBack, true\);[\s\S]*?window\.removeEventListener\("popstate", protectBack, true\)/, "the capture-phase Back guard must stop canceled navigation, restore the current URL, and remove its listener on cleanup");
  assert.match(source, /<section className=\{styles\.editor\} data-no-page-draft>/, "the parent form-draft scanner must skip local manuscript text");
  assert.match(projectShellSource, /!field\.closest\("\[data-no-page-draft\]"\)/, "project-level draft save should respect the isolation marker");
});

test("offline saved-versus-current diff is accessible and only offered for an unsaved local draft", () => {
  assert.match(source, /offlineHasUnsavedChanges && <button type="button" className="secondary" aria-expanded=\{offlineDiffOpen\} aria-controls="offline-chapter-local-diff" onClick=\{\(\) => setOfflineDiffOpen\(\(value\) => !value\)\}/,
    "the comparison toggle should only appear while the offline chapter has unsaved changes and expose its expanded state");
  assert.match(source, /<section id="offline-chapter-local-diff"[^>]*role="region" aria-label="本机保存稿与当前编辑差异" hidden=\{!offlineDiffOpen \|\| !offlineHasUnsavedChanges\}/,
    "the comparison region should stay hidden while closed or after the local draft becomes clean");
  assert.ok(source.includes('{offlineDiffOpen ? "收起本机稿差异" : "查看本机稿差异"}'),
    "the toggle label should describe opening and closing the comparison");
  assert.ok(source.includes("{offlineDiffOpen && offlineHasUnsavedChanges && <div>{compareDraftLines(offlineSavedContent, offlineContent).map("),
    "the saved local text must be the old baseline and the current editor the new value, rendered only while open and dirty");
  assert.ok(source.includes('className={`${styles.diffLine} ${styles[`diff_${line.kind}`]}`}'),
    "each line should use the existing removed/added/same styles");

  const previewStart = source.indexOf('<section id="offline-chapter-local-diff"');
  const previewEnd = source.indexOf("</section>", previewStart);
  assert.ok(previewStart >= 0 && previewEnd > previewStart, "the accessible local comparison region should exist");
  const preview = source.slice(previewStart, previewEnd);
  assert.doesNotMatch(preview, /\b(?:api|fetch)\s*\(|localStorage\.(?:getItem|setItem|removeItem)|setOffline(?:Content|SavedContent)\s*\(/,
    "opening the comparison should be a read-only view and must not call APIs or mutate stored/editor prose");

  assert.match(source, /const closeOfflineWriting = \(\) => \{[\s\S]*?setOfflineDiffOpen\(false\)[\s\S]*?setOfflineWriting\(false\)/,
    "closing the offline editor should discard the expanded preview state");
  assert.match(source, /const selectChapter = \([^\n]*setOfflineDiffOpen\(false\)/,
    "switching chapters should reset the local preview state");
});

test("offline diff preview marks removed saved lines and added current lines in the expected direction", () => {
  const changes = draftDiffHelper.compareDraftLines("基线\n旧句\n保留", "基线\n新句\n保留");

  assert.deepEqual(JSON.parse(JSON.stringify(changes)), [
    { kind: "same", text: "基线" },
    { kind: "removed", text: "旧句" },
    { kind: "added", text: "新句" },
    { kind: "same", text: "保留" },
  ]);
  assert.match(source, /红色表示本机保存稿中已移除的行，绿色表示当前编辑新增的行/,
    "the legend should explain the removed/added direction to the author");
});

test("offline TXT download includes project and chapter identity without changing text", () => {
  const operations = [];
  class TestBlob {
    constructor(parts, options) { this.parts = parts; this.options = options; operations.push(["blob", parts, options]); }
  }
  const anchor = {
    click() { operations.push(["click"]); },
    remove() { operations.push(["remove"]); },
    set href(value) { operations.push(["href", value]); },
    set download(value) { operations.push(["download", value]); },
  };
  const download = compileHandler("downloadOfflineWriting", "planChapter, offlineWriting, offlineContent, params, safeOfflineChapterProjectId, Blob, URL, document, window", {
    Blob: TestBlob,
    URL: { createObjectURL(blob) { operations.push(["object-url", blob]); return "blob:offline"; }, revokeObjectURL(value) { operations.push(["revoke", value]); } },
    document: { body: { appendChild(value) { operations.push(["append", value]); } }, createElement() { operations.push(["anchor"]); return anchor; } },
  });
  download({ number: 9 }, true, "中文离线稿🌊", { id: "project-2" }, helper.safeOfflineChapterProjectId, TestBlob,
    { createObjectURL(blob) { operations.push(["object-url", blob]); return "blob:offline"; }, revokeObjectURL(value) { operations.push(["revoke", value]); } },
    { body: { appendChild(value) { operations.push(["append", value]); } }, createElement() { operations.push(["anchor"]); return anchor; } },
    { setTimeout(callback, ms) { operations.push(["timeout", ms]); callback(); } });
  const blobCall = operations.find((item) => item[0] === "blob");
  assert.equal(JSON.stringify(blobCall[1]), JSON.stringify(["中文离线稿🌊"]));
  assert.equal(blobCall[2].type, "text/plain;charset=utf-8");
  assert.ok(operations.some((item) => item[0] === "download" && item[1] === "project-2-第9章-本机离线稿.txt"));
  assert.ok(operations.some((item) => item[0] === "revoke" && item[1] === "blob:offline"));
  assert.doesNotMatch(variableInitializer("downloadOfflineWriting").getText(sourceFile), /\bapi\s*\(/);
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
  const copyHandlerCompiled = ts.transpileModule(`exports.copy = async (planChapter, params, formatChapterTaskBrief, navigator, taskBriefCopyRequest, taskBriefCopyScope, setTaskBriefStatus, setTaskBriefError, setCopyingTaskBrief) => (${copyHandlerInitializer.getText(sourceFile)})();`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runCopy = async (writeText) => {
    const events = [];
    const compiled = {};
    vm.runInNewContext(copyHandlerCompiled, { exports: compiled });
    const task = { id: "plan-9", number: 9, title: "北向信号" };
    await compiled.copy(task, { id: "project-a" }, (value) => `brief:${value.title}`, { clipboard: { writeText } },
      { current: 0 }, { current: { projectId: "project-a", planChapterId: "plan-9" } },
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

function createTaskBriefCopyFlow() {
  const events = [];
  const pending = [];
  const taskBriefCopyRequest = { current: 0 };
  const taskBriefCopyScope = { current: { projectId: "project-a", planChapterId: "plan-a" } };
  const copy = compileHandler("copyChapterTaskBrief", "planChapter, params", {
    taskBriefCopyRequest,
    taskBriefCopyScope,
    formatChapterTaskBrief: (value) => `brief:${value.id}`,
    navigator: { clipboard: { writeText() {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
      pending.push({ resolve, reject });
      return promise;
    } } },
    setTaskBriefStatus: (value) => events.push(["message", value]),
    setTaskBriefError: (value) => events.push(["error", value]),
    setCopyingTaskBrief: (value) => events.push(["busy", value]),
  });
  return {
    events,
    pending,
    copy: () => copy({ id: taskBriefCopyScope.current.planChapterId }, { id: taskBriefCopyScope.current.projectId }),
    switchScope(projectId, planChapterId) {
      taskBriefCopyRequest.current += 1;
      taskBriefCopyScope.current = { projectId, planChapterId };
    },
  };
}

test("late task-brief copy success or failure after a scope change cannot update feedback", async () => {
  assert.match(source, /setCopyingTaskBrief\(false\); setTaskBriefStatus\(""\); setTaskBriefError\(""\);[\s\S]*?return \(\) => \{ taskBriefCopyRequest\.current \+= 1; \};\s*\}, \[params\.id, planChapter\?\.id\]\)/,
    "the copy scope effect should clear feedback and invalidate requests on project/chapter changes or unmount");
  for (const [projectId, planChapterId] of [["project-a", "plan-b"], ["project-b", "plan-a"]]) {
    for (const outcome of ["success", "failure"]) {
      const flow = createTaskBriefCopyFlow();
      const oldCopy = flow.copy();
      flow.switchScope(projectId, planChapterId);
      const beforeOldResult = flow.events.length;

      if (outcome === "success") flow.pending[0].resolve();
      else flow.pending[0].reject(new Error("synthetic clipboard failure"));
      await oldCopy;

      assert.deepEqual(flow.events.slice(beforeOldResult), [],
        `a late ${outcome} must not update ${projectId}/${planChapterId} feedback or busy state`);
    }
  }
});

test("a late old task-brief finally cannot clear a newer chapter copy's pending state", async () => {
  const flow = createTaskBriefCopyFlow();
  const oldCopy = flow.copy();
  flow.switchScope("project-b", "plan-b");
  const newCopy = flow.copy();
  assert.equal(flow.pending.length, 2, "the new scope should be able to start its own copy");
  assert.deepEqual(flow.events.at(-1), ["busy", true]);
  const beforeOldResult = flow.events.length;

  flow.pending[0].resolve();
  await oldCopy;
  assert.deepEqual(flow.events.slice(beforeOldResult), [], "the old copy's success and finally must leave the new scope pending");

  flow.pending[1].resolve();
  await newCopy;
  assert.deepEqual(flow.events.at(-1), ["busy", false], "the current copy should clear its own pending state");
});

test("chapter task brief downloads the current plan task as UTF-8 text and revokes its object URL", () => {
  assert.match(source, /<button type="button"[^>]*onClick=\{downloadChapterTaskBrief\}[^>]*>[^\n]*下载 TXT/);
  assert.match(source, /planChapter\s*&&\s*<SectionCard[^\n]*下载 TXT[^\n]*复制任务提纲/);

  const downloadInitializer = variableInitializer("downloadChapterTaskBrief");
  const downloadHandlerCompiled = ts.transpileModule(`exports.download = (planChapter, formatChapterTaskBrief, Blob, URL, document, window) => (${downloadInitializer.getText(sourceFile)})();`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const operations = [];
  class TestBlob {
    constructor(parts, options) { this.parts = parts; this.type = options.type; operations.push(["blob", parts, options]); }
  }
  const anchor = {
    click() { operations.push(["click", this.href, this.download]); },
    remove() { operations.push(["remove"]); },
  };
  const exports = {};
  vm.runInNewContext(downloadHandlerCompiled, { exports });

  exports.download({ number: 9, title: "北向信号", objective: "核对原始来源" }, helper.formatChapterTaskBrief,
    TestBlob,
    {
      createObjectURL(blob) { operations.push(["create-url", blob]); return "blob:task-brief"; },
      revokeObjectURL(url) { operations.push(["revoke-url", url]); },
    },
    { body: { appendChild(value) { operations.push(["append", value]); } }, createElement(tag) { operations.push(["create-element", tag]); return anchor; } },
    { setTimeout(callback, delay) { operations.push(["timeout", delay]); callback(); } });

  const blobCall = operations.find(([name]) => name === "blob");
  assert.deepEqual(JSON.parse(JSON.stringify(blobCall[1])), [helper.formatChapterTaskBrief({ number: 9, title: "北向信号", objective: "核对原始来源" })]);
  assert.equal(blobCall[2].type, "text/plain;charset=utf-8");
  assert.ok(operations.some(([name, tag]) => name === "create-element" && tag === "a"));
  assert.ok(operations.some(([name, href, filename]) => name === "click" && href === "blob:task-brief" && filename === "chapter-9-task-brief.txt"));
  assert.ok(operations.some(([name, url]) => name === "revoke-url" && url === "blob:task-brief"));
  assert.ok(operations.some(([name, delay]) => name === "timeout" && delay === 1000));

  operations.length = 0;
  exports.download(null, helper.formatChapterTaskBrief, TestBlob,
    { createObjectURL() { operations.push(["create-url"]); return "blob:unexpected"; }, revokeObjectURL() {} },
    { body: { appendChild() {} }, createElement() { return anchor; } }, { setTimeout() {} });
  assert.deepEqual(operations, [], "a missing chapter task must not create or download a file");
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
  assert.match(source, /anchor\.download = `小说-\$\{safeOfflineChapterProjectId\(params\.id\)\}-阶段七完整交付包\.zip`/);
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

test("chapter version history export scopes its filename by project and preserves the metadata payload", async () => {
  const apiCalls = [];
  const chapters = [
    { number: 2, title: "第二章", chapter: { id: "chapter-2" } },
    { number: 3, title: "第三章", chapter: null },
  ];
  const drafts = [{
    id: "draft-2-v4", version: 4, status: "ADOPTED", origin: "AUTHOR_EDIT", word_count: 0,
    content_fingerprint: "fingerprint-4", content: "PRIVATE_PROSE",
  }];
  let exportedBlob;
  const stages = [];
  const anchor = { href: "", download: "", clicked: false, removed: false, click() { this.clicked = true; }, remove() { this.removed = true; } };
  class BlobStub {
    constructor(parts, options) { stages.push("blob"); this.parts = parts; this.type = options.type; exportedBlob = this; }
  }
  const initializer = variableInitializer("downloadVersionHistory");
  const compiledHandler = ts.transpileModule(`exports.run = ${initializer.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {},
    params: { id: "tidal-echo-12" },
    evaluation: { chapters },
    Map,
    safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
    buildChapterVersionHistory(...args) { stages.push("build"); return chapterVersionHistoryHelper.buildChapterVersionHistory(...args); },
    api(path) {
      stages.push("api");
      apiCalls.push(path);
      return Promise.resolve(drafts);
    },
    Blob: BlobStub,
    URL: { createObjectURL() { stages.push("url"); return "blob:version-history"; }, revokeObjectURL(url) { runtime.revokedUrl = url; } },
    document: { createElement(tag) { stages.push("createElement"); assert.equal(tag, "a"); return anchor; }, body: { appendChild(value) { stages.push("appendChild"); assert.equal(value, anchor); } } },
    setTimeout(callback, delay) { stages.push("setTimeout"); runtime.timerDelay = delay; callback(); },
    setBusy(value) { runtime.busy = value; },
    setError(value) { runtime.error = value; },
    setMessage(value) { runtime.message = value; },
  };
  vm.runInNewContext(compiledHandler, runtime);

  await runtime.exports.run();

  assert.equal(runtime.error, "", runtime.error);
  assert.deepEqual(apiCalls, ["/projects/tidal-echo-12/chapters/chapter-2/writer/drafts"], "only formal chapters in the active project keep the existing history read scope");
  assert.match(anchor.download, /^chapter-version-history-tidal-echo-12-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(anchor.clicked, true);
  assert.equal(anchor.removed, true);
  assert.equal(exportedBlob.type, "application/json;charset=utf-8");
  const payload = JSON.parse(exportedBlob.parts[0]);
  assert.equal(payload.schema_version, "chapter-draft-history.v1");
  assert.equal(payload.project_id, "tidal-echo-12");
  assert.deepEqual(JSON.parse(JSON.stringify(payload.chapters)), JSON.parse(JSON.stringify(chapterVersionHistoryHelper.buildChapterVersionHistory(
    "tidal-echo-12", chapters, new Map([[2, drafts]]),
  ).chapters)));
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_PROSE/, "history exports keep prose outside the metadata payload");
  assert.equal(runtime.busy, false);
  assert.match(runtime.message, /版本记录已下载/);
});

test("all manuscript export filenames include the project while retaining their existing scope and format", async () => {
  const serverBlob = { marker: "server response bytes" };
  const scenarios = [
    {
      name: "downloadManuscript",
      expectedFilename: /^小说-project-12-单卷-批准稿\.md$/,
      expectedUrl: "http://api/projects/project-12/manuscript?format=md&approved_only=true&volume_id=volume-3",
    },
    {
      name: "downloadCompleteManuscript",
      expectedFilename: /^小说-project-12-全书稿件\.md\.zip$/,
      expectedUrl: "http://api/projects/project-12/manuscript?format=md&complete=true",
    },
    {
      name: "downloadDeliveryPackage",
      expectedFilename: /^小说-project-12-阶段七完整交付包\.zip$/,
      expectedUrl: "http://api/projects/project-12/manuscript/delivery-package?format=md",
    },
  ];

  for (const scenario of scenarios) {
    const anchor = { href: "", download: "", click() {}, remove() {} };
    const urls = [];
    const fetches = [];
    const messages = [];
    const errors = [];
    const handler = variableInitializer(scenario.name);
    const compiledHandler = ts.transpileModule(`exports.run = ${handler.getText(sourceFile)};`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const runtime = {
      exports: {},
      params: { id: "project-12" },
      apiUrl: "http://api",
      URLSearchParams,
      safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
      exportFormat: "md",
      exportVolume: "volume-3",
      approvedOnly: true,
      URL: { createObjectURL(blob) { urls.push(blob); return "blob:project-export"; }, revokeObjectURL() {} },
      document: { createElement() { return anchor; }, body: { appendChild() {} } },
      setTimeout(callback) { callback(); },
      fetch(url) {
        fetches.push(url);
        return Promise.resolve({ ok: true, blob: async () => serverBlob });
      },
      normalizeManuscriptExportBlockers() { throw new Error("successful downloads do not inspect export blockers"); },
      setBusy() {},
      setError(value) { errors.push(value); },
      setMessage(value) { messages.push(value); },
      setDeliveryExportError(value) { errors.push(value); },
      setExportBlockers() {},
      setExportBlockerListLong() {},
    };
    vm.runInNewContext(compiledHandler, runtime);

    await runtime.exports.run();

    assert.deepEqual(fetches, [scenario.expectedUrl], `${scenario.name} keeps its request scope and format`);
    assert.match(anchor.download, scenario.expectedFilename, `${scenario.name} includes the safe project id`);
    assert.deepEqual(urls, [serverBlob], `${scenario.name} still downloads the server response without rewriting it`);
    assert.ok(errors.every((error) => error === ""), `${scenario.name} should only clear stale errors on success`);
  }
});

test("editing downloads the current editor text locally as a project-and-chapter-numbered UTF-8 text file", () => {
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
    params: { id: "project-2" },
    safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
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
  assert.equal(anchor.download, "project-2-第7章-编辑稿.txt");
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

test("formal chapter JSON backup contains the current edit, metadata, and a project-and-chapter-numbered filename", () => {
  const { calls, handler, anchor } = createChapterJsonExport();

  handler();

  assert.equal(calls.blobs.length, 1);
  assert.equal(calls.blobs[0].type, "application/json;charset=utf-8");
  assert.equal(anchor.download, "project-2-第9章-编辑稿.json");
  assert.equal(anchor.href, "blob:chapter-json");
  assert.deepEqual(calls.appended, [anchor]);
  assert.equal(calls.clicked, 1);
  assert.equal(calls.removed, 1);
  const backup = JSON.parse(calls.blobs[0].parts[0]);
  assert.deepEqual(backup, {
    schema_version: "offline-chapter-draft.v1",
    project_id: "project-2",
    plan_chapter_id: "plan-chapter-9",
    chapter_number: 9,
    title: "风暴预警",
    content: "编辑框中的未保存内容🌊",
    saved_at: backup.saved_at,
  });
  assert.ok(Number.isFinite(Date.parse(backup.saved_at)));
  assert.match(calls.messages.at(-1), /当前编辑框内容.*尚未保存/);
  calls.timers[0].callback();
  assert.equal(calls.revoked, "blob:chapter-json");
});

test("formal chapter JSON backup stays local and never calls project APIs", () => {
  const handlerSource = variableInitializer("downloadEditJson").getText(sourceFile);

  assert.doesNotMatch(handlerSource, /\b(?:api|fetch|run)\s*\(/);
  assert.match(source, /<button[^>]*onClick=\{downloadEditJson\}[^>]*>[^<]*<Download size=\{15\} \/>[^<]*(?:JSON|json)[^<]*(?:当前编辑|含当前)/);
});

test("formal chapter JSON backup remains downloadable without a plan chapter", () => {
  const jsonExport = createChapterJsonExport({ planChapter: undefined });

  jsonExport.handler();

  assert.equal(jsonExport.calls.blobs.length, 1);
  const backup = JSON.parse(jsonExport.calls.blobs[0].parts[0]);
  assert.equal(backup.project_id, "project-2");
  assert.equal(Object.prototype.hasOwnProperty.call(backup, "plan_chapter_id"), false);
});

test("oversized formal chapter JSON export is rejected while the TXT download remains available", () => {
  const longText = "x".repeat(500_001);
  const jsonExport = createChapterJsonExport({ editContent: longText });

  jsonExport.handler();

  assert.equal(jsonExport.calls.blobs.length, 0, "oversized JSON backup should not create a download");
  assert.equal(jsonExport.calls.urls.length, 0, "oversized JSON backup should not create an object URL");
  assert.match(jsonExport.calls.errors.at(-1), /500,000 字符.*TXT/);

  let txtDownloadClicked = false;
  const txtExports = {};
  vm.runInNewContext(downloadCompiled, {
    exports: txtExports,
    editContent: longText,
    row: { number: 9 },
    params: { id: "project-2" },
    safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
    Blob: class BlobStub { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL() { return "blob:long-chapter-txt"; }, revokeObjectURL() {} },
    document: {
      createElement() { return { click() { txtDownloadClicked = true; }, remove() {}, set href(_value) {}, set download(_value) {} }; },
      body: { appendChild() {} },
    },
    window: { setTimeout() {} },
  });
  txtExports.downloadEdit();
  assert.equal(txtDownloadClicked, true, "the existing TXT path remains usable over the JSON restore limit");
});

test("formal chapter JSON export is blocked while a file import is in progress", () => {
  const { calls, handler } = createChapterJsonExport({ importingEdit: true });

  handler();

  assert.equal(calls.blobs.length, 0);
  assert.equal(calls.urls.length, 0);
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(calls.messages, []);
  assert.match(source, /onClick=\{downloadEditJson\}[^>]*disabled=\{importingEdit\}/);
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
    params: { id: "project-2" },
    safeOfflineChapterProjectId: helper.safeOfflineChapterProjectId,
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
  assert.equal(anchor.download, "project-2-第7章-版本对比.txt");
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

function compileOfflineProseKeyHandler() {
  let keyHandler;
  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(sourceFile) === "textarea") {
      const attributes = node.attributes.properties;
      const id = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "id");
      if (id?.initializer && ts.isStringLiteral(id.initializer) && id.initializer.text === "offline-chapter-prose") {
        const onKeyDown = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onKeyDown");
        if (onKeyDown?.initializer && ts.isJsxExpression(onKeyDown.initializer)) keyHandler = onKeyDown.initializer.expression;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(keyHandler, "the local offline prose textarea should expose a keyboard save handler");
  const compiledHandler = ts.transpileModule(`exports.handle = ${keyHandler.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = { exports: {}, importingOfflineWriting: false, offlineHasUnsavedChanges: true, saveOfflineWriting: () => runtime.calls.push("local-save"), calls: [] };
  vm.runInNewContext(compiledHandler, runtime);
  return runtime;
}

test("offline prose Ctrl/Cmd+S prevents browser save and calls only the local save handler", () => {
  const runtime = compileOfflineProseKeyHandler();
  const press = (overrides = {}) => runtime.exports.handle({
    key: "s", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false,
    defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: () => runtime.calls.push("prevent"),
    ...overrides,
  });

  press({ ctrlKey: true });
  assert.deepEqual(runtime.calls, ["prevent", "local-save"], "Ctrl+S should prevent browser save and invoke the local save callback");
  runtime.calls.length = 0;
  press({ metaKey: true });
  assert.deepEqual(runtime.calls, ["prevent", "local-save"], "Meta+S should use the same local save callback");
  assert.doesNotMatch(variableInitializer("saveOfflineWriting").getText(sourceFile), /\b(?:api|fetch)\s*\(/, "the shortcut target must remain a local-storage save");
});

test("repeated offline prose Ctrl/Cmd+S prevents browser save without saving twice", () => {
  const runtime = compileOfflineProseKeyHandler();
  runtime.exports.handle({
    key: "s", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, repeat: true,
    defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: () => runtime.calls.push("prevent"),
  });

  assert.deepEqual(runtime.calls, ["prevent"], "a repeated shortcut should prevent the browser action but not repeat persistence");
});

test("offline prose save shortcut ignores unrelated, modified, composing, or handled key events", () => {
  const runtime = compileOfflineProseKeyHandler();
  const press = (overrides = {}) => runtime.exports.handle({
    key: "s", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false,
    defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: () => runtime.calls.push("prevent"),
    ...overrides,
  });
  for (const event of [
    {},
    { ctrlKey: true, shiftKey: true },
    { ctrlKey: true, altKey: true },
    { ctrlKey: true, key: "x" },
    { ctrlKey: true, nativeEvent: { isComposing: true } },
    { ctrlKey: true, defaultPrevented: true },
  ]) {
    runtime.calls.length = 0;
    press(event);
    assert.deepEqual(runtime.calls, [], `ignored event should have no effect: ${JSON.stringify(event)}`);
  }
});

test("offline prose save shortcut prevents default while importing or when the draft is clean", () => {
  const runtime = compileOfflineProseKeyHandler();
  const press = () => runtime.exports.handle({
    key: "s", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, repeat: false,
    defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: () => runtime.calls.push("prevent"),
  });

  runtime.importingOfflineWriting = true;
  press();
  assert.deepEqual(runtime.calls, ["prevent"], "importing should suppress persistence after intercepting the browser shortcut");
  runtime.calls.length = 0;
  runtime.importingOfflineWriting = false;
  runtime.offlineHasUnsavedChanges = false;
  press();
  assert.deepEqual(runtime.calls, ["prevent"], "a clean draft should not be written again");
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

test("offline chapter JSON backup parses the versioned envelope for its chapter", () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const envelope = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "第一段。\n\n第二段🌊",
    saved_at: savedAt,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));

  assert.equal(helper.parseOfflineChapterDraftJsonFile("chapter.json", bytes.byteLength, bytes.buffer, 9), envelope.content);
});

test("offline chapter JSON backup accepts matching project and plan chapter metadata", () => {
  const envelope = {
    schema_version: "offline-chapter-draft.v1",
    project_id: "project-2",
    plan_chapter_id: "plan-chapter-9",
    chapter_number: 9,
    title: "风暴预警",
    content: "带归属的离线正文",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));

  assert.equal(helper.parseOfflineChapterDraftJsonFile(
    "chapter.json", bytes.byteLength, bytes.buffer, 9, "project-2", "plan-chapter-9",
  ), envelope.content);
});

test("offline chapter JSON backup rejects mismatched or partial project ownership metadata", () => {
  const base = {
    schema_version: "offline-chapter-draft.v1",
    project_id: "project-2",
    plan_chapter_id: "plan-chapter-9",
    chapter_number: 9,
    title: "风暴预警",
    content: "带归属的离线正文",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const invalid = [
    { ...base, project_id: "project-other" },
    { ...base, plan_chapter_id: "plan-chapter-8" },
    { ...base, project_id: "" },
    { ...base, plan_chapter_id: "" },
    { ...base, plan_chapter_id: null },
  ];

  for (const value of invalid) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    assert.throws(() => helper.parseOfflineChapterDraftJsonFile(
      "chapter.json", bytes.byteLength, bytes.buffer, 9, "project-2", "plan-chapter-9",
    ), /本机章节备份|格式无效|不属于当前章节/);
  }
});

test("offline chapter JSON backup rejects malformed metadata and a different chapter", () => {
  const base = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "离线正文",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const invalid = [
    "{",
    JSON.stringify({ ...base, schema_version: "offline-chapter-draft.v2" }),
    JSON.stringify({ ...base, chapter_number: 8 }),
    JSON.stringify({ ...base, title: null }),
    JSON.stringify({ ...base, saved_at: "not-a-date" }),
  ];

  for (const raw of invalid) {
    const bytes = new TextEncoder().encode(raw);
    assert.throws(() => helper.parseOfflineChapterDraftJsonFile("chapter.json", bytes.byteLength, bytes.buffer, 9), /本机章节备份|格式无效|不属于当前章节/);
  }
});

test("offline chapter JSON backup enforces the byte and character caps", () => {
  const envelope = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "x".repeat(500_001),
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  assert.throws(() => helper.parseOfflineChapterDraftJsonFile("chapter.json", 5 * 1024 * 1024 + 1, bytes.buffer, 9), /不能超过 5 MiB/);
  assert.throws(() => helper.parseOfflineChapterDraftJsonFile("chapter.json", bytes.byteLength, bytes.buffer, 9), /500,000 字符/);
  assert.throws(() => helper.parseOfflineChapterDraftJsonFile("chapter.txt", bytes.byteLength, bytes.buffer, 9), /只能导入 \.json/);
});

test("full-book JSON import extracts the selected chapter body unchanged", () => {
  const book = syntheticOfflineBook();
  const bytes = new TextEncoder().encode(JSON.stringify(book));

  assert.equal(helper.parseOfflineChapterDraftJsonFile(
    "book.json", bytes.byteLength, bytes.buffer, 9, "project-2", "plan-chapter-9",
  ), book.chapters[8].body);
});

test("full-book JSON import selects by chapter number when backup entries are reordered", () => {
  const book = syntheticOfflineBook();
  const expected = book.chapters[8].body;
  book.chapters.reverse();
  const bytes = new TextEncoder().encode(JSON.stringify(book));

  assert.equal(helper.parseOfflineChapterDraftJsonFile("book.json", bytes.byteLength, bytes.buffer, 9), expected);
});

for (const [name, change] of [
  ["missing selected chapter", (book) => { book.chapters.splice(8, 1); }],
  ["missing another chapter", (book) => { book.chapters.pop(); }],
  ["an extra chapter", (book) => { book.chapters.push({ ...book.chapters[0], number: 13 }); }],
  ["duplicate chapter numbers", (book) => { book.chapters[0].number = 9; }],
  ["malformed chapter body", (book) => { book.chapters[0].body = null; }],
  ["empty selected chapter", (book) => { book.chapters[8].body = ""; }],
  ["whitespace-only selected chapter", (book) => { book.chapters[8].body = " \r\n\t"; }],
]) {
  test(`full-book JSON import rejects ${name}`, () => {
    const book = syntheticOfflineBook();
    change(book);
    const bytes = new TextEncoder().encode(JSON.stringify(book));

    assert.throws(() => helper.parseOfflineChapterDraftJsonFile("book.json", bytes.byteLength, bytes.buffer, 9), /未导入/);
  });
}

for (const size of [5 * 1024 * 1024 + 1, 16 * 1024 * 1024]) {
  test(`full-book JSON import accepts ${size} declared bytes without the single-chapter cap`, () => {
    const book = syntheticOfflineBook();
    const bytes = new TextEncoder().encode(JSON.stringify(book));

    assert.equal(helper.parseOfflineChapterDraftJsonFile("book.json", size, bytes.buffer, 9), book.chapters[8].body);
  });
}

test("chapter JSON and TXT imports still accept their exact 5 MiB boundary", () => {
  const backup = {
    schema_version: "offline-chapter-draft.v1", chapter_number: 9, title: "合成单章",
    content: "合成单章正文", saved_at: "2026-12-10T01:02:03.000Z",
  };
  const json = new TextEncoder().encode(JSON.stringify(backup));
  const txt = new TextEncoder().encode(backup.content);

  assert.deepEqual([
    helper.parseOfflineChapterDraftJsonFile("chapter.json", 5 * 1024 * 1024, json.buffer, 9),
    helper.decodeChapterTextFile("chapter.txt", 5 * 1024 * 1024, txt.buffer),
  ], [backup.content, backup.content]);
});

for (const [name, size, limit] of [
  ["book.json", 16 * 1024 * 1024 + 1, /16 MiB/],
  ["chapter.txt", 5 * 1024 * 1024 + 1, /5 MiB/],
]) {
  test(`chapter editor rejects oversized ${name} before reading file content`, async () => {
    let reads = 0;
    const { events, handler, input } = createChapterEditorImport({
      name, size, arrayBuffer: async () => { reads += 1; return new ArrayBuffer(0); },
    });

    await handler({ currentTarget: input });

    assert.deepEqual({
      reads,
      staged: events.some(([kind]) => kind === "content" || kind === "confirm" || kind === "importing"),
      errorMatches: events.some(([kind, message]) => kind === "error" && limit.test(message)),
    }, { reads: 0, staged: false, errorMatches: true });
  });
}

test("chapter JSON import keeps the 5 MiB schema limit after reading the envelope", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({
    schema_version: "offline-chapter-draft.v1", chapter_number: 9, title: "合成单章",
    content: "应保留原编辑", saved_at: "2026-12-10T01:02:03.000Z",
  }));
  let reads = 0;
  const { events, handler, input } = createChapterEditorImport({
    name: "chapter.json", size: 5 * 1024 * 1024 + 1,
    arrayBuffer: async () => { reads += 1; return bytes.buffer; },
  });

  await handler({ currentTarget: input });

  assert.deepEqual({
    reads,
    staged: events.some(([kind]) => kind === "content" || kind === "confirm"),
    errorMatches: events.some(([kind, message]) => kind === "error" && /5 MiB/.test(message)),
  }, { reads: 1, staged: false, errorMatches: true });
});

test("full-book import over 5 MiB stages only the selected chapter and still requires explicit save", async () => {
  const book = syntheticOfflineBook();
  const bytes = new TextEncoder().encode(JSON.stringify(book));
  const { events, handler, input } = createChapterEditorImport({
    name: "book.json", size: 16 * 1024 * 1024, arrayBuffer: async () => bytes.buffer,
  });

  await handler({ currentTarget: input });

  assert.deepEqual(events.filter(([kind]) => ["content", "api", "fetch", "run", "save"].includes(kind)), [["content", book.chapters[8].body]], "import must stage one chapter without persistence or a server request");
  assert.match(events.filter(([kind]) => kind === "message").at(-1)[1], /第 9 章.*尚未保存.*保存工作稿/);
});

test("a delayed full-book read cannot replace the editor after chapter selection changes", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(syntheticOfflineBook()));
  let finishRead;
  const { events, handler, input, refs } = createChapterEditorImport({
    name: "book.json", size: bytes.byteLength,
    arrayBuffer: () => new Promise((resolve) => { finishRead = () => resolve(bytes.buffer); }),
  });

  const pending = handler({ currentTarget: input });
  refs.currentChapterId.current = "chapter-10";
  refs.chapterLoad.current += 1;
  finishRead();
  await pending;

  assert.deepEqual(events.filter(([kind]) => ["confirm", "content", "api", "fetch", "run", "save"].includes(kind)), []);
});

test("the formal chapter editor imports a matching JSON backup only after validation and confirmation", async () => {
  const backup = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "从 JSON 备份恢复的多段\n\n章节正文🌊",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(backup));
  const { events, handler, input } = createChapterEditorImport({
    name: "chapter-9.json",
    size: bytes.byteLength,
    arrayBuffer: async () => { events.push(["read"]); return bytes.buffer; },
  });

  await handler({ currentTarget: input });

  assert.equal(input.value, "", "the selected file input is reset");
  assert.deepEqual(events.filter(([kind]) => ["read", "confirm", "content", "api", "fetch"].includes(kind)).map(([kind]) => kind), ["read", "confirm", "content"], "the JSON file must validate before replacement confirmation and staging");
  assert.deepEqual(events.filter(([kind]) => kind === "content"), [["content", backup.content]], "the matching backup content should be staged unchanged");
  assert.match(events.filter(([kind]) => kind === "message").at(-1)[1], /JSON.*尚未保存.*保存工作稿/, "the author must be told staging is not a saved draft");
  assert.equal(events.some(([kind]) => kind === "api" || kind === "fetch"), false, "JSON restore is local until the author saves the draft");
});

test("chapter editor rejects mismatched and malformed JSON before confirmation or replacing text", async () => {
  const valid = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "恢复稿",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const invalidBackups = [
    { name: "wrong chapter", value: { ...valid, chapter_number: 8 } },
    { name: "unsupported schema", value: { ...valid, schema_version: "offline-chapter-draft.v2" } },
    { name: "invalid timestamp", value: { ...valid, saved_at: "not-a-date" } },
    { name: "over character limit", value: { ...valid, content: "x".repeat(500_001) } },
  ];

  for (const item of invalidBackups) {
    const bytes = new TextEncoder().encode(JSON.stringify(item.value));
    const { events, handler } = createChapterEditorImport({
      name: `${item.name}.json`, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer,
    });
    await handler({ currentTarget: { files: [{ name: `${item.name}.json`, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }], value: `${item.name}.json` } });

    assert.equal(events.some(([kind]) => kind === "confirm"), false, `${item.name} must be rejected before asking to replace the editor text`);
    assert.equal(events.some(([kind]) => kind === "content"), false, `${item.name} must not replace the current edit`);
    assert.ok(events.some(([kind]) => kind === "error"), `${item.name} should produce an import error`);
    assert.equal(events.some(([kind]) => kind === "api" || kind === "fetch"), false, `${item.name} must not call the server`);
  }
});

test("canceling a valid JSON replacement keeps the formal chapter editor text unchanged", async () => {
  const backup = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "不应替换当前编辑的文本",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(backup));
  const { events, handler } = createChapterEditorImport({
    name: "chapter-9.json", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer,
  }, { window: { confirm() { events.push(["confirm"]); return false; } } });

  await handler({ currentTarget: { files: [{ name: "chapter-9.json", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }], value: "chapter-9.json" } });

  assert.equal(events.filter(([kind]) => kind === "confirm").length, 1, "a valid backup asks once before replacing the unsaved editor text");
  assert.equal(events.some(([kind]) => kind === "content"), false, "cancel must leave the editor's current text untouched");
  assert.equal(events.some(([kind]) => kind === "api" || kind === "fetch"), false);
});

test("a late JSON file read from a previous chapter cannot stage into the new chapter editor", async () => {
  const backup = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "已过期章节的正文",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(backup));
  let finishRead;
  const file = {
    name: "chapter-9.json",
    size: bytes.byteLength,
    arrayBuffer: () => new Promise((resolve) => { finishRead = () => resolve(bytes.buffer); }),
  };
  const { events, handler, refs } = createChapterEditorImport(file, {
    window: { confirm() { events.push(["confirm"]); throw new Error("stale imports must not prompt"); } },
  });

  const pending = handler({ currentTarget: { files: [file], value: file.name } });
  refs.currentChapterId.current = "chapter-10";
  refs.chapterLoad.current += 1;
  finishRead();
  await pending;

  assert.equal(events.some(([kind]) => kind === "confirm" || kind === "content"), false, "an obsolete chapter import must not prompt or replace new editor text");
});

test("formal chapter edit file picker accepts JSON and keeps explicit save guidance", () => {
  assert.match(source, /<input ref=\{editImportInput\} type="file" accept="\.txt,\.json,text\/plain,application\/json"[^>]*onChange=\{importEdit\}/);
  assert.match(source, /本机 JSON 备份.*尚未保存.*保存工作稿/);
  assert.match(source, /setEditContent\(content\);[\s\S]*setMessage\(`\$\{isJsonBackup \? "本机 JSON 备份"/);
  assert.match(source, /currentChapterId\.current !== importChapterId[\s\S]*chapterLoad\.current !== importLoadId/);
});

test("offline chapter JSON import validates before confirming and stages only for the matching chapter", async () => {
  const events = [];
  const backup = {
    schema_version: "offline-chapter-draft.v1",
    chapter_number: 9,
    title: "风暴预警",
    content: "从 JSON 恢复的离线稿",
    saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(backup));
  let storageWrites = 0;
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-9", number: 9 }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "已有内容", params: { id: "project-2" }, chapterLoad: { current: 4 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-9", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile, parseOfflineChapterDraftJsonFile: helper.parseOfflineChapterDraftJsonFile, chapterCharacterCount: helper.chapterCharacterCount,
    window: { confirm() { events.push("confirm"); return true; }, localStorage: { setItem() { storageWrites += 1; } } },
    setImportingOfflineWriting() {}, setOfflineError(value) { events.push(["error", value]); }, setOfflineMessage(value) { events.push(["message", value]); },
    setOfflineContent(value) { events.push(["content", value]); }, setOfflineImportPendingSave(value) { events.push(["pending", value]); },
  });
  const input = { files: [{ name: "chapter-9.json", size: bytes.byteLength, arrayBuffer: async () => { events.push("read"); return bytes.buffer; } }], value: "chapter-9.json" };

  await importFile({ currentTarget: input });

  assert.deepEqual(events.filter((event) => typeof event === "string" || Array.isArray(event) && ["content", "pending"].includes(event[0])).map((event) => Array.isArray(event) ? event[0] : event), ["read", "confirm", "content", "pending"], "JSON must validate, confirm replacement, then stage as unsaved content");
  assert.ok(events.some((event) => Array.isArray(event) && event[0] === "content" && event[1] === backup.content));
  assert.ok(events.some((event) => Array.isArray(event) && event[0] === "pending" && event[1] === true));
  assert.equal(storageWrites, 0, "JSON import must not write localStorage before explicit save");
  assert.equal(input.value, "", "the selected file input resets after import");
});

test("offline chapter JSON import rejects a different chapter before asking to replace content", async () => {
  let confirmations = 0;
  const errors = [];
  const bytes = new TextEncoder().encode(JSON.stringify({
    schema_version: "offline-chapter-draft.v1", chapter_number: 8, title: "其他章节",
    content: "错误章节正文", saved_at: "2026-12-10T01:02:03.000Z",
  }));
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-9", number: 9 }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "应保留的当前稿", params: { id: "project-2" }, chapterLoad: { current: 4 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-9", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile, parseOfflineChapterDraftJsonFile: helper.parseOfflineChapterDraftJsonFile, chapterCharacterCount: helper.chapterCharacterCount,
    window: { confirm() { confirmations += 1; return true; } }, setImportingOfflineWriting() {},
    setOfflineError(value) { errors.push(value); }, setOfflineMessage() {}, setOfflineContent() { throw new Error("wrong chapter must not stage"); }, setOfflineImportPendingSave() { throw new Error("wrong chapter must not stage"); },
  });

  await importFile({ currentTarget: { files: [{ name: "chapter-8.json", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }], value: "chapter-8.json" } });

  assert.equal(confirmations, 0, "chapter mismatch must fail before replacement confirmation");
  assert.match(errors.at(-1), /未更改/, "a chapter-mismatched backup must show that current content was preserved");
});

test("canceling offline chapter JSON replacement preserves the current editor and local backup", async () => {
  let confirmations = 0;
  let storageWrites = 0;
  let contentWrites = 0;
  const envelope = {
    schema_version: "offline-chapter-draft.v1", chapter_number: 9, title: "风暴预警",
    content: "被取消的替换稿", saved_at: "2026-12-10T01:02:03.000Z",
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-9", number: 9 }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "需要保留的现有稿", params: { id: "project-2" }, chapterLoad: { current: 4 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-9", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile, parseOfflineChapterDraftJsonFile: helper.parseOfflineChapterDraftJsonFile, chapterCharacterCount: helper.chapterCharacterCount,
    window: { confirm() { confirmations += 1; return false; }, localStorage: { setItem() { storageWrites += 1; } } },
    setImportingOfflineWriting() {}, setOfflineError() {}, setOfflineMessage() {}, setOfflineContent() { contentWrites += 1; }, setOfflineImportPendingSave() { contentWrites += 1; },
  });

  await importFile({ currentTarget: { files: [{ name: "chapter-9.json", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }], value: "chapter-9.json" } });

  assert.equal(confirmations, 1, "valid JSON replacement asks once before replacing existing content");
  assert.equal(contentWrites, 0, "cancel leaves the current editor content and pending-save state untouched");
  assert.equal(storageWrites, 0, "cancel leaves the existing local backup untouched");
});

test("offline chapter JSON export includes project and chapter identity and preserves its envelope", () => {
  let exportedBlob;
  let exportedName = "";
  const errors = [];
  const handler = compileHandler("downloadOfflineWritingJson", "planChapter, offlineWriting, importingOfflineWriting, offlineContent, params, safeOfflineChapterProjectId, chapterCharacterCount, Blob, URL, document, window, setOfflineError, setOfflineMessage", {
    planChapter: { id: "plan-chapter-9", number: 9, title: "风暴预警" }, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "编辑框中的未保存内容", chapterCharacterCount: helper.chapterCharacterCount,
    Blob: class BlobStub { constructor(parts, options) { this.parts = parts; this.options = options; exportedBlob = this; } },
    URL: { createObjectURL(blob) { exportedBlob = blob; return "blob:offline-backup"; }, revokeObjectURL() {} },
    document: { body: { appendChild() {} }, createElement() { return { click() {}, remove() {}, set download(value) { exportedName = value; }, set href(_value) {} }; } },
    window: { setTimeout(callback) { callback(); } }, setOfflineError(value) { errors.push(value); }, setOfflineMessage() {},
  });

  handler(
    { id: "plan-chapter-9", number: 9, title: "风暴预警" }, true, false, "编辑框中的未保存内容", { id: "project-2" }, helper.safeOfflineChapterProjectId, helper.chapterCharacterCount,
    class BlobStub { constructor(parts, options) { this.parts = parts; this.options = options; exportedBlob = this; } },
    { createObjectURL(blob) { exportedBlob = blob; return "blob:offline-backup"; }, revokeObjectURL() {} },
    { body: { appendChild() {} }, createElement() { return { click() {}, remove() {}, set download(value) { exportedName = value; }, set href(_value) {} }; } },
    { setTimeout(callback) { callback(); } }, (value) => errors.push(value), () => {},
  );

  assert.deepEqual(errors, [""], "a successful export clears any stale error");
  const result = JSON.parse(exportedBlob.parts[0]);
  assert.equal(exportedName, "project-2-第9章-本机离线稿.json");
  assert.equal(exportedBlob.options.type, "application/json;charset=utf-8");
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    schema_version: "offline-chapter-draft.v1", project_id: "project-2", plan_chapter_id: "plan-chapter-9", chapter_number: 9, title: "风暴预警",
    content: "编辑框中的未保存内容", saved_at: result.saved_at,
  });
  assert.ok(Number.isFinite(Date.parse(result.saved_at)));
  assert.doesNotMatch(variableInitializer("downloadOfflineWritingJson").getText(sourceFile), /\b(?:api|fetch)\s*\(/, "JSON backup export must stay local");
});

test("offline chapter export project IDs are safe, have an empty fallback, and distinguish same-number chapters", () => {
  const first = helper.safeOfflineChapterProjectId("project/alpha");
  const second = helper.safeOfflineChapterProjectId("project:beta");
  const unsafe = helper.safeOfflineChapterProjectId("../../私有\u005c项目");
  const empty = helper.safeOfflineChapterProjectId("");

  assert.equal(first, "project-alpha");
  assert.equal(second, "project-beta");
  assert.notEqual(`第9章-${first}.json`, `第9章-${second}.json`, "same chapter numbers from different projects must have distinct names");
  assert.equal(unsafe, "project");
  assert.equal(empty, "project");
  assert.match(unsafe, /^[a-zA-Z0-9_-]+$/);
});

test("offline writing TXT import validates, confirms replacement, and stages without writing", async () => {
  const events = [];
  const bytes = new TextEncoder().encode("导入的离线修订稿");
  const file = { name: "revision.txt", size: bytes.byteLength, arrayBuffer: async () => { events.push(["read"]); return bytes.buffer; } };
  let storageWrites = 0;
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-9" }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "已有本机稿", params: { id: "project-2" }, chapterLoad: { current: 4 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-9", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile, chapterCharacterCount: helper.chapterCharacterCount,
    window: { confirm() { events.push(["confirm"]); return true; }, localStorage: { setItem() { storageWrites += 1; } } },
    setImportingOfflineWriting(value) { events.push(["importing", value]); },
    setOfflineError(value) { events.push(["error", value]); }, setOfflineMessage(value) { events.push(["message", value]); },
    setOfflineContent(value) { events.push(["content", value]); },
    setOfflineImportPendingSave(value) { events.push(["pending-save", value]); },
  });
  const input = { files: [file], value: "revision.txt" };

  await importFile({ currentTarget: input });

  assert.equal(input.value, "", "the file picker resets after selection");
  assert.deepEqual(events.find(([kind]) => kind === "confirm") && events.filter(([kind]) => ["read", "confirm", "content"].includes(kind)).map(([kind]) => kind), ["read", "confirm", "content"], "the file must validate before replacement confirmation and staging");
  assert.ok(events.some(([kind, value]) => kind === "content" && value === "导入的离线修订稿"));
  assert.ok(events.some(([kind, value]) => kind === "pending-save" && value === true), "the imported text is marked pending even when it equals the currently saved text");
  assert.equal(events.some(([kind]) => kind === "saved-content"), false, "import must not mark the text as saved");
  assert.equal(storageWrites, 0, "importing stages text only; it does not write localStorage");
  const saveSource = variableInitializer("saveOfflineWriting").getText(sourceFile);
  assert.ok(saveSource.indexOf("window.localStorage.setItem") < saveSource.indexOf("setOfflineImportPendingSave(false)"), "explicit local save clears the pending marker only after storage succeeds");
});

test("canceling offline TXT replacement preserves editor content and local storage", async () => {
  const events = [];
  const bytes = new TextEncoder().encode("另一份稿件");
  const file = { name: "replacement.txt", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
  let storageWrites = 0;
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-3" }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "保留的本机稿", params: { id: "project-2" }, chapterLoad: { current: 1 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-3", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile,
    window: { confirm() { return false; }, localStorage: { setItem() { storageWrites += 1; } } },
    setImportingOfflineWriting() {}, setOfflineError(value) { events.push(["error", value]); }, setOfflineMessage() {},
    setOfflineContent(value) { events.push(["content", value]); }, setOfflineImportPendingSave(value) { events.push(["pending-save", value]); },
  });

  await importFile({ currentTarget: { files: [file], value: "replacement.txt" } });

  assert.equal(events.some(([kind]) => kind === "content" || kind === "pending-save"), false, "cancel must not stage or mark the replacement");
  assert.equal(storageWrites, 0, "cancel must not write localStorage");
});

test("invalid offline TXT import is rejected before confirmation without changing content", async () => {
  const events = [];
  let confirmations = 0;
  const file = { name: "invalid.txt", size: 1, arrayBuffer: async () => new Uint8Array([0xff]).buffer };
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-3" }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "保留的本机稿", params: { id: "project-2" }, chapterLoad: { current: 1 },
    offlineImportGeneration: { current: 0 }, currentOfflineWritingTarget: { current: { projectId: "project-2", planChapterId: "plan-chapter-3", active: true } },
    decodeChapterTextFile: helper.decodeChapterTextFile, window: { confirm() { confirmations += 1; return true; } },
    setImportingOfflineWriting() {}, setOfflineError(value) { events.push(["error", value]); }, setOfflineMessage() {},
    setOfflineContent(value) { events.push(["content", value]); }, setOfflineImportPendingSave(value) { events.push(["pending-save", value]); },
  });

  await importFile({ currentTarget: { files: [file], value: "invalid.txt" } });

  assert.equal(confirmations, 0, "invalid UTF-8 is rejected before asking to replace existing text");
  assert.equal(events.some(([kind]) => kind === "content" || kind === "pending-save"), false);
  assert.match(events.filter(([kind]) => kind === "error").at(-1)[1], /未更改/, "an invalid backup must produce a visible preservation error");
});

test("late offline TXT import from a previous chapter cannot stage content", async () => {
  const events = [];
  let resolveBuffer;
  const bytes = new TextEncoder().encode("过期章节的内容");
  const file = { name: "late.txt", size: bytes.byteLength, arrayBuffer: () => new Promise((resolve) => { resolveBuffer = () => resolve(bytes.buffer); }) };
  const generation = { current: 0 };
  const target = { current: { projectId: "project-2", planChapterId: "plan-chapter-3", active: true } };
  const chapterLoad = { current: 1 };
  const importFile = compileEventHandler("importOfflineWriting", {
    planChapter: { id: "plan-chapter-3" }, chapterId: null, offlineWriting: true, importingOfflineWriting: false,
    offlineContent: "当前章节稿", params: { id: "project-2" }, chapterLoad,
    offlineImportGeneration: generation, currentOfflineWritingTarget: target,
    decodeChapterTextFile: helper.decodeChapterTextFile,
    window: { confirm() { throw new Error("stale response must not prompt for replacement"); } },
    setImportingOfflineWriting() {}, setOfflineError(value) { events.push(["error", value]); }, setOfflineMessage() {},
    setOfflineContent(value) { events.push(["content", value]); }, setOfflineImportPendingSave(value) { events.push(["pending-save", value]); },
  });

  const pending = importFile({ currentTarget: { files: [file], value: "late.txt" } });
  target.current = { projectId: "project-2", planChapterId: "plan-chapter-4", active: true };
  chapterLoad.current += 1;
  generation.current += 1;
  resolveBuffer();
  await pending;

  assert.equal(events.some(([kind]) => kind === "content" || kind === "pending-save"), false, "an old chapter response cannot touch the current editor");
});

test("chapter TXT selection stages editor text locally and requires explicit save", () => {
  const start = source.indexOf("const importEdit = async (event: ChangeEvent<HTMLInputElement>) => {");
  const end = source.indexOf("const downloadManuscript = async () => {", start);
  assert.ok(start >= 0 && end > start, "the file selection handler should remain a bounded operation");
  const handler = source.slice(start, end);
  assert.match(handler, /if \(!file \|\| !canImportEdit \|\| !editBase \|\| !chapterId(?: \|\| !row)?\) return;/);
  assert.match(handler, /hasUnsavedChanges && !window\.confirm\(/);
  assert.doesNotMatch(handler, /\b(?:api|fetch|run|saveEdit)\s*\(/);
  assert.ok(handler.indexOf("decodeChapterTextFile(") < handler.indexOf("setEditContent(content)"), "validate the local file before staging it in the editor");
  assert.match(handler, /setMessage\(`\$\{isJsonBackup \? "本机 JSON 备份" : "本地 TXT"\} 已载入第 \$\{importChapterNumber\} 章编辑框；内容尚未保存/);
  assert.match(source, /const saveEdit = async \(\) => \{[\s\S]*await run\(`\/projects\/\$\{params\.id\}\/chapters\/\$\{chapterId\}\/writer\/edit`/);
});

test("chapter TXT import is hidden for historical restore drafts", () => {
  assert.match(source, /const canImportEdit = Boolean\(/);
  assert.match(source, /\{canImportEdit && <>[\s\S]*type="file" accept="\.txt,\.json,text\/plain,application\/json"[^>]*onChange=\{importEdit\}/);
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
  assert.match(source, /const selectChapter = \(number: number, alreadyConfirmed = false(?:, preserveExportBlockers = false)?\) => \{ if \(!alreadyConfirmed && !leaveEditor\(\)\) return;/);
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
  assert.match(source, /const chapterListFilterActive = Boolean\(chapterFilter\.trim\(\) \|\| chapterQualityFilter !== "all" \|\| onlyMissingProse\)/);
  assert.match(source, /\{chapterListFilterActive \? `\$\{filteredChapters\.length\} \/ \$\{evaluation\.chapters\.length\} 章`/);
  assert.match(source, /id="chapter-missing-prose" type="checkbox" checked=\{onlyMissingProse\}/);
  assert.match(source, /selectedNumber !== null && chapterListFilterActive && !filteredChapters\.some\(\(item\) => item\.number === selectedNumber\)/);
  assert.match(source, /没有尚无正文的章节。|没有符合筛选条件的章节。/);
  assert.match(source, /setChapterFilter\(""\); setChapterQualityFilter\("all"\); setOnlyMissingProse\(false\)/, "clear filter should reset search, quality, and missing-prose selections");
});

test("quality, search, and missing-prose filters intersect on effective chapter status", () => {
  const rows = [
    { number: 1, title: "Storm passed", quality_status: "PASS", chapter: { word_count: 0 } },
    { number: 2, title: "Storm blocked", quality_status: "BLOCKED", chapter: { word_count: 0 } },
    { number: 3, title: "Storm unassessed", chapter: null },
    { number: 4, title: "Tide passed", quality_status: "PASS", chapter: { word_count: 30 } },
  ];

  assert.deepEqual(JSON.parse(JSON.stringify(filterChapters(rows, "storm", true, "not-passed").map((item) => item.number))), [2, 3]);
  assert.deepEqual(JSON.parse(JSON.stringify(filterChapters(rows, "storm", true, "passed").map((item) => item.number))), [1]);
});

test("quality filter is labeled, offers all three states, and participates in hidden-selection feedback", () => {
  assert.match(source, /<label htmlFor="chapter-quality-filter">质量状态<\/label>/);
  assert.match(source, /<select id="chapter-quality-filter" value=\{chapterQualityFilter\} onChange=\{\(event\) => setChapterQualityFilter\(event\.target\.value as "all" \| "not-passed" \| "passed"\)\}>/);
  assert.match(source, /<option value="all">全部<\/option><option value="not-passed">尚未通过<\/option><option value="passed">已通过<\/option>/);
  assert.match(source, /selectedNumber !== null && chapterListFilterActive && !filteredChapters\.some\(\(item\) => item\.number === selectedNumber\)/);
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

test("stale quality assessments cannot locate findings in the current draft", () => {
  assert.match(source, /const qualityFindingsCanLocateDraft = findingsMatchDraft && !qualityAssessmentIsStale/);
  const handlerStart = source.indexOf("const locateFinding = (finding: any) => {");
  const handlerEnd = source.indexOf("\n  const ", handlerStart + 1);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, "finding location should remain a bounded handler");
  assert.match(source.slice(handlerStart, handlerEnd), /!qualityFindingsCanLocateDraft/);
  assert.match(source, /span && qualityAssessmentIsStale \? <small>质量评估已过期，请先对当前稿重新运行质量检查后再定位。/);
  assert.match(source, /span && isCurrentDraft && qualityFindingsCanLocateDraft \? <button/);
});

test("stale literary evidence cannot offer a current-draft location button", () => {
  const evidenceStart = source.indexOf("const statusClass = evidence.status");
  const evidenceEnd = source.indexOf("pendingEventEvidenceOnly", evidenceStart);
  assert.ok(evidenceStart >= 0 && evidenceEnd > evidenceStart, "literary evidence rows should remain a bounded rendering section");
  const evidence = source.slice(evidenceStart, evidenceEnd);

  assert.match(evidence, /evidence\.span && isCurrentDraft && qualityAssessmentIsStale \? <small>质量评估已过期，请先对当前稿重新运行质量检查后再定位。/);
  assert.match(evidence, /evidence\.span && isCurrentDraft && qualityFindingsCanLocateDraft \? <button/);
  assert.doesNotMatch(evidence, /evidence\.span && isCurrentDraft \? <button/, "a span in the current draft must still pass the freshness gate");
  assert.match(evidence, /evidence\.span && !isCurrentDraft \? <small>证据对应历史稿；恢复为工作稿后可定位编辑。/);
});

test("quality findings expose a labeled severity filter with all five levels and default to all", () => {
  assert.match(source, /const \[qualityFindingSeverity, setQualityFindingSeverity\] = useState<"ALL" \| "BLOCKING" \| "MAJOR" \| "MINOR" \| "INFO">\("ALL"\)/);
  assert.match(source, /<select aria-label="筛选审阅意见严重级别" value=\{qualityFindingSeverity\} onChange=\{\(event\) => setQualityFindingSeverity\(event\.target\.value as typeof qualityFindingSeverity\)\}>/);
  assert.match(source, /<option value="ALL">全部<\/option><option value="BLOCKING">必须修改<\/option><option value="MAJOR">建议修复<\/option><option value="MINOR">小建议<\/option><option value="INFO">参考<\/option>/);
});

test("severity filtering is local, displays only matching findings, and explains an empty result", () => {
  const filterStart = source.indexOf("const visibleQualityFindings = useMemo(() => qualityFindings.filter(");
  const filterEnd = source.indexOf("const qualityFreshness", filterStart);
  assert.ok(filterStart >= 0 && filterEnd > filterStart, "severity filtering should stay a local memoized projection");
  const filter = source.slice(filterStart, filterEnd);
  assert.match(filter, /qualityFindings\.filter\(\(finding\)/);
  assert.match(filter, /qualityFindingSeverity !== "ALL" && severity !== qualityFindingSeverity/);
  assert.doesNotMatch(filter, /\bapi\s*\(/, "changing severity should not request assessment data");
  assert.match(filter, /qualityFindingSearch\.trim\(\)\.toLocaleLowerCase\(\)/);
  assert.match(filter, /finding\.(message|excerpt|rule_code)/);
  assert.match(source, /qualityFindingSearch\.trim\(\) \? "没有匹配的审阅意见。" : "没有符合此等级的审阅意见。"/);
  assert.match(source, /visibleQualityFindings\.map\(\(finding\)/, "visible cards should render from the filtered findings");
});

test("finding search matches message, excerpt, and rule code, with blank input retaining the severity-filtered list", () => {
  const filterFindings = compileVisibleQualityFindings();
  const findings = [
    { id: "message-match", severity: "BLOCKING", message: "警报逻辑前后矛盾", excerpt: "主角查看控制台。", rule_code: "FACT-01" },
    { id: "excerpt-match", severity: "MAJOR", message: "信息交代不足", excerpt: "潮汐警报互相矛盾", rule_code: "POV-02" },
    { id: "rule-match", severity: "MINOR", message: "可调整节奏", excerpt: "工程师停下脚步。", rule_code: "STYLE-TIDE-7" },
    { id: "other-severity", severity: "INFO", message: "无关参考", excerpt: "海面平静。", rule_code: "INFO-01" },
  ];

  assert.deepEqual(
    JSON.parse(JSON.stringify(filterFindings(findings, "ALL", "逻辑前后").map((finding) => finding.id))),
    ["message-match"],
    "finding message text should be searchable",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(filterFindings(findings, "ALL", "警报互相矛盾").map((finding) => finding.id))),
    ["excerpt-match"],
    "quoted excerpt text should be searchable",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(filterFindings(findings, "ALL", "style-tide").map((finding) => finding.id))),
    ["rule-match"],
    "rule code search should ignore English letter case",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(filterFindings(findings, "MAJOR", "   ").map((finding) => finding.id))),
    ["excerpt-match"],
    "blank search should leave the selected severity filter in effect",
  );
});

test("finding search remains combined with severity and can clear a no-match query", () => {
  const filterFindings = compileVisibleQualityFindings();
  const findings = [
    { id: "blocking", severity: "BLOCKING", message: "控制台证据缺失", excerpt: "缺少记录", rule_code: "EVIDENCE-1" },
    { id: "major", severity: "MAJOR", message: "控制台细节需要补充", excerpt: "补充细节", rule_code: "STYLE-2" },
  ];

  assert.deepEqual(
    JSON.parse(JSON.stringify(filterFindings(findings, "BLOCKING", "控制台").map((finding) => finding.id))),
    ["blocking"],
    "matching query results must still honor severity",
  );
  assert.deepEqual(filterFindings(findings, "ALL", "not present"), [], "an unmatched query should produce no findings");
  const sectionStart = source.indexOf('<SectionCard title="逐条审阅意见"');
  const sectionEnd = source.indexOf("</SectionCard>", sectionStart);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, "review findings should retain a bounded search section");
  const section = source.slice(sectionStart, sectionEnd);
  assert.match(section, /type="search"[^>]*aria-label="搜索审阅意见"|aria-label="搜索审阅意见"[^>]*type="search"/);
  assert.match(section, /没有匹配的审阅意见/);
  assert.match(section, /onClick=\{\(\) => setQualityFindingSearch\(""\)\}>清除搜索/,
    "the no-match state should offer a way to clear the query");
});

test("selecting another chapter resets the findings severity filter without adding a request", () => {
  const start = source.indexOf("const selectChapter = (");
  const end = source.indexOf("\n  useEffect", start);
  assert.ok(start >= 0 && end > start, "chapter selection should remain a bounded handler");
  const select = source.slice(start, end);
  assert.match(select, /setQualityFindingSeverity\("ALL"\)/);
  assert.match(select, /setQualityFindingSearch\(""\)/, "changing chapter should clear its previous finding query");
  assert.doesNotMatch(select, /\bapi\s*\(/, "resetting the local filter should not add a request");
});

test("loading chapter context resets severity before handling absent chapters or requesting details", () => {
  const start = source.indexOf("const loadChapterData = async (selectedRow = row) => {");
  const end = source.indexOf("\n  const previewWriter", start);
  assert.ok(start >= 0 && end > start, "chapter-context loading should remain a bounded operation");
  const loadChapterData = source.slice(start, end);
  const reset = loadChapterData.indexOf('setQualityFindingSeverity("ALL")');
  const searchReset = loadChapterData.indexOf('setQualityFindingSearch("")');
  const emptyChapter = loadChapterData.indexOf("if (!selectedChapterId)");
  const requests = loadChapterData.indexOf("await Promise.all(");
  assert.ok(reset >= 0 && searchReset >= 0 && emptyChapter > reset && emptyChapter > searchReset && requests > reset && requests > searchReset,
    "every new chapter/project loading context should clear severity and query before early return or reads");
});

test("whole-book literary evidence export requires and maps current assessment findings details", () => {
  const handler = source.slice(source.indexOf('const downloadLiteraryQualityReport = async (format: "json" | "md" = "json") => {'), source.indexOf("if (!evaluation && !error) return <LoadingState />;"));
  assert.match(handler, /if \(!currentAssessment\) return \[item\.number, \{ \.\.\.quality, assessment_findings_status: "NO_ASSESSMENT" \}\] as const/);
  assert.match(handler, /quality\/assessments\/\$\{currentAssessment\.id\}/);
  assert.match(handler, /!Array\.isArray\(detail\.findings\)/, "a summary or incomplete detail response must not be exported as complete");
  assert.match(handler, /assessment_findings_status: detail\.findings\.length \? "AVAILABLE" : "EMPTY",\s*assessment_findings: detail\.findings/);
  assert.ok(handler.indexOf("!Array.isArray(detail.findings)") < handler.indexOf("assessment_findings: detail.findings"), "validate the details before adding them to the export map");
  assert.ok(handler.indexOf("assessment_findings: detail.findings") < handler.indexOf("buildLiteraryQualityReport(params.id, evaluation!, qualityByChapter)"), "the report builder must receive validated assessment details");
});

test("formal timeline errors expand safe details and link to this project's continuity review", () => {
  assert.match(source, /const timelineErrors = summarizeTimelineErrors\(evaluation\?\.continuity\?\.timeline_errors\)/);
  assert.match(source, /timelineErrors\.total > 0 && <div className="preview-warning" role="alert">/);
  assert.match(source, /正式历史时间线存在 \{timelineErrors\.total\} 个错误/);
  assert.match(source, /<details><summary>查看时间线错误<\/summary>/);
  assert.match(source, /timelineErrors\.items\.map\(\(item, index\) =>/);
  assert.match(source, /item\.label/);
  assert.match(source, /item\.sceneId \|\| "未提供"/);
  assert.match(source, /item\.sequence \?\? "未知"/);
  assert.match(source, /timelineErrors\.remaining > 0/);
  assert.match(source, /href=\{`\/projects\/\$\{params\.id\}\/continuity`\}>查看连续性检查<\/Link>/);
  assert.doesNotMatch(source.slice(source.indexOf("timelineErrors.total > 0"), source.indexOf("timelineWarnings.length > 0")), /item\.code|error\.code/);
});

test("formal timeline-error rows offer a scene link only after validating the scene id", () => {
  const start = source.indexOf("timelineErrors.items.map((item, index) => {");
  const end = source.indexOf("</div>{timelineErrors.remaining", start);
  assert.ok(start >= 0 && end > start, "timeline-error rows should remain a bounded, testable rendering section");
  const section = source.slice(start, end);
  assert.match(section, /const sceneHref = continuitySceneHref\(params\.id, item\.sceneId\)/);
  assert.ok(section.includes("{sceneHref ? <> · <Link href={sceneHref}>定位场景事件</Link></> : null}"));
  assert.doesNotMatch(section, /href=.*item\.sceneId/, "raw scene ids should not be interpolated into a URL");
});

function approvalConfirmationGroup() {
  let match;
  const visit = (node) => {
    if (match) return;
    if (ts.isJsxElement(node) && node.getText(sourceFile).includes("批准正式稿确认")) {
      const label = node.openingElement.attributes.properties.find((item) =>
        ts.isJsxAttribute(item) && item.name.getText(sourceFile) === "aria-label");
      if (label) match = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(match, "chapter approval should expose an explicit confirmation group");
  return match;
}

function findChapterButton(label, root = sourceFile, clickHandlerName) {
  let match;
  const visit = (node) => {
    if (match) return;
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") {
      const text = node.getText(sourceFile);
      if (text.includes(label)) {
        const onClick = buttonClickExpression(node);
        if (!clickHandlerName || onClick.getText(sourceFile) === clickHandlerName) match = node;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  assert.ok(match, `chapter approval UI should expose the ${label} button`);
  return match;
}

function buttonClickExpression(button) {
  const attribute = button.openingElement.attributes.properties.find((item) =>
    ts.isJsxAttribute(item) && item.name.getText(sourceFile) === "onClick");
  assert.ok(attribute?.initializer && ts.isJsxExpression(attribute.initializer), "approval buttons should expose a testable click handler");
  return attribute.initializer.expression;
}

function compileApprovalFlow(options = {}) {
  const state = { busy: options.busy ?? false, errors: [], messages: [], approvalConfirmation: [] };
  const calls = { requests: [], pending: [], loads: 0, loadedChapterContexts: [] };
  const deferredRequest = () => {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
    return { promise, resolve, reject };
  };
  class ApiError extends Error {}
  const context = {
    params: { id: "project-a" },
    chapterId: "chapter-9",
    currentChapterId: { current: "chapter-9" },
    actionGeneration: { current: 0 },
    approvalRequest: { current: null },
    quality: options.quality || { effective_status: "PASS", current_assessment: { id: "assessment-9" } },
    isCurrentDraft: options.isCurrentDraft ?? true,
    approvalConfirmation: { projectId: "project-a", chapterId: "chapter-9", assessmentId: "assessment-9" },
    approvalConfirmationIsCurrent: options.confirmationIsCurrent ?? true,
    busy: state.busy,
    setBusy(value) { state.busy = value; },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    setApprovalConfirmation(value) { state.approvalConfirmation.push(value); },
    api(url, requestOptions) {
      const request = deferredRequest();
      calls.requests.push({ url, options: requestOptions });
      calls.pending.push(request);
      return request.promise;
    },
    load() {
      calls.loads += 1;
      return Promise.resolve({ chapters: [{ chapter: { id: "chapter-9" } }] });
    },
    loadChapterData(row) { calls.loadedChapterContexts.push(row); return Promise.resolve(); },
    Promise,
    ApiError,
  };
  const names = ["run", "approve", "requestApprovalConfirmation", "confirmApproval"];
  const compiledSource = names.map((name) => `const ${name} = ${variableInitializer(name).getText(sourceFile)};`).join("\n")
    + "\nexports.requestApprovalConfirmation = requestApprovalConfirmation; exports.confirmApproval = confirmApproval; exports.ApiError = ApiError;";
  const compiled = ts.transpileModule(compiledSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const handlers = {};
  vm.runInNewContext(compiled, { exports: handlers, ...context });
  return { handlers, calls, state };
}

function compileButtonClick(expression, globals) {
  const compiled = ts.transpileModule(`exports.click = ${expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const handlers = {};
  vm.runInNewContext(compiled, { exports: handlers, ...globals });
  return handlers.click;
}

async function flushApprovalPromises() {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

test("the PASS approval action opens confirmation without sending the approval request", () => {
  const flow = compileApprovalFlow();
  const approvalButton = findChapterButton("批准为正式稿", sourceFile, "requestApprovalConfirmation");
  assert.equal(buttonClickExpression(approvalButton).getText(sourceFile), "requestApprovalConfirmation");
  assert.match(source, /quality\?\.effective_status === "PASS" && quality\.current_assessment\?\.id && isCurrentDraft/,
    "approval remains available only for a PASS assessment tied to the current draft");

  flow.handlers.requestApprovalConfirmation();

  assert.equal(flow.calls.requests.length, 0, "opening the confirmation must not call the approval endpoint");
  assert.deepEqual(JSON.parse(JSON.stringify(flow.state.approvalConfirmation.at(-1))), {
    projectId: "project-a",
    chapterId: "chapter-9",
    assessmentId: "assessment-9",
  });
});

test("approval confirmation is unavailable for non-PASS, missing-assessment, stale-draft, or busy states", () => {
  const cases = [
    { name: "non-PASS", quality: { effective_status: "STALE", current_assessment: { id: "assessment-9" } } },
    { name: "missing assessment id", quality: { effective_status: "PASS", current_assessment: {} } },
    { name: "stale draft", isCurrentDraft: false },
    { name: "busy action", busy: true },
  ];

  for (const scenario of cases) {
    const flow = compileApprovalFlow(scenario);
    flow.handlers.requestApprovalConfirmation();
    assert.deepEqual(flow.state.approvalConfirmation, [], `${scenario.name} must not open confirmation`);
    assert.equal(flow.calls.requests.length, 0, `${scenario.name} must not submit an approval request`);
  }
});

test("canceling approval confirmation closes it without sending a request", () => {
  const flow = compileApprovalFlow();
  const cancelButton = findChapterButton("取消", approvalConfirmationGroup());
  const cancel = compileButtonClick(buttonClickExpression(cancelButton), {
    setApprovalConfirmation(value) { flow.state.approvalConfirmation.push(value); },
  });

  cancel();

  assert.deepEqual(flow.state.approvalConfirmation, [null]);
  assert.equal(flow.calls.requests.length, 0);
});

test("only explicit approval confirmation sends one POST and successful approval keeps feedback and refresh", async () => {
  const flow = compileApprovalFlow();
  flow.handlers.confirmApproval();
  flow.handlers.confirmApproval();

  assert.equal(flow.calls.requests.length, 1, "a repeated confirmation before React rerenders must not submit the same approval twice");
  assert.equal(flow.calls.requests[0].url, "/projects/project-a/chapters/chapter-9/quality/assessments/assessment-9/approve");
  assert.equal(flow.calls.requests[0].options.method, "POST");
  assert.equal(flow.state.busy, true, "the existing action handler reports the request as pending");

  flow.calls.pending[0].resolve({ status: "QUALITY_APPROVED" });
  await flushApprovalPromises();

  assert.equal(flow.calls.loads, 1, "successful approval reloads the chapter workspace");
  assert.equal(flow.calls.loadedChapterContexts.length, 1);
  assert.equal(flow.state.messages.at(-1), "质量已批准，章节进入正式稿状态。");
  assert.equal(flow.state.busy, false);
  assert.deepEqual(flow.state.approvalConfirmation, [null], "the confirmation closes after the request completes");
});

test("approval failure shows the existing error, clears pending, and allows another confirmation attempt", async () => {
  const flow = compileApprovalFlow();
  flow.handlers.confirmApproval();
  flow.calls.pending[0].reject(new flow.handlers.ApiError("批准失败"));
  await flushApprovalPromises();

  assert.equal(flow.state.errors.at(-1), "批准失败");
  assert.equal(flow.state.busy, false);
  assert.deepEqual(flow.state.approvalConfirmation, [null], "a failed request also closes the confirmation prompt");

  const retry = compileApprovalFlow();
  retry.handlers.requestApprovalConfirmation();
  retry.handlers.confirmApproval();
  assert.equal(retry.calls.requests.length, 1, "the author can open a fresh confirmation and retry after failure");
});

test("approval confirmation controls are disabled while pending and announce the state", () => {
  const group = approvalConfirmationGroup();
  const confirmButton = findChapterButton("确认批准为正式稿", group);
  const cancelButton = findChapterButton("取消", group);
  assert.match(confirmButton.getText(sourceFile), /disabled=\{busy\}/);
  assert.match(cancelButton.getText(sourceFile), /disabled=\{busy\}/);
  assert.match(source, /busy && <span className="muted" role="status">正在批准当前审核通过的工作稿…<\/span>/);
  assert.match(source, /approvalConfirmationIsCurrent = Boolean\([\s\S]*approvalConfirmation\.projectId === params\.id[\s\S]*approvalConfirmation\.chapterId === chapterId[\s\S]*approvalConfirmation\.assessmentId === quality\?\.current_assessment\?\.id/,
    "a stale confirmation must not authorize another project, chapter, or assessment");

  const flow = compileApprovalFlow({ busy: true });
  flow.handlers.confirmApproval();
  assert.equal(flow.calls.requests.length, 0, "the handler itself also rejects duplicate confirmation while busy");
});
