const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "offline-notes.ts"), "utf8");
const pageSource = fs.readFileSync(path.join(__dirname, "..", "components", "chapters", "offline-note-editor.tsx"), "utf8");
const pageSourceFile = ts.createSourceFile("page.tsx", pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const exportFilenameDeclaration = pageSourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "offlineNoteExportFilename",
);
assert.ok(exportFilenameDeclaration, "offline note exports should keep filename generation independently testable");
const projectIdSanitizerDeclaration = pageSourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "safeOfflineNoteProjectId",
);
assert.ok(projectIdSanitizerDeclaration, "offline note filenames should share a testable safe project id");
const exportFilenameState = pageSourceFile.statements
  .flatMap((statement) => ts.isVariableStatement(statement) ? statement.declarationList.declarations : [])
  .filter((declaration) => ts.isIdentifier(declaration.name)
    && ["lastOfflineNoteExportTimestamp", "offlineNoteExportSequence"].includes(declaration.name.text));
assert.equal(exportFilenameState.length, 2, "filename ordering state should remain explicit and testable");
const filenameModule = {};
vm.runInNewContext(ts.transpileModule(
  `${exportFilenameState.map((declaration) => `let ${declaration.getText(pageSourceFile)};`).join("\n")}\n${projectIdSanitizerDeclaration.getText(pageSourceFile)}\n${exportFilenameDeclaration.getText(pageSourceFile)}\nexports.offlineNoteExportFilename = offlineNoteExportFilename;\nexports.safeOfflineNoteProjectId = safeOfflineNoteProjectId;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText, { exports: filenameModule, Date });
const matchesDeclaration = pageSourceFile.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === "offlineNoteMatches",
);
assert.ok(matchesDeclaration, "offline note search should expose a page-local matching function");
const searchModule = {};
vm.runInNewContext(ts.transpileModule(
  `${matchesDeclaration.getText(pageSourceFile)}\nexports.offlineNoteMatches = offlineNoteMatches;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText, { exports: searchModule });
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
vm.runInNewContext(code, { exports: api, TextDecoder });

const note = { title: "潮汐线索", body: "第一段记录。\n\n第二段想法。" };

function createLocalNoteLoader(getItem) {
  const calls = { loadedProjectIds: [], titles: [], bodies: [], savedAts: [], states: [], errors: [], messages: [], dirty: [], corruptRaw: [], replaceCorrupt: [], importing: [], conflicts: [] };
  const helperStart = pageSource.indexOf("function loadLocalNote(");
  const helperEnd = pageSource.indexOf("\n  useEffect(", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "the shared local-note loader must be available for retry");
  const helperSource = pageSource.slice(helperStart, helperEnd).trim();
  const compiled = ts.transpileModule(`(${helperSource})`, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const context = {
    defaultTitle: "写作便笺",
    currentProjectId: { current: "project-1" },
    storageBaseline: { current: null },
    externalConflictProject: { current: null },
    selectedSearch: { current: null },
    clearPendingAutosave() {},
    offlineNoteKey: api.offlineNoteKey,
    parseOfflineNote: api.parseOfflineNote,
    window: { localStorage: { getItem } },
    setLoadedProjectId(value) { calls.loadedProjectIds.push(value); },
    setTitle(value) { calls.titles.push(value); },
    setBody(value) { calls.bodies.push(value); },
    setComparisonBaseline() {},
    setRevisionDiffOpen() {},
    setUndoReplacement() {},
    setSavedAt(value) { calls.savedAts.push(value); },
    setDirty(value) { calls.dirty.push(value); },
    setCorruptRaw(value) { calls.corruptRaw.push(value); },
    setReplaceCorrupt(value) { calls.replaceCorrupt.push(value); },
    setImporting(value) { calls.importing.push(value); },
    setMessage(value) { calls.messages.push(value); },
    setError(value) { calls.errors.push(value); },
    setConflictProjectId(value) { calls.conflicts.push(value); },
    setLoadState(value) { calls.states.push(value); },
  };
  const loadLocalNote = vm.runInNewContext(compiled, context);
  return { calls, loadLocalNote };
}

test("offline note keys are isolated by project", () => {
  const first = api.offlineNoteKey("project-1");

  assert.equal(first, "nwe-offline-note:v1:project-1");
  assert.notEqual(api.offlineNoteKey("project-2"), first);
  assert.equal(api.offlineNoteKey("project-1"), first);
});

test("a saved note round-trips its title, paragraphs, and timestamp", () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const raw = api.serializeOfflineNote(note, savedAt);
  const restored = api.parseOfflineNote(raw);

  assert.equal(typeof raw, "string");
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), { ...note, saved_at: savedAt });
  assert.equal(JSON.parse(raw).schema_version, "offline-note.v1");
});

test("corrupt or unsupported local notes fail closed", () => {
  for (const raw of [null, "{", "", "[]", "null", "{}", JSON.stringify({ schema_version: "offline-note.unsupported", ...note })]) {
    assert.equal(api.parseOfflineNote(raw), null, `unexpectedly accepted ${JSON.stringify(raw)}`);
  }
});

test("TXT export keeps the title and separates note paragraphs", () => {
  const text = api.offlineNoteText(note);

  assert.match(text, /潮汐线索/);
  assert.match(text, /第一段记录。\n\n第二段想法。/);
  assert.ok(text.indexOf(note.title) < text.indexOf("第一段记录。"));
});

test("offline TXT and JSON export names distinguish projects", () => {
  const exportedAt = new Date("2097-03-04T05:06:07.890Z");
  const projectA = filenameModule.offlineNoteExportFilename("project-A", "txt", exportedAt);
  const projectB = filenameModule.offlineNoteExportFilename("project-B", "txt", exportedAt);

  assert.match(projectA, /^offline-writing-note-project-A-20970304050607890-\d{3}\.txt$/);
  assert.match(projectB, /^offline-writing-note-project-B-20970304050607890-\d{3}\.txt$/);
  assert.notEqual(projectA, projectB, "two projects must remain identifiable in the download list");
});

test("repeated same-project exports at the same timestamp have increasing sequence suffixes", () => {
  const exportedAt = new Date("2098-04-05T06:07:08.901Z");
  const first = filenameModule.offlineNoteExportFilename("project-A", "txt", exportedAt);
  const second = filenameModule.offlineNoteExportFilename("project-A", "json", exportedAt);
  const firstSequence = Number(first.match(/-(\d{3})\.txt$/)?.[1]);
  const secondSequence = Number(second.match(/-(\d{3})\.json$/)?.[1]);

  assert.match(first, /^offline-writing-note-project-A-20980405060708901-\d{3}\.txt$/);
  assert.match(second, /^offline-writing-note-project-A-20980405060708901-\d{3}\.json$/);
  assert.ok(secondSequence > firstSequence, "same-time exports need a sortable incrementing sequence");
});

test("offline export filenames sanitize unsafe and empty project IDs", () => {
  const exportedAt = new Date("2099-05-06T07:08:09.012Z");
  const unsafe = filenameModule.offlineNoteExportFilename("../../private\\project", "json", exportedAt);
  const empty = filenameModule.offlineNoteExportFilename("", "json", exportedAt);

  assert.match(unsafe, /^offline-writing-note-private-project-20990506070809012-\d{3}\.json$/);
  assert.equal(path.basename(unsafe), unsafe, "project IDs must not introduce a download path");
  assert.match(empty, /^offline-writing-note-project-20990506070809012-\d{3}\.json$/);
});

test("corrupt note backups are project-scoped and preserve the original raw contents", async () => {
  const corruptRaw = '{ "not": "valid backup" }\n原始字节保留  ';
  const exportCorruptBackup = async (projectId) => {
    const page = createImportPageHarness({ initialStorage: { [api.offlineNoteKey(projectId)]: corruptRaw } });
    page.render(projectId);
    await Promise.resolve();
    const tree = page.render(projectId);
    const backupButton = findElement(tree, (node) => node.type === "button" && visibleText(node).includes("下载原始备份"));
    assert.ok(backupButton, `corrupt backup should be downloadable for ${projectId}`);
    backupButton.props.onClick();
    assert.equal(page.downloads.length, 1);
    assert.equal(await page.downloads[0].blob.text(), corruptRaw, "download must retain the exact original raw string without parsing or rewriting");
    return page.downloads[0].filename;
  };

  const unsafeProjectFilename = await exportCorruptBackup("../../project:A");
  const otherProjectFilename = await exportCorruptBackup("other-project");
  const emptyProjectFilename = await exportCorruptBackup("");

  assert.equal(unsafeProjectFilename, "offline-writing-note-project-A-original-backup.json");
  assert.equal(otherProjectFilename, "offline-writing-note-other-project-original-backup.json");
  assert.notEqual(unsafeProjectFilename, otherProjectFilename, "different projects must not share the same corrupt-backup filename");
  assert.equal(emptyProjectFilename, "offline-writing-note-project-original-backup.json", "empty IDs use the stable safe fallback");
});

test("project-scoped export filenames do not change TXT contents or the JSON envelope", async () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const page = createImportPageHarness({ initialStorage: {
    [api.offlineNoteKey("project-A")]: api.serializeOfflineNote(note, savedAt),
  } });
  page.render("project-A");
  await Promise.resolve();
  const tree = page.render("project-A");
  const header = findElement(tree, (node) => node.type === "PageHeader");
  const textButton = findElement(header?.props.action, (node) => node.type === "button" && visibleText(node).includes("下载 TXT"));
  const jsonButton = findElement(header?.props.action, (node) => node.type === "button" && visibleText(node).includes("下载 JSON 备份"));

  assert.ok(textButton && jsonButton, "both existing local export actions should remain available");
  textButton.props.onClick();
  jsonButton.props.onClick();

  assert.equal(await page.downloads[0].blob.text(), api.offlineNoteText(note));
  assert.deepEqual(JSON.parse(await page.downloads[1].blob.text()), {
    schema_version: "offline-note.v1",
    ...note,
    saved_at: savedAt,
  });
  assert.match(page.downloads[0].filename, /^offline-writing-note-project-A-\d{17}-\d{3}\.txt$/);
  assert.match(page.downloads[1].filename, /^offline-writing-note-project-A-\d{17}-\d{3}\.json$/);
});

test("offline note character count uses Unicode characters, including emoji", () => {
  assert.equal(api.offlineNoteCharacterCount("潮汐🌊"), 3);
});

test("offline note search matches English without case sensitivity", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("Alpha alpha ALPHA", "aLpHa"))), [
    { start: 0, end: 5 }, { start: 6, end: 11 }, { start: 12, end: 17 },
  ]);
});

test("offline note search returns original UTF-16 offsets for Chinese and emoji", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("🌊潮汐\n潮汐🌊", "潮汐"))), [
    { start: 2, end: 4 }, { start: 5, end: 7 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("İ🌊Alpha ALPHA", "alpha"))), [
    { start: 3, end: 8 }, { start: 9, end: 14 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("潮汐🌊🌊", "🌊"))), [
    { start: 2, end: 4 }, { start: 4, end: 6 },
  ]);
});

test("offline note search treats regex symbols and multiline queries as literal text", () => {
  for (const query of [".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\", "a.b", "潮汐\n线索"]) {
    const body = `${query} / other / ${query}`;
    assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches(body, query))), [
      { start: 0, end: query.length }, { start: body.lastIndexOf(query), end: body.length },
    ], `query ${JSON.stringify(query)} must not be interpreted as a pattern`);
  }
});

test("offline note search handles empty inputs and returns ordered non-overlapping matches", () => {
  for (const [body, query] of [["", ""], ["潮汐", ""], ["", "潮汐"], ["潮汐", "不存在"]]) {
    assert.equal(searchModule.offlineNoteMatches(body, query).length, 0);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("aaaaa", "aa"))), [
    { start: 0, end: 2 }, { start: 2, end: 4 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(searchModule.offlineNoteMatches("  ", " "))), [
    { start: 0, end: 1 }, { start: 1, end: 2 },
  ]);
});

test("TXT import preserves UTF-8 paragraphs and uses the filename as its title", async () => {
  const bytes = new TextEncoder().encode(note.body);
  const imported = await api.readOfflineNoteFile({
    name: "潮汐线索.TXT",
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(imported)), note);
});

test("JSON backup import preserves its title and paragraphs from the versioned envelope", async () => {
  const savedAt = "2026-12-10T01:02:03.000Z";
  const raw = api.serializeOfflineNote(note, savedAt);
  const bytes = new TextEncoder().encode(raw);
  const imported = await api.readOfflineNoteFile({
    name: "tidal-echo.JSON",
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(imported)), note);
  assert.equal(JSON.parse(raw).schema_version, "offline-note.v1");
});

test("JSON import rejects malformed, unsupported, and invalid-timestamp backups", async () => {
  const invalidBackups = [
    "{",
    JSON.stringify({ schema_version: "offline-note.unsupported", ...note, saved_at: "2026-12-10T01:02:03.000Z" }),
    JSON.stringify({ schema_version: "offline-note.v1", ...note, saved_at: "not-a-date" }),
  ];

  for (const raw of invalidBackups) {
    const bytes = new TextEncoder().encode(raw);
    await assert.rejects(api.readOfflineNoteFile({
      name: "backup.json",
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer,
    }), /不是有效的离线便笺备份/);
  }
});

test("TXT import rejects other files, invalid UTF-8, empty content, and oversized files before replacement", async () => {
  let reads = 0;
  const file = (name, size, bytes = new Uint8Array()) => ({ name, size, arrayBuffer: async () => { reads += 1; return bytes.buffer; } });

  await assert.rejects(api.readOfflineNoteFile(file("draft.md", 0)), /只能导入/);
  await assert.rejects(api.readOfflineNoteFile(file("large.txt", 1024 * 1024 + 1)), /不能超过/);
  assert.equal(reads, 0, "invalid type and excessive size do not read file contents");
  await assert.rejects(api.readOfflineNoteFile(file("broken.txt", 1, new Uint8Array([0xff]))), /有效的 UTF-8/);
  await assert.rejects(api.readOfflineNoteFile(file("empty.txt", 0)), /内容为空/);
});

test("page import confirms replacing saved notes and remains outside server draft and API flows", () => {
  assert.match(pageSource, /window\.confirm\("导入将替换当前本机便笺/);
  assert.match(pageSource, /<div data-no-page-draft>/);
  assert.match(pageSource, /readOfflineNoteFile\(file\)/);
  assert.match(pageSource, /accept="\.txt,\.json,text\/plain,application\/json"/);
  assert.match(pageSource, /下载 JSON 备份/);
  assert.match(pageSource, /导入 TXT \/ JSON/);
  assert.match(pageSource, /offlineNoteCharacterCount\(projectLoaded \? body : ""\)\.toLocaleString\("zh-CN"\)\} 字符/);
  const importIndex = pageSource.indexOf("const imported = await readOfflineNoteFile(file)");
  const persistIndex = pageSource.indexOf("persist(imported, false)", importIndex);
  assert.ok(importIndex >= 0 && persistIndex > importIndex, "the file must validate before imported content is persisted");
  assert.match(pageSource, /未导入|现有便笺未更改/);
  assert.doesNotMatch(pageSource, /\bapi\s*\(/);
});

test("a validated import can restore corrupt local data only after explicit confirmation", () => {
  const filePicker = pageSource.match(/<input ref=\{importInput\}[\s\S]*?onChange=\{[^\n]*\}\s*\/>/);
  assert.ok(filePicker, "the local note file picker must remain available in the page");
  assert.match(pageSource, /loadState\s*===\s*"ready"\s*\|\|\s*loadState\s*===\s*"corrupt"|loadState\s*===\s*"corrupt"\s*\|\|\s*loadState\s*===\s*"ready"|loadState\s*!==\s*"ready"\s*&&\s*loadState\s*!==\s*"corrupt"|\[\s*"ready"\s*,\s*"corrupt"\s*\]\.includes\(loadState\)/, "import controls must allow both ready and corrupt notes while retaining other state gates");

  const handlerStart = pageSource.indexOf("async function importTextFile(");
  const handlerEnd = pageSource.indexOf("\n  function editTitle", handlerStart);
  const handler = pageSource.slice(handlerStart, handlerEnd);
  const parseIndex = handler.indexOf("readOfflineNoteFile(file)");
  const confirmIndex = handler.indexOf("window.confirm(");
  const cancelReturnIndex = handler.indexOf("return;", confirmIndex);
  const persistIndex = handler.indexOf("persist(imported, false)");

  assert.match(handler, /loadState\s*===\s*"corrupt"/, "corrupt data must take the explicit replacement confirmation path");
  assert.ok(parseIndex >= 0 && confirmIndex > parseIndex, "the selected backup must validate before asking to replace corrupt data");
  assert.ok(cancelReturnIndex > confirmIndex && persistIndex > cancelReturnIndex, "cancelling replacement must return before localStorage persistence");
  assert.match(handler, /if\s*\(replacingCorrupt\)\s*\{\s*if\s*\(!window\.confirm\([\s\S]*?\)\)\s*return\s*;/, "a rejected corrupt-data confirmation must return before persistence");
});

test("switching projects masks the old note and disables controls until the new project is loaded", () => {
  const readiness = pageSource.match(/const\s+(\w+)\s*=\s*loadedProjectId\s*===\s*params\.id/);
  assert.ok(readiness, "current project readiness must compare loadedProjectId with params.id");
  const readyName = readiness[1];

  assert.match(pageSource, new RegExp(`fieldsDisabled\\s*=\\s*[^;]*\\b${readyName}\\b`), "editing and save controls must use the project readiness gate");
  const maskedValues = pageSource.match(new RegExp(`value=\\{[^}]*\\b${readyName}\\b`, "g")) || [];
  assert.ok(maskedValues.length >= 2, "title and body values must both be masked before the current project loads");
  const sharedDisabledGates = pageSource.match(/disabled=\{fieldsDisabled\}/g) || [];
  const projectDisabledGates = pageSource.match(new RegExp(`disabled=\\{[^}]*\\b${readyName}\\b`, "g")) || [];
  assert.ok(sharedDisabledGates.length >= 4, "download, edit, and save controls must use the shared disabled gate");
  assert.ok(projectDisabledGates.length >= 2, "both import controls must be disabled until the active project loads");
});

test("the current project id becomes ready only after its local note is read", () => {
  const readIndex = pageSource.indexOf("window.localStorage.getItem(offlineNoteKey(projectId))");
  const readyIndex = pageSource.indexOf("setLoadedProjectId(projectId)", readIndex);

  assert.ok(readIndex >= 0, "the active project note must be read from localStorage");
  assert.ok(readyIndex > readIndex, "the page must not expose the project as ready before loading its note");
  assert.match(pageSource, /\},\s*\[params\.id\]\)/, "changing params.id must reload project-local state");
});

test("retrying an unavailable local note reloads it and restores the editable ready state", () => {
  const raw = api.serializeOfflineNote(note, "2026-12-10T01:02:03.000Z");
  let reads = 0;
  const { calls, loadLocalNote } = createLocalNoteLoader(() => {
    reads += 1;
    if (reads === 1) throw new Error("storage unavailable");
    return raw;
  });

  loadLocalNote("project-1");
  assert.equal(calls.states.at(-1), "unavailable");
  assert.match(calls.errors.at(-1), /无法读取本机存储/);

  loadLocalNote("project-1");

  assert.equal(reads, 2, "retry must perform a new localStorage read");
  assert.equal(calls.states.at(-1), "ready");
  assert.equal(calls.loadedProjectIds.at(-1), "project-1");
  assert.equal(calls.titles.at(-1), note.title);
  assert.equal(calls.bodies.at(-1), note.body);
  assert.equal(calls.savedAts.at(-1), "2026-12-10T01:02:03.000Z");
  assert.equal(calls.errors.at(-1), "", "successful retry clears the read error");
  assert.match(pageSource, /projectLoaded\s*&&\s*loadState\s*===\s*"unavailable"\s*&&\s*<button[^>]*onClick=\{\(\)\s*=>\s*loadLocalNote\(params\.id\)\}[^>]*>\s*<RefreshCw[^>]*\/>重试读取/s, "the unavailable state exposes a retry button for the active project");
  assert.match(pageSource, /const fieldsDisabled\s*=\s*!projectLoaded\s*\|\|\s*importing\s*\|\|\s*loadState\s*===\s*"loading"\s*\|\|\s*loadState\s*===\s*"unavailable"/);
});

test("a localStorage retry failure stays unavailable and keeps the read error visible", () => {
  const { calls, loadLocalNote } = createLocalNoteLoader(() => { throw new Error("storage unavailable"); });

  loadLocalNote("project-1");
  loadLocalNote("project-1");

  assert.equal(calls.states.at(-1), "unavailable");
  assert.equal(calls.loadedProjectIds.at(-1), "project-1");
  assert.match(calls.errors.at(-1), /无法读取本机存储/);
});

class NavigationElement {
  constructor(anchor) { this.anchor = anchor; }
  closest(selector) { return selector === "a[href]" ? this.anchor : null; }
}

function createImportPageHarness(options = {}) {
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;
  const states = [];
  const refs = [];
  const effects = [];
  const writes = [];
  const imports = [];
  const downloads = [];
  const selections = [];
  let bodyFocusCount = 0;
  let searchFocusCount = 0;
  let activeElement = null;
  const bodyEditor = {
    focus() { bodyFocusCount += 1; activeElement = this; },
    setSelectionRange(start, end) { selections.push({ start, end }); },
  };
  const searchField = { focus() { searchFocusCount += 1; activeElement = this; } };
  const timers = new Map();
  const blobsByUrl = new Map();
  let nextBlobUrl = 1;
  let nextTimerId = 1;
  const failReads = options.failReads ?? false;
  class TestURL extends URL {}
  TestURL.createObjectURL = (blob) => {
    const url = `blob:offline-note-${nextBlobUrl++}`;
    blobsByUrl.set(url, blob);
    return url;
  };
  TestURL.revokeObjectURL = () => {};
  const storage = new Map(Object.entries(options.initialStorage || {}));
  const localStorage = {
    getItem(key) {
      if (failReads) throw new Error("synthetic localStorage read failure");
      return storage.get(key) ?? null;
    },
    setItem(key, value) {
      if (failWrites) throw new Error("synthetic localStorage write failure");
      writes.push({ key, value });
      storage.set(key, value);
    },
  };
  const scheduleTimer = (callback, delay) => {
    const timerId = nextTimerId++;
    timers.set(timerId, { callback, delay });
    return timerId;
  };
  const runTimers = (maxDelay = Number.POSITIVE_INFINITY) => {
    const due = [...timers.entries()].filter(([, timer]) => timer.delay <= maxDelay);
    for (const [timerId, timer] of due) {
      timers.delete(timerId);
      timer.callback();
    }
  };
  let failWrites = options.failWrites ?? false;
  const listeners = { window: new Map(), document: new Map() };
  const confirmCalls = [];
  const historyCalls = [];
  let confirmResult = options.confirmResult ?? true;
  const browserLocation = { href: "http://localhost/projects/A/offline-notes", origin: "http://localhost", pathname: "/projects/A/offline-notes", search: "" };
  const setBrowserLocation = (href) => {
    const resolved = new URL(href, browserLocation.href);
    browserLocation.href = resolved.href;
    browserLocation.origin = resolved.origin;
    browserLocation.pathname = resolved.pathname;
    browserLocation.search = resolved.search;
  };
  const addListener = (scope, type, listener) => {
    const callbacks = listeners[scope].get(type) || [];
    callbacks.push(listener);
    listeners[scope].set(type, callbacks);
  };
  const removeListener = (scope, type, listener) => {
    const callbacks = listeners[scope].get(type) || [];
    listeners[scope].set(type, callbacks.filter((callback) => callback !== listener));
  };
  const dispatch = (scope, type, event) => {
    for (const listener of [...(listeners[scope].get(type) || [])]) {
      listener(event);
      if (event.immediatePropagationStopped) break;
    }
  };
  const jsx = (type, props) => ({ type, props: props || {} });
  const React = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
    },
    useRef(initial) {
      const index = refIndex++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
    useEffect(callback, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      if (!previous || deps.some((value, item) => value !== previous.deps[item])) {
        previous?.cleanup?.();
        effects[index] = { deps, callback, cleanup: null };
        queueMicrotask(() => {
          const cleanup = callback();
          effects[index].cleanup = typeof cleanup === "function" ? cleanup : null;
        });
      }
    },
  };
  const mockRequire = (specifier) => {
    if (specifier === "react") return React;
    if (specifier === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: Symbol("Fragment") };
    if (specifier === "lucide-react") return { Download: "Download", FileUp: "FileUp", RefreshCw: "RefreshCw", Save: "Save" };
    if (specifier === "../../app/offline-notes") return {
      offlineNoteCharacterCount: api.offlineNoteCharacterCount,
      offlineNoteKey: api.offlineNoteKey,
      offlineNoteText: api.offlineNoteText,
      parseOfflineNote: api.parseOfflineNote,
      readOfflineNoteFile(file) {
        const request = deferred();
        imports.push({ file, request });
        return request.promise;
      },
      serializeOfflineNote: api.serializeOfflineNote,
    };
    if (specifier === "../../app/draft-diff") return { compareDraftLines: () => [] };
    if (specifier === "../ui/primitives") return { PageHeader: "PageHeader", SectionCard: "SectionCard" };
    throw new Error(`unexpected page import: ${specifier}`);
  };
  const compiled = ts.transpileModule(pageSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    exports: module.exports,
    module,
    require: mockRequire,
    window: {
      confirm: () => true,
      localStorage,
      location: browserLocation,
      history: {
        state: null,
        pushState(...args) {
          historyCalls.push(args);
          if (typeof args[2] === "string") setBrowserLocation(args[2]);
          this.state = args[0];
        },
        replaceState(...args) {
          historyCalls.push(args);
          if (typeof args[2] === "string") setBrowserLocation(args[2]);
          this.state = args[0];
        },
      },
      addEventListener(type, listener) { addListener("window", type, listener); },
      removeEventListener(type, listener) { removeListener("window", type, listener); },
      __dispatch(type, event) { dispatch("window", type, event); },
      __confirmCalls: confirmCalls,
      confirm(message) { confirmCalls.push(message); return confirmResult; },
      setTimeout: scheduleTimer,
      clearTimeout(timerId) { timers.delete(timerId); },
    },
    Blob,
    Element: NavigationElement,
    document: {
      createElement(tagName) {
        assert.equal(tagName, "a", "offline exports should use an anchor download");
        return {
          href: "",
          download: "",
          click() { downloads.push({ filename: this.download, blob: blobsByUrl.get(this.href) }); },
          remove() {},
        };
      },
      body: { appendChild() {} },
      addEventListener(type, listener) { addListener("document", type, listener); },
      removeEventListener(type, listener) { removeListener("document", type, listener); },
      __dispatch(type, event) { dispatch("document", type, event); },
    },
    URL: TestURL,
  });
  const Page = module.exports.default;

  function render(projectId) {
    stateIndex = 0;
    refIndex = 0;
    effectIndex = 0;
    const tree = Page({ params: { id: projectId } });
    const body = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
    if (body?.props.ref) body.props.ref.current = bodyEditor;
    const search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
    if (search?.props.ref) search.props.ref.current = searchField;
    return tree;
  }

  return {
    imports,
    downloads,
    selections,
    bodyFocusCount() { return bodyFocusCount; },
    searchFocusCount() { return searchFocusCount; },
    focusTarget() { return activeElement === bodyEditor ? "body" : activeElement === searchField ? "search" : null; },
    focusSearch() { searchField.focus(); },
    render,
    writes,
    listeners,
    confirmCalls,
    historyCalls,
    runTimers,
    pendingTimerCount(delay) { return [...timers.values()].filter((timer) => delay === undefined || timer.delay === delay).length; },
    setConfirmResult(value) { confirmResult = value; },
    setFailWrites(value) { failWrites = value; },
    storageValue(key) { return storage.get(key) ?? null; },
    setExternalStorageValue(key, value) { if (value === null) storage.delete(key); else storage.set(key, value); },
    clearExternalStorage() { storage.clear(); },
    dispatchStorage({ key, oldValue = null, newValue = key === null ? null : storage.get(key) ?? null, storageArea = localStorage }) {
      dispatch("window", "storage", { key, oldValue, newValue, storageArea });
    },
    setLocation(href) { setBrowserLocation(href); },
    dispatchWindow(type, event) { dispatch("window", type, event); },
    dispatchDocument(type, event) { dispatch("document", type, event); },
    addDocumentListener(type, listener) { addListener("document", type, listener); },
    dispose() { for (const effect of effects) effect.cleanup?.(); },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

async function importFrom(page, tree, name) {
  const input = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "导入 TXT 或 JSON 写作便笺");
  assert.ok(input, "the import input should be present");
  const file = { name, size: 1 };
  input.props.onChange({ currentTarget: { value: name, files: [file] } });
  await Promise.resolve();
  return file;
}

async function makeOfflineNoteDirty(page) {
  page.render("A");
  await Promise.resolve();
  const tree = page.render("A");
  const body = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  assert.ok(body, "the current project's note editor should be present");
  body.props.onChange({ target: { value: "未能保存的便笺内容" } });
  const updatedTree = page.render("A");
  await Promise.resolve();
  return updatedTree;
}

function navigationClick(anchor, options = {}) {
  const link = {
    ...anchor,
    target: anchor.target || "",
    hasAttribute(name) { return name === "download" && Object.hasOwn(anchor, "download"); },
  };
  return {
    target: new NavigationElement(link),
    button: options.button ?? 0,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    shiftKey: options.shiftKey ?? false,
    altKey: options.altKey ?? false,
    defaultPrevented: false,
    immediatePropagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.immediatePropagationStopped = true; },
  };
}

function popStateEvent() {
  return {
    immediatePropagationStopped: false,
    stopImmediatePropagation() { this.immediatePropagationStopped = true; },
  };
}

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) { const found = findElement(child, predicate); if (found) return found; }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}

function visibleText(node) {
  if (Array.isArray(node)) return node.map(visibleText).join("");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  return visibleText(node.props?.children);
}

function saveShortcutEvent(options = {}) {
  return {
    key: options.key ?? "s",
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    altKey: options.altKey ?? false,
    shiftKey: options.shiftKey ?? false,
    repeat: options.repeat ?? false,
    defaultPrevented: options.defaultPrevented ?? false,
    preventCalls: 0,
    preventDefault() { this.defaultPrevented = true; this.preventCalls += 1; },
  };
}

function searchKeyboardEvent(options = {}) {
  return {
    ...saveShortcutEvent({ key: "Enter", ...options }),
    nativeEvent: { isComposing: options.isComposing ?? false, keyCode: options.keyCode ?? 13 },
  };
}

async function loadOfflineNotePage(page, projectId) {
  page.render(projectId);
  await Promise.resolve();
  return page.render(projectId);
}

test("offline note search cycles focus and selection, resets on edits, and never writes storage", async () => {
  const projectNote = { title: "查找测试", body: "🌊潮汐 alpha 潮汐 ALPHA" };
  const savedAt = "2026-12-10T01:02:03.000Z";
  const projectKey = api.offlineNoteKey("search-project");
  const rawNote = api.serializeOfflineNote(projectNote, savedAt);
  const page = createImportPageHarness({ initialStorage: { [projectKey]: rawNote } });
  let tree = await loadOfflineNotePage(page, "search-project");
  let queryInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  const searchStatus = () => findElement(page.render("search-project"), (node) => node.type === "span" && node.props.role === "status" && node.props["aria-live"] === "polite");
  const nextButton = () => findElement(page.render("search-project"), (node) => node.type === "button" && visibleText(node).includes("下一处"));
  const previousButton = () => findElement(page.render("search-project"), (node) => node.type === "button" && visibleText(node).includes("上一处"));
  const setQuery = async (value) => {
    queryInput.props.onChange({ target: { value } });
    tree = page.render("search-project");
    await Promise.resolve();
    tree = page.render("search-project");
    queryInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  };

  assert.match(visibleText(tree), /仅在当前便笺正文中查找/);
  await setQuery("潮汐");
  assert.match(visibleText(tree), /共 2 处匹配/);
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), []);

  nextButton().props.onClick();
  tree = page.render("search-project");
  assert.equal(page.focusTarget(), "body", "button navigation keeps its established body-editor focus");
  assert.match(visibleText(tree), /第 1 \/ 2 处/);
  nextButton().props.onClick();
  tree = page.render("search-project");
  assert.match(visibleText(tree), /第 2 \/ 2 处/);
  nextButton().props.onClick();
  tree = page.render("search-project");
  assert.match(visibleText(tree), /第 1 \/ 2 处/, "next wraps to the first match");
  previousButton().props.onClick();
  tree = page.render("search-project");
  assert.match(visibleText(tree), /第 2 \/ 2 处/, "previous wraps to the last match");
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), [
    { start: 2, end: 4 }, { start: 11, end: 13 }, { start: 2, end: 4 }, { start: 11, end: 13 },
  ]);
  assert.equal(page.bodyFocusCount(), 4, "each navigation focuses the body editor before selecting its match");

  await setQuery("missing");
  const missingButtons = [previousButton(), nextButton()];
  assert.match(visibleText(tree), /没有匹配内容/);
  assert.ok(missingButtons.every((button) => button.props.disabled), "no-match navigation stays disabled");

  await setQuery("alpha");
  assert.match(visibleText(tree), /共 2 处匹配/);
  nextButton().props.onClick();
  tree = page.render("search-project");
  assert.match(visibleText(tree), /第 1 \/ 2 处/);
  const bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "alpha only" } });
  tree = page.render("search-project");
  await Promise.resolve();
  tree = page.render("search-project");
  assert.match(visibleText(tree), /共 1 处匹配/, "body changes reset selection and recompute the count");
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), [
    { start: 2, end: 4 }, { start: 11, end: 13 }, { start: 2, end: 4 }, { start: 11, end: 13 }, { start: 5, end: 10 },
  ]);
  assert.equal(page.writes.length, 0, "search and body edit must not persist note contents");
  assert.equal(page.storageValue(projectKey), rawNote, "the original local note remains untouched");

  tree = page.render("other-project");
  await Promise.resolve();
  tree = page.render("other-project");
  queryInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  assert.equal(queryInput.props.value, "", "switching projects clears the query");
  assert.match(visibleText(tree), /仅在当前便笺正文中查找/);
});

test("offline note search keyboard Enter and Shift+Enter select the next and previous matches without saving", async () => {
  const projectKey = api.offlineNoteKey("keyboard-project");
  const rawNote = api.serializeOfflineNote({ title: "键盘查找", body: "🌊潮汐 alpha 潮汐 ALPHA" });
  const page = createImportPageHarness({ initialStorage: { [projectKey]: rawNote } });
  let tree = await loadOfflineNotePage(page, "keyboard-project");
  const search = () => findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  search().props.onChange({ target: { value: "潮汐" } });
  tree = page.render("keyboard-project");
  await Promise.resolve();
  tree = page.render("keyboard-project");

  assert.equal(typeof search().props.onKeyDown, "function", "the search input should own keyboard navigation");
  for (const shortcut of ["Control+F", "Meta+F", "Enter", "Shift+Enter"]) {
    assert.ok(search().props["aria-keyshortcuts"].split(/\s+/).includes(shortcut), `${shortcut} remains discoverable`);
  }
  assert.match(visibleText(tree), /Enter/, "keyboard navigation needs a visible hint");
  page.focusSearch();
  const initialBody = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录").props.value;
  const next = searchKeyboardEvent();
  search().props.onKeyDown(next);
  tree = page.render("keyboard-project");
  assert.equal(next.preventCalls, 1);
  assert.equal(page.focusTarget(), "search", "keyboard navigation must retain the search input focus");
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), [{ start: 2, end: 4 }]);

  const nextAgain = searchKeyboardEvent();
  search().props.onKeyDown(nextAgain);
  tree = page.render("keyboard-project");
  assert.equal(nextAgain.preventCalls, 1);
  assert.equal(page.focusTarget(), "search", "after the first match, another Enter must still navigate from the search field");
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), [{ start: 2, end: 4 }, { start: 11, end: 13 }]);

  const previous = searchKeyboardEvent({ shiftKey: true });
  search().props.onKeyDown(previous);
  tree = page.render("keyboard-project");
  assert.equal(previous.preventCalls, 1);
  assert.equal(page.focusTarget(), "search", "Shift+Enter must also leave focus in the search field");
  assert.deepEqual(JSON.parse(JSON.stringify(page.selections)), [{ start: 2, end: 4 }, { start: 11, end: 13 }, { start: 2, end: 4 }]);
  assert.equal(findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录").props.value, initialBody, "search navigation cannot insert text into the body");
  assert.equal(page.writes.length, 0);
  assert.equal(page.pendingTimerCount(), 0, "search navigation must not schedule an autosave");
  assert.equal(page.storageValue(projectKey), rawNote);
  page.dispose();
});

test("offline note search keyboard ignores composition, modified keys, repeated and already handled events", async () => {
  const page = createImportPageHarness({ initialStorage: {
    [api.offlineNoteKey("keyboard-project")]: api.serializeOfflineNote({ title: "查找", body: "潮汐潮汐" }),
  } });
  let tree = await loadOfflineNotePage(page, "keyboard-project");
  let search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  search.props.onChange({ target: { value: "潮汐" } });
  tree = page.render("keyboard-project");
  await Promise.resolve();
  tree = page.render("keyboard-project");
  search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");

  for (const options of [{ key: "a" }, { isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }, { defaultPrevented: true }]) {
    const event = searchKeyboardEvent(options);
    search.props.onKeyDown(event);
    assert.equal(page.selections.length, 0, `ignored event must not navigate: ${JSON.stringify(options)}`);
    if (!options.repeat) assert.equal(event.preventCalls, 0, "unrelated or already handled input should pass through");
  }
  assert.equal(page.bodyFocusCount(), 0);
  assert.equal(page.writes.length, 0);
  page.dispose();
});

test("offline note search keyboard leaves empty, missing and disabled searches unchanged", async () => {
  for (const state of ["empty", "missing", "loading", "unavailable", "importing"]) {
    const page = createImportPageHarness({ failReads: state === "unavailable" });
    let tree = state === "loading" ? page.render("keyboard-project") : await loadOfflineNotePage(page, "keyboard-project");
    let search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
    if (state === "missing") {
      search.props.onChange({ target: { value: "不存在的词句" } });
      tree = page.render("keyboard-project");
      await Promise.resolve();
      tree = page.render("keyboard-project");
    } else if (state === "importing") {
      await importFrom(page, tree, "pending.txt");
      tree = page.render("keyboard-project");
    }
    search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
    search.props.onKeyDown(searchKeyboardEvent());
    assert.equal(page.selections.length, 0, `${state} search must not select body text`);
    assert.equal(page.bodyFocusCount(), 0, `${state} search must not move focus`);
    assert.equal(page.writes.length, 0, `${state} search must not persist the note`);
    await Promise.resolve();
    page.dispose();
  }
});

test("Ctrl+F and Meta+F prevent browser find and focus the note search input", async () => {
  const page = createImportPageHarness();
  const tree = await loadOfflineNotePage(page, "project-A");
  const search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
  assert.ok(search.props["aria-keyshortcuts"].split(/\s+/).includes("Control+F"));
  assert.ok(search.props["aria-keyshortcuts"].split(/\s+/).includes("Meta+F"));
  assert.match(search.props.title, /Ctrl\+F.*⌘F/);
  const events = [
    saveShortcutEvent({ key: "f", ctrlKey: true }),
    saveShortcutEvent({ key: "F", metaKey: true }),
  ];

  for (const [index, event] of events.entries()) {
    page.dispatchWindow("keydown", event);
    assert.equal(event.preventCalls, 1, "a supported find shortcut prevents browser find");
    assert.equal(page.searchFocusCount(), index + 1, "each shortcut focuses the search input exactly once");
  }

  assert.equal(page.bodyFocusCount(), 0, "the shortcut must focus search rather than the body editor");
  assert.equal(page.writes.length, 0, "finding text must not save the note");
  page.dispose();
});

test("find shortcut leaves unmodified, Alt, Shift, and already handled events untouched", async () => {
  const page = createImportPageHarness();
  await loadOfflineNotePage(page, "project-A");
  const ignoredEvents = [
    saveShortcutEvent({ key: "f" }),
    saveShortcutEvent({ key: "f", ctrlKey: true, altKey: true }),
    saveShortcutEvent({ key: "f", metaKey: true, shiftKey: true }),
    saveShortcutEvent({ key: "f", ctrlKey: true, defaultPrevented: true }),
    saveShortcutEvent({ key: "f", metaKey: true, defaultPrevented: true }),
  ];

  for (const event of ignoredEvents) {
    page.dispatchWindow("keydown", event);
    assert.equal(event.preventCalls, 0, "unsupported or already handled find events must pass through");
  }

  assert.equal(page.searchFocusCount(), 0, "ignored events must not move focus");
  assert.equal(page.writes.length, 0, "ignored find events must not save the note");
  page.dispose();
});

test("find shortcut preserves browser find while loading, storage is unavailable, or importing", async () => {
  for (const state of ["loading", "unavailable", "importing"]) {
    const page = createImportPageHarness({ failReads: state === "unavailable" });
    let tree;
    if (state === "loading") {
      tree = page.render("project-A");
      await Promise.resolve();
    } else {
      tree = await loadOfflineNotePage(page, "project-A");
      if (state === "importing") {
        await importFrom(page, tree, "pending.txt");
        tree = page.render("project-A");
      }
    }
    const search = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "正文查找");
    assert.equal(search.props.disabled, true, `${state} must disable the search field`);
    assert.equal(page.listeners.window.get("keydown")?.length, 1, `${state} must exercise an installed shortcut listener`);

    for (const modifier of ["ctrlKey", "metaKey"]) {
      const event = saveShortcutEvent({ key: "f", [modifier]: true });
      page.dispatchWindow("keydown", event);
      assert.equal(event.preventCalls, 0, `${state} must leave browser find available for ${modifier}`);
    }

    assert.equal(page.searchFocusCount(), 0, `${state} must not focus the disabled search field`);
    assert.equal(page.writes.length, 0, `${state} must not save from a find shortcut`);
    page.dispose();
  }
});

test("Ctrl+S and Meta+S prevent browser save and store the latest note title and body", async () => {
  const page = createImportPageHarness();
  let tree = await loadOfflineNotePage(page, "project-A");
  const titleInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题");
  titleInput.props.onChange({ target: { value: "最新标题" } });
  tree = page.render("project-A");
  const bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "最新正文\n\n第二段" } });
  tree = page.render("project-A");
  const saveButton = findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机"));
  assert.equal(saveButton.props["aria-keyshortcuts"], "Control+S Meta+S");

  const writesBeforeShortcuts = page.writes.length;
  const ctrlSave = saveShortcutEvent({ ctrlKey: true });
  page.dispatchWindow("keydown", ctrlSave);
  const metaSave = saveShortcutEvent({ metaKey: true });
  page.dispatchWindow("keydown", metaSave);

  assert.equal(ctrlSave.preventCalls, 1, "Ctrl+S must prevent the browser's page-save action");
  assert.equal(metaSave.preventCalls, 1, "Meta+S must prevent the browser's page-save action");
  assert.equal(page.writes.length, writesBeforeShortcuts + 2, "each supported shortcut should use the existing local save path");
  page.runTimers(300);
  assert.equal(page.writes.length, writesBeforeShortcuts + 2, "the cancelled autosave timer must not duplicate explicit shortcut saves");
  assert.deepEqual(JSON.parse(JSON.stringify(api.parseOfflineNote(page.storageValue(api.offlineNoteKey("project-A"))))), {
    title: "最新标题",
    body: "最新正文\n\n第二段",
    saved_at: JSON.parse(page.writes.at(-1).value).saved_at,
  });
});

test("title and body edits debounce to one latest full note while the pending note remains protected", async () => {
  const key = api.offlineNoteKey("project-A");
  const original = { title: "原标题", body: "原正文" };
  const page = createImportPageHarness({ initialStorage: { [key]: api.serializeOfflineNote(original, "2026-12-10T01:02:03.000Z") } });
  let tree = await loadOfflineNotePage(page, "project-A");
  const titleInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题");
  titleInput.props.onChange({ target: { value: "最新标题" } });
  tree = page.render("project-A");
  const bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "中间正文" } });
  tree = page.render("project-A");
  const latestBodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  latestBodyInput.props.onChange({ target: { value: "最终正文\n\n第二段" } });
  tree = page.render("project-A");

  assert.equal(page.writes.length, 0, "typing should schedule persistence rather than write on every key event");
  assert.equal(page.pendingTimerCount(300), 1, "continuous edits should leave exactly one debounced save pending");
  assert.match(visibleText(tree), /有未保存修改/, "the editor must remain visibly dirty until the timer succeeds");
  await Promise.resolve();
  const unload = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };
  page.dispatchWindow("beforeunload", unload);
  assert.equal(unload.prevented, true, "the pending autosave must keep the existing leave guard active");

  page.runTimers(300);
  tree = page.render("project-A");
  const saved = api.parseOfflineNote(page.storageValue(key));
  assert.equal(page.writes.length, 1, "one timer should persist a burst of edits once");
  assert.equal(saved.title, "最新标题", "the latest title must be merged with the pending body");
  assert.equal(saved.body, "最终正文\n\n第二段", "the latest body must win over earlier edits");
  assert.doesNotMatch(visibleText(tree), /有未保存修改/, "successful autosave clears the dirty indicator");
  assert.equal(page.pendingTimerCount(300), 0);
});

test("explicit save flushes the latest pending autosave immediately without a later duplicate", async () => {
  const page = createImportPageHarness();
  let tree = await loadOfflineNotePage(page, "project-A");
  const titleInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题");
  titleInput.props.onChange({ target: { value: "保存前标题" } });
  tree = page.render("project-A");
  const bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "保存前正文" } });
  tree = page.render("project-A");
  const saveButton = findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机"));
  assert.equal(page.pendingTimerCount(300), 1, "the edit burst should have a pending timer before explicit save");

  saveButton.props.onClick();
  assert.equal(page.writes.length, 1, "explicit save writes immediately exactly once");
  assert.equal(page.pendingTimerCount(300), 0, "explicit save cancels its delayed duplicate");
  page.runTimers(300);
  assert.equal(page.writes.length, 1, "running due timers after explicit save must not write again");
  const saved = api.parseOfflineNote(page.storageValue(api.offlineNoteKey("project-A")));
  assert.equal(saved.title, "保存前标题");
  assert.equal(saved.body, "保存前正文");
});

test("saving rejects an external baseline change even when no storage event was received", async () => {
  const key = api.offlineNoteKey("project-A");
  const originalRaw = api.serializeOfflineNote({ title: "原本机标题", body: "原本机正文" }, "2026-12-10T01:02:03.000Z");
  const externalRaw = api.serializeOfflineNote({ title: "外部标题", body: "外部正文" }, "2026-12-10T02:02:03.000Z");
  const cases = [
    { label: "changed note", initialRaw: originalRaw, nextRaw: externalRaw },
    { label: "new external note", initialRaw: null, nextRaw: externalRaw },
    { label: "removed external note", initialRaw: originalRaw, nextRaw: null },
  ];

  for (const { label, initialRaw, nextRaw } of cases) {
    const page = createImportPageHarness({ initialStorage: initialRaw === null ? {} : { [key]: initialRaw } });
    let tree = await loadOfflineNotePage(page, "project-A");
    findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "页面待保存副本" } });
    tree = page.render("project-A");
    page.setExternalStorageValue(key, nextRaw);
    findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机")).props.onClick();
    tree = page.render("project-A");

    assert.equal(page.writes.length, 0, `${label} must be detected before setItem`);
    assert.equal(page.storageValue(key), nextRaw, `${label} must retain the newer external value`);
    assert.equal(findElement(tree, (node) => node.type === "textarea").props.value, "页面待保存副本");
    const conflict = findElement(tree, (node) => node.props.role === "alert" && visibleText(node).includes("其他标签页"));
    assert.ok(conflict, `${label} must expose an accessible conflict warning`);
    assert.doesNotMatch(visibleText(conflict), /外部标题|外部正文/, "the warning must not include external note contents");
    page.runTimers(300);
    assert.equal(page.writes.length, 0, "a rejected explicit save must also cancel the pending autosave");
    page.dispose();
  }
});

test("same-project storage changes and clear events cancel pending autosaves without replacing the editor", async () => {
  const key = api.offlineNoteKey("project-A");
  const originalRaw = api.serializeOfflineNote(note, "2026-12-10T01:02:03.000Z");
  const externalRaw = api.serializeOfflineNote({ title: "另一标签页", body: "更新后的正文" }, "2026-12-10T02:02:03.000Z");

  for (const cleared of [false, true]) {
    const page = createImportPageHarness({ initialStorage: { [key]: originalRaw } });
    let tree = await loadOfflineNotePage(page, "project-A");
    findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "保留中的页面正文" } });
    page.render("project-A");
    assert.equal(page.pendingTimerCount(300), 1);
    if (cleared) page.clearExternalStorage();
    else page.setExternalStorageValue(key, externalRaw);
    page.dispatchStorage({ key: cleared ? null : key, oldValue: cleared ? null : originalRaw });
    tree = page.render("project-A");

    assert.equal(page.pendingTimerCount(300), 0, "the external event must synchronously cancel the save timer");
    assert.ok(findElement(tree, (node) => node.props.role === "alert" && visibleText(node).includes("自动保存已停止")));
    const bodyInput = findElement(tree, (node) => node.type === "textarea");
    assert.equal(bodyInput.props.value, "保留中的页面正文");
    assert.equal(bodyInput.props.disabled, false, "the retained page copy remains editable");
    bodyInput.props.onChange({ target: { value: "冲突后仍可继续整理的副本" } });
    page.render("project-A");
    assert.equal(page.pendingTimerCount(300), 0, "editing during a conflict must not restart autosave");
    page.runTimers(300);
    assert.equal(page.writes.length, 0);
    assert.equal(page.storageValue(key), cleared ? null : externalRaw);
    page.dispose();
  }
});

test("cancelling conflict reload preserves the dirty editor and the external local version", async () => {
  const key = api.offlineNoteKey("project-A");
  const externalRaw = api.serializeOfflineNote({ title: "外部保存版本", body: "外部保存正文" }, "2026-12-10T02:02:03.000Z");
  const page = createImportPageHarness({ confirmResult: false });
  let tree = await loadOfflineNotePage(page, "project-A");
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "不可丢失的页面草稿" } });
  page.render("project-A");
  page.setExternalStorageValue(key, externalRaw);
  page.dispatchStorage({ key });
  tree = page.render("project-A");
  findElement(tree, (node) => node.type === "button" && visibleText(node).includes("重新读取本机版本")).props.onClick();
  tree = page.render("project-A");

  assert.equal(page.confirmCalls.length, 1, "dirty reload requires an explicit discard confirmation");
  assert.equal(findElement(tree, (node) => node.type === "textarea").props.value, "不可丢失的页面草稿");
  assert.ok(findElement(tree, (node) => node.props.role === "alert" && visibleText(node).includes("其他标签页")));
  assert.equal(page.storageValue(key), externalRaw);
  assert.equal(page.writes.length, 0);
});

test("accepting conflict reload rebuilds the baseline and allows saving the loaded version", async () => {
  const key = api.offlineNoteKey("project-A");
  const external = { title: "外部新标题", body: "外部新正文" };
  const externalRaw = api.serializeOfflineNote(external, "2026-12-10T02:02:03.000Z");
  const page = createImportPageHarness();
  let tree = await loadOfflineNotePage(page, "project-A");
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "准备放弃的页面副本" } });
  page.render("project-A");
  page.setExternalStorageValue(key, externalRaw);
  page.dispatchStorage({ key });
  tree = page.render("project-A");
  findElement(tree, (node) => node.type === "button" && visibleText(node).includes("重新读取本机版本")).props.onClick();
  tree = page.render("project-A");

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题").props.value, external.title);
  assert.equal(findElement(tree, (node) => node.type === "textarea").props.value, external.body);
  assert.equal(findElement(tree, (node) => node.props.role === "alert" && visibleText(node).includes("其他标签页")), null);
  assert.doesNotMatch(visibleText(tree), /有未保存修改/);
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "基于新版本继续编辑" } });
  page.render("project-A");
  page.runTimers(300);

  assert.equal(page.writes.length, 1, "a confirmed reload must restore normal persistence against the new baseline");
  assert.equal(api.parseOfflineNote(page.storageValue(key)).title, external.title);
  assert.equal(api.parseOfflineNote(page.storageValue(key)).body, "基于新版本继续编辑");
  assert.doesNotMatch(visibleText(page.render("project-A")), /有未保存修改/);
});

test("conflicted notes can export the retained page copy as TXT and JSON without overwriting storage", async () => {
  const key = api.offlineNoteKey("project-A");
  const retained = { title: "页面保留标题", body: "页面保留正文\n\n第二段🌊" };
  const externalRaw = api.serializeOfflineNote({ title: "外部版本", body: "不应下载此正文" }, "2026-12-10T02:02:03.000Z");
  const page = createImportPageHarness();
  let tree = await loadOfflineNotePage(page, "project-A");
  findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题").props.onChange({ target: { value: retained.title } });
  tree = page.render("project-A");
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: retained.body } });
  page.render("project-A");
  page.setExternalStorageValue(key, externalRaw);
  page.dispatchStorage({ key });
  tree = page.render("project-A");
  const header = findElement(tree, (node) => node.type === "PageHeader");
  const textDownload = findElement(header.props.action, (node) => node.type === "button" && visibleText(node).includes("下载 TXT"));
  const jsonDownload = findElement(header.props.action, (node) => node.type === "button" && visibleText(node).includes("下载 JSON 备份"));
  assert.equal(textDownload.props.disabled, false);
  assert.equal(jsonDownload.props.disabled, false);
  textDownload.props.onClick();
  jsonDownload.props.onClick();

  assert.equal(await page.downloads[0].blob.text(), api.offlineNoteText(retained));
  const backup = JSON.parse(await page.downloads[1].blob.text());
  assert.equal(backup.schema_version, "offline-note.v1");
  assert.equal(backup.title, retained.title);
  assert.equal(backup.body, retained.body);
  assert.equal(page.writes.length, 0);
  assert.equal(page.storageValue(key), externalRaw);
  assert.equal(findElement(page.render("project-A"), (node) => node.type === "textarea").props.value, retained.body);
});

test("storage listeners ignore unrelated projects and storage areas and follow project cleanup", async () => {
  const keyA = api.offlineNoteKey("project-A");
  const keyB = api.offlineNoteKey("project-B");
  const externalB = api.serializeOfflineNote({ title: "项目 B", body: "B 的本机正文" }, "2026-12-10T02:02:03.000Z");
  const page = createImportPageHarness();
  let tree = await loadOfflineNotePage(page, "project-A");
  assert.equal(page.listeners.window.get("storage")?.length, 1);
  const oldListener = page.listeners.window.get("storage")[0];
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "项目 A 待保存" } });
  page.render("project-A");
  page.setExternalStorageValue(keyB, externalB);
  page.dispatchStorage({ key: keyB });
  page.dispatchStorage({ key: keyA, newValue: "unrelated sessionStorage value", storageArea: {} });
  tree = page.render("project-A");
  assert.equal(findElement(tree, (node) => node.props.role === "alert" && visibleText(node).includes("其他标签页")), null);
  assert.equal(page.pendingTimerCount(300), 1, "unrelated storage events must not cancel the current project's autosave");
  page.runTimers(300);
  assert.equal(page.writes.length, 1);

  page.render("project-B");
  assert.equal(page.listeners.window.get("storage")?.length, 0, "the previous project's listener must be removed immediately");
  await Promise.resolve();
  tree = page.render("project-B");
  assert.equal(page.listeners.window.get("storage")?.length, 1);
  assert.notEqual(page.listeners.window.get("storage")[0], oldListener);
  oldListener({ key: keyA, newValue: "late A event" });
  assert.equal(findElement(page.render("project-B"), (node) => node.props.role === "alert" && visibleText(node).includes("其他标签页")), null);
  assert.equal(findElement(tree, (node) => node.type === "textarea").props.value, "B 的本机正文");
  page.dispose();
  assert.equal(page.listeners.window.get("storage")?.length, 0, "unmount must remove the current project's listener");
  page.dispatchStorage({ key: keyB, newValue: "late unmounted event" });
  assert.equal(page.writes.length, 1);
});

test("save shortcut ignores repeats, modified combinations, and an already handled event", async () => {
  const page = createImportPageHarness();
  await loadOfflineNotePage(page, "project-A");
  const ignoredEvents = [
    saveShortcutEvent({ key: "s" }),
    saveShortcutEvent({ ctrlKey: true, shiftKey: true }),
    saveShortcutEvent({ ctrlKey: true, altKey: true }),
    saveShortcutEvent({ ctrlKey: true, defaultPrevented: true }),
  ];
  const repeatedEvent = saveShortcutEvent({ ctrlKey: true, repeat: true });
  const writesBeforeShortcuts = page.writes.length;

  for (const event of ignoredEvents) page.dispatchWindow("keydown", event);
  page.dispatchWindow("keydown", repeatedEvent);

  assert.equal(ignoredEvents.reduce((count, event) => count + event.preventCalls, 0), 0, "unsupported or already handled keys must pass through untouched");
  assert.equal(repeatedEvent.preventCalls, 1, "a repeated save key still suppresses the browser default");
  assert.equal(page.writes.length, writesBeforeShortcuts, "ignored key events must not save");
});

test("save shortcut listener follows the project lifecycle and honors the shared disabled state", () => {
  const pageComponent = pageSourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "OfflineNotesPage");
  assert.ok(pageComponent, "the offline note page should own its keyboard shortcut listener");

  let shortcutEffect;
  const findShortcutEffect = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
      && ts.isArrowFunction(node.arguments[0]) && node.arguments[0].getText(pageSourceFile).includes('addEventListener("keydown"')) {
      shortcutEffect = node;
      return;
    }
    ts.forEachChild(node, findShortcutEffect);
  };
  findShortcutEffect(pageComponent);

  assert.ok(shortcutEffect, "the save shortcut should be installed in a React effect");
  assert.equal(shortcutEffect.arguments[1]?.getText(pageSourceFile), "[params.id]", "project changes must recreate the shortcut handler");
  const effectSource = shortcutEffect.arguments[0].getText(pageSourceFile);
  assert.match(effectSource, /window\.addEventListener\("keydown", handleSaveShortcut\)/);
  assert.match(effectSource, /return\s*\(\)\s*=>\s*window\.removeEventListener\("keydown", handleSaveShortcut\)/, "unmount cleanup must remove the same handler");
  assert.match(pageSource, /event\.repeat \|\| saveShortcut\.current\.fieldsDisabled\) return;[\s\S]*saveShortcut\.current\.save\(\)/, "the shortcut must honor repeat and save-disabled gates");
});

test("save shortcut does not replace unavailable, corrupt, or currently importing note data", async () => {
  const corruptRaw = "{corrupt original note";
  const cases = [
    { label: "unavailable storage", options: { failReads: true }, expectedRaw: null },
    { label: "corrupt note", options: { initialStorage: { [api.offlineNoteKey("project-A")]: corruptRaw } }, expectedRaw: corruptRaw },
  ];

  for (const { label, options, expectedRaw } of cases) {
    const page = createImportPageHarness(options);
    await loadOfflineNotePage(page, "project-A");
    const event = saveShortcutEvent({ ctrlKey: true });
    page.dispatchWindow("keydown", event);

    assert.equal(event.preventCalls, 1, `${label} should still suppress the browser default`);
    assert.equal(page.writes.length, 0, `${label} must not run the page save action`);
    assert.equal(page.storageValue(api.offlineNoteKey("project-A")), expectedRaw, `${label} must remain unchanged`);
    page.dispose();
  }

  const page = createImportPageHarness();
  const tree = await loadOfflineNotePage(page, "project-A");
  await importFrom(page, tree, "pending.txt");
  page.render("project-A");
  assert.equal(page.imports.length, 1, "the synthetic file import should be waiting on validation");
  const event = saveShortcutEvent({ metaKey: true });
  page.dispatchWindow("keydown", event);

  assert.equal(event.preventCalls, 1, "the shortcut remains handled during an import");
  assert.equal(page.writes.length, 0, "an in-progress import disables saving until validation completes");
  page.dispose();
});

test("project changes replace the save shortcut handler and unmount removes it", async () => {
  const projectAKey = api.offlineNoteKey("project-A");
  const projectBKey = api.offlineNoteKey("project-B");
  const projectA = { title: "项目 A", body: "A 的便笺" };
  const projectB = { title: "项目 B", body: "B 的便笺" };
  const page = createImportPageHarness({ initialStorage: {
    [projectAKey]: api.serializeOfflineNote(projectA, "2026-12-10T01:02:03.000Z"),
    [projectBKey]: api.serializeOfflineNote(projectB, "2026-12-10T02:02:03.000Z"),
  } });
  await loadOfflineNotePage(page, "project-A");
  assert.equal(page.listeners.window.get("keydown")?.length, 1);

  page.render("project-B");
  assert.equal(page.listeners.window.get("keydown")?.length, 0, "project cleanup must remove the old project's shortcut listener");
  await Promise.resolve();
  page.render("project-B");
  assert.equal(page.listeners.window.get("keydown")?.length, 1, "the loaded project installs its own shortcut listener");
  const writesBeforeSave = page.writes.length;
  const event = saveShortcutEvent({ ctrlKey: true });
  page.dispatchWindow("keydown", event);

  assert.equal(page.writes.length, writesBeforeSave + 1, "the current project's shortcut should save exactly once");
  assert.equal(api.parseOfflineNote(page.storageValue(projectAKey)).title, projectA.title, "the stale project handler must not overwrite project A");
  assert.equal(api.parseOfflineNote(page.storageValue(projectBKey)).title, projectB.title, "the current shortcut saves project B");

  page.dispose();
  assert.equal(page.listeners.window.get("keydown")?.length, 0, "unmount cleanup must remove the active shortcut listener");
  const writesAfterUnmount = page.writes.length;
  page.dispatchWindow("keydown", saveShortcutEvent({ metaKey: true }));
  assert.equal(page.writes.length, writesAfterUnmount, "an unmounted page cannot save from a stale keyboard handler");
});

test("project changes and unmount cancel pending autosaves without writing an old note", async () => {
  const projectAKey = api.offlineNoteKey("project-A");
  const projectBKey = api.offlineNoteKey("project-B");
  const originalA = { title: "项目 A 原稿", body: "A 已保存内容" };
  const originalB = { title: "项目 B 原稿", body: "B 已保存内容" };
  const page = createImportPageHarness({ initialStorage: {
    [projectAKey]: api.serializeOfflineNote(originalA, "2026-12-10T01:02:03.000Z"),
    [projectBKey]: api.serializeOfflineNote(originalB, "2026-12-10T02:02:03.000Z"),
  } });
  let tree = await loadOfflineNotePage(page, "project-A");
  let bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "A 的待保存改动" } });
  page.render("project-A");
  assert.equal(page.pendingTimerCount(300), 1);

  page.render("project-B");
  assert.equal(page.pendingTimerCount(300), 0, "switching projects must clear the old project's timer");
  await Promise.resolve();
  tree = page.render("project-B");
  page.runTimers(300);
  assert.equal(page.writes.length, 0, "a cancelled A timer cannot write after switching to B");
  assert.deepEqual(JSON.parse(JSON.stringify(api.parseOfflineNote(page.storageValue(projectAKey)))), { ...originalA, saved_at: "2026-12-10T01:02:03.000Z" });
  assert.deepEqual(JSON.parse(JSON.stringify(api.parseOfflineNote(page.storageValue(projectBKey)))), { ...originalB, saved_at: "2026-12-10T02:02:03.000Z" });

  bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  bodyInput.props.onChange({ target: { value: "B 卸载前待保存" } });
  page.render("project-B");
  assert.equal(page.pendingTimerCount(300), 1, "the active project schedules its own autosave");
  page.dispose();
  assert.equal(page.pendingTimerCount(300), 0, "unmount cleanup must clear the active autosave timer");
  page.runTimers(300);
  assert.equal(page.writes.length, 0, "an unmounted editor cannot persist a late autosave");
  assert.deepEqual(JSON.parse(JSON.stringify(api.parseOfflineNote(page.storageValue(projectBKey)))), { ...originalB, saved_at: "2026-12-10T02:02:03.000Z" });
});

test("an A import cannot overwrite notes after switching A→B→A while reading", async () => {
  const page = createImportPageHarness();
  const oldFile = { name: "old.txt", size: 1 };
  const importedOld = { title: "旧项目文件", body: "不得写入" };

  page.render("A");
  await Promise.resolve();
  let tree = page.render("A");
  await importFrom(page, tree, oldFile.name);
  assert.equal(page.imports.length, 1);

  page.render("B");
  await Promise.resolve();
  page.render("B");
  page.render("A");
  await Promise.resolve();
  tree = page.render("A");
  page.imports[0].request.resolve(importedOld);
  await Promise.resolve();
  await Promise.resolve();
  tree = page.render("A");

  assert.equal(page.writes.length, 0, "the superseded file must not write to the active project's localStorage");
  assert.doesNotMatch(visibleText(tree), /旧项目文件|已导入并保存在此浏览器的本机存储中/);
});

test("a stale A import failure cannot surface in the active A page after A→B→A", async () => {
  const page = createImportPageHarness();

  page.render("A");
  await Promise.resolve();
  let tree = page.render("A");
  await importFrom(page, tree, "old.txt");

  page.render("B");
  await Promise.resolve();
  page.render("B");
  page.render("A");
  await Promise.resolve();
  tree = page.render("A");
  await importFrom(page, tree, "fresh.txt");

  page.imports[0].request.reject(new Error("旧文件读取失败"));
  await Promise.resolve();
  await Promise.resolve();
  tree = page.render("A");

  assert.match(visibleText(tree), /正在导入…/, "the stale failure must not clear the newer import's pending state");
  assert.doesNotMatch(visibleText(tree), /旧文件读取失败/);
  assert.equal(page.writes.length, 0);

  page.imports[1].request.resolve({ title: "当前导入", body: "应保留" });
  await Promise.resolve();
  await Promise.resolve();
  tree = page.render("A");
  assert.equal(page.writes.length, 1, "the current import still completes after the stale failure");
  assert.equal(JSON.parse(page.writes[0].value).title, "当前导入");
  page.runTimers(300);
  assert.equal(page.writes.length, 1, "an imported note is persisted immediately and is not duplicated by an autosave timer");
  assert.doesNotMatch(visibleText(tree), /正在导入…/);
});

test("a validated import stays editable after localStorage fails and can be saved on retry", async () => {
  const previousNote = { title: "原有便笺", body: "原有正文仍保留。" };
  const importedNote = { title: "导入的新便笺", body: "新正文第一段。\n\n新正文第二段。" };
  const originalRaw = api.serializeOfflineNote(previousNote, "2026-12-10T01:02:03.000Z");
  const key = api.offlineNoteKey("A");
  const page = createImportPageHarness({ initialStorage: { [key]: originalRaw }, failWrites: true });

  page.render("A");
  await Promise.resolve();
  let tree = page.render("A");
  await importFrom(page, tree, "new-note.json");
  assert.equal(page.imports.length, 1, "the synthetic validated backup reaches the import completion path");
  page.imports[0].request.resolve(importedNote);
  await Promise.resolve();
  await Promise.resolve();

  tree = page.render("A");
  const titleInput = findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题");
  const bodyInput = findElement(tree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");
  assert.equal(titleInput.props.value, importedNote.title, "the imported title remains in the editor after persistence fails");
  assert.equal(bodyInput.props.value, importedNote.body, "the imported paragraphs remain in the editor after persistence fails");
  assert.match(visibleText(tree), /有未保存修改/, "the failed import is explicitly marked unsaved");
  assert.equal(page.storageValue(key), originalRaw, "a failed write leaves the prior saved backup untouched");

  page.setFailWrites(false);
  const saveButton = findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机"));
  assert.ok(saveButton, "the retained import can be retried through the normal save action");
  saveButton.props.onClick();

  tree = page.render("A");
  const saved = api.parseOfflineNote(page.storageValue(key));
  assert.equal(saved.title, importedNote.title, "a successful retry stores the imported title");
  assert.equal(saved.body, importedNote.body, "a successful retry stores the imported body");
  assert.ok(Number.isFinite(Date.parse(saved.saved_at)), "a successful retry writes a valid save timestamp");
  assert.doesNotMatch(visibleText(tree), /有未保存修改/, "successful retry clears the unsaved marker");
});

test("failed local saves mark the note dirty and prevent browser unload", async () => {
  const page = createImportPageHarness({ failWrites: true });
  await makeOfflineNoteDirty(page);
  page.runTimers(300);
  const tree = page.render("A");
  assert.match(visibleText(tree), /有未保存修改/);
  assert.match(visibleText(tree), /保存失败/);

  const event = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };
  page.dispatchWindow("beforeunload", event);

  assert.equal(event.prevented, true, "the browser unload must be cancelled for a dirty note");
  assert.equal(event.returnValue, "", "the browser must receive the beforeunload confirmation signal");

  page.setFailWrites(false);
  const saveButton = findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机"));
  saveButton.props.onClick();
  const saved = api.parseOfflineNote(page.storageValue(api.offlineNoteKey("A")));
  assert.equal(saved.body, "未能保存的便笺内容", "a failed autosave remains available for explicit retry");
  assert.doesNotMatch(visibleText(page.render("A")), /有未保存修改/, "successful retry clears dirty state");
});

test("a clean offline note does not block browser unload or ordinary site navigation", async () => {
  const page = createImportPageHarness();
  page.render("A");
  await Promise.resolve();
  page.render("A");
  await Promise.resolve();

  const unload = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };
  page.dispatchWindow("beforeunload", unload);
  const click = navigationClick({ href: "http://localhost/projects/A/chapters" });
  page.dispatchDocument("click", click);

  assert.equal(unload.prevented, false, "a saved note must not trigger the browser unload prompt");
  assert.equal(unload.returnValue, undefined);
  assert.equal(page.confirmCalls.length, 0, "a saved note must not prompt before site navigation");
});

test("cancelling site navigation preserves the unsaved note and stops Next Link navigation", async () => {
  const page = createImportPageHarness({ failWrites: true, confirmResult: false });
  const tree = await makeOfflineNoteDirty(page);
  assert.ok(page.listeners.document.get("click")?.length, "the dirty note must install a site-navigation guard");
  let nextLinkCalls = 0;
  page.addDocumentListener("click", () => { nextLinkCalls += 1; });

  const click = navigationClick({ href: "http://localhost/projects/A/chapters" });
  page.dispatchDocument("click", click);
  const updatedTree = page.render("A");
  const body = findElement(updatedTree, (node) => node.type === "textarea" && node.props["aria-label"] === "想法与写作记录");

  assert.equal(page.confirmCalls.length, 1, "leaving a dirty note asks for confirmation");
  assert.equal(click.defaultPrevented, true);
  assert.equal(click.immediatePropagationStopped, true, "later Next Link handlers must not navigate after cancellation");
  assert.equal(nextLinkCalls, 0);
  assert.equal(body.props.value, "未能保存的便笺内容", "cancelling navigation keeps the editor contents");
  assert.match(visibleText(tree), /有未保存修改/);
});

test("confirming site navigation lets Next Link continue", async () => {
  const page = createImportPageHarness({ failWrites: true, confirmResult: true });
  await makeOfflineNoteDirty(page);
  let nextLinkCalls = 0;
  page.addDocumentListener("click", () => { nextLinkCalls += 1; });

  const click = navigationClick({ href: "http://localhost/projects/A/chapters" });
  page.dispatchDocument("click", click);

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(click.defaultPrevented, false, "confirming must permit the original navigation");
  assert.equal(click.immediatePropagationStopped, false);
  assert.equal(nextLinkCalls, 1, "the Next Link listener must receive an accepted navigation");
});

test("cancelling browser back restores the offline note URL", async () => {
  const page = createImportPageHarness({ failWrites: true, confirmResult: false });
  await makeOfflineNoteDirty(page);
  const historyBeforePop = page.historyCalls.length;
  page.setLocation("http://localhost/projects/A/chapters");

  page.dispatchWindow("popstate", popStateEvent());

  assert.equal(page.confirmCalls.length, 1);
  assert.ok(page.historyCalls.length > historyBeforePop, "cancelling back must restore a history entry");
  assert.equal(page.historyCalls.at(-1)[2], "http://localhost/projects/A/offline-notes", "the restored entry must return to the editor");
});

test("confirming browser back does not restore the current offline note URL", async () => {
  const page = createImportPageHarness({ failWrites: true, confirmResult: true });
  await makeOfflineNoteDirty(page);
  const historyBeforePop = page.historyCalls.length;
  page.setLocation("http://localhost/projects/A/chapters");

  page.dispatchWindow("popstate", popStateEvent());

  assert.equal(page.confirmCalls.length, 1);
  assert.equal(page.historyCalls.length, historyBeforePop, "accepted back navigation must not push the editor back onto history");
  assert.equal(page.historyCalls.at(-1)?.[2], undefined);
});

test("dirty note navigation guard ignores external, new-tab, download, modified, and same-route links", async () => {
  const page = createImportPageHarness({ failWrites: true, confirmResult: false });
  await makeOfflineNoteDirty(page);
  assert.ok(page.listeners.document.get("click")?.length, "the dirty note must install a site-navigation guard");
  const ignoredLinks = [
    ["external", { href: "https://outside.example/projects/A/chapters" }, {}],
    ["new tab", { href: "http://localhost/projects/A/chapters", target: "_blank" }, {}],
    ["download", { href: "http://localhost/projects/A/chapters", download: "" }, {}],
    ["control-click", { href: "http://localhost/projects/A/chapters" }, { ctrlKey: true }],
    ["meta-click", { href: "http://localhost/projects/A/chapters" }, { metaKey: true }],
    ["shift-click", { href: "http://localhost/projects/A/chapters" }, { shiftKey: true }],
    ["alt-click", { href: "http://localhost/projects/A/chapters" }, { altKey: true }],
    ["current route", { href: "http://localhost/projects/A/offline-notes#draft" }, {}],
  ];

  for (const [label, anchor, modifiers] of ignoredLinks) {
    const click = navigationClick(anchor, modifiers);
    page.dispatchDocument("click", click);
    assert.equal(click.defaultPrevented, false, `${label} must not be blocked`);
    assert.equal(click.immediatePropagationStopped, false, `${label} must not stop other handlers`);
  }

  assert.equal(page.confirmCalls.length, 0, "links that do not leave this page must not open the dirty-note prompt");
});

test("the chapter editor saved prose can be backed up and reopened in an independent twelve-chapter book", async () => {
  const bookExports = {};
  const bookSource = fs.readFileSync(path.join(__dirname, "offline-book.ts"), "utf8");
  vm.runInNewContext(ts.transpileModule(bookSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports: bookExports, TextEncoder, Date, require(name) {
    assert.equal(name, "./offline-notes");
    return api;
  } });
  const chapterId = bookExports.offlineBookChapterId("local", 7);
  const editor = createImportPageHarness();
  let tree = await loadOfflineNotePage(editor, chapterId);
  findElement(tree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题").props.onChange({ target: { value: "合成第七章" } });
  tree = editor.render(chapterId);
  findElement(tree, (node) => node.type === "textarea").props.onChange({ target: { value: "只用于本机流程合成测试。🌊\n\n保存、备份与恢复保留段落。" } });
  tree = editor.render(chapterId);
  findElement(tree, (node) => node.type === "button" && visibleText(node).includes("立即保存到本机")).props.onClick();
  const storage = new Map([[api.offlineNoteKey(chapterId), editor.storageValue(api.offlineNoteKey(chapterId))]]);
  const memoryStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  };
  const original = storage.get(api.offlineNoteKey(chapterId));
  const backup = bookExports.parseOfflineBook(bookExports.serializeOfflineBook(bookExports.readOfflineBook(memoryStorage, "local")));
  bookExports.restoreOfflineBook(memoryStorage, backup, "reopened-copy");
  const restoredId = bookExports.offlineBookChapterId("reopened-copy", 7);
  const restored = createImportPageHarness({ initialStorage: Object.fromEntries(storage) });
  const restoredTree = await loadOfflineNotePage(restored, restoredId);
  assert.equal(findElement(restoredTree, (node) => node.type === "input" && node.props["aria-label"] === "便笺标题").props.value, "合成第七章");
  assert.equal(findElement(restoredTree, (node) => node.type === "textarea").props.value, "只用于本机流程合成测试。🌊\n\n保存、备份与恢复保留段落。");
  assert.equal(storage.get(api.offlineNoteKey(chapterId)), original, "opening a backup cannot replace the source chapter");
  editor.dispose();
  restored.dispose();
});
