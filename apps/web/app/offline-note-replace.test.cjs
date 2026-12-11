const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const pagePath = path.join(__dirname, "projects", "[id]", "offline-notes", "page.tsx");
const pageSource = fs.readFileSync(pagePath, "utf8");
const page = ts.createSourceFile(pagePath, pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functions = new Map();
function collectFunctions(node) {
  if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node.getText(page));
  ts.forEachChild(node, collectFunctions);
}
collectFunctions(page);

for (const name of ["offlineNoteMatches", "latestBody", "replaceCurrentMatch", "undoCurrentReplacement"]) {
  assert.ok(functions.has(name), `offline notes page should define ${name}`);
}

function createHarness(overrides = {}) {
  const context = {
    params: { id: "project-a" },
    projectLoaded: true,
    projectIdChanged: () => false,
    fieldsDisabled: false,
    hasStorageConflict: false,
    importing: false,
    searchIndex: 1,
    searchQuery: "潮汐",
    replacementText: "替换",
    body: "前文 🌊潮汐 中段 潮汐🌊后文",
    pendingAutosave: { current: null },
    selectedSearch: { current: null },
    projectGeneration: { current: 0 },
    undoReplacement: null,
    undoAvailable: false,
    queuedUndoReplacement: undefined,
    setBody(value) { context.body = value; },
    setSearchIndex(value) { context.searchIndex = value; },
    setUndoReplacement(value) {
      context.queuedUndoReplacement = value;
    },
    editBody(value) {
      context.body = value;
      context.pendingAutosave.current = { projectId: context.params.id, note: { title: "测试便笺", body: value } };
      context.calls.push(value);
      context.setUndoReplacement(null);
    },
    calls: [],
  };
  Object.assign(context, overrides);
  context.latestBody = () => {
    const pending = context.pendingAutosave.current;
    return pending?.projectId === context.params.id ? pending.note.body : context.body;
  };
  const matchModule = { exports: {} };
  const matchProgram = `${functions.get("offlineNoteMatches")}\nexports.offlineNoteMatches = offlineNoteMatches;`;
  vm.runInNewContext(ts.transpileModule(matchProgram, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports: matchModule.exports });
  context.offlineNoteMatches = matchModule.exports.offlineNoteMatches;
  context.searchMatches = context.offlineNoteMatches(context.body, context.searchQuery);
  if (!Object.hasOwn(overrides, "selectedSearch")) {
    const match = context.searchMatches[context.searchIndex];
    context.selectedSearch.current = match ? {
      projectId: context.params.id,
      generation: context.projectGeneration.current,
      query: context.searchQuery,
      body: context.body,
      index: context.searchIndex,
      start: match.start,
      end: match.end,
    } : null;
  }
  context.undoAvailable = Boolean(context.undoReplacement
    && context.undoReplacement.projectId === context.params.id
    && context.undoReplacement.generation === context.projectGeneration.current
    && context.latestBody() === context.undoReplacement.after);

  const program = [
    functions.get("offlineNoteMatches"),
    functions.get("latestBody"),
    functions.get("replaceCurrentMatch"),
    functions.get("undoCurrentReplacement"),
    "exports.handlers = { replaceCurrentMatch, undoCurrentReplacement };",
  ].join("\n");
  const compiled = ts.transpileModule(program, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  context.exports = module.exports;
  context.module = module;
  vm.runInNewContext(compiled, context);
  const flushState = () => {
    if (context.queuedUndoReplacement !== undefined) {
      context.undoReplacement = context.queuedUndoReplacement;
      context.queuedUndoReplacement = undefined;
      context.undoAvailable = Boolean(context.undoReplacement
        && context.undoReplacement.projectId === context.params.id
        && context.undoReplacement.generation === context.projectGeneration.current
        && context.latestBody() === context.undoReplacement.after);
    }
  };
  context.handlers = Object.fromEntries(Object.entries(module.exports.handlers).map(([name, handler]) => [name, (...args) => {
    const result = handler(...args);
    flushState();
    return result;
  }]));
  return context;
}

test("replace changes only the selected Unicode match and treats replacement text literally", () => {
  const replacement = "$& 🌊\n新句";
  const state = createHarness({ replacementText: replacement });
  const before = state.body;
  const selected = state.searchMatches[1];
  state.handlers.replaceCurrentMatch();

  assert.equal(state.calls.length, 1, "replacement uses the normal local edit path once");
  assert.equal(state.calls[0], `${before.slice(0, selected.start)}${replacement}${before.slice(selected.end)}`);
  assert.equal(state.calls[0].split("潮汐").length - 1, 1, "the unselected occurrence remains untouched");
  assert.equal(state.searchIndex, -1, "a completed replacement clears the old search selection");
  assert.equal(state.undoReplacement.before, before);
  assert.equal(state.undoReplacement.after, state.calls[0]);
});

test("an empty replacement deletes only the selected match and one undo restores the draft", () => {
  const state = createHarness({ replacementText: "" });
  const before = state.body;
  const selected = state.searchMatches[1];
  state.handlers.replaceCurrentMatch();

  const after = `${before.slice(0, selected.start)}${before.slice(selected.end)}`;
  assert.equal(state.calls.at(-1), after);
  assert.equal(state.undoAvailable, true);
  state.handlers.undoCurrentReplacement();
  assert.equal(state.calls.at(-1), before);
  assert.equal(state.undoReplacement, null, "undo is one-shot");
});

test("replacement refuses missing, stale, disabled, conflicting, and foreign-project selections", () => {
  const match = { start: 12, end: 14 };
  const cases = [
    ["no active selection", { searchIndex: -1 }],
    ["missing selection snapshot", { selectedSearch: { current: null } }],
    ["selection from another project", { selectedSearch: { current: { projectId: "project-b", generation: 0, query: "潮汐", body: "前文 🌊潮汐 中段 潮汐🌊后文", index: 1, ...match } } }],
    ["stale selected text", { pendingAutosave: { current: { projectId: "project-a", note: { title: "测试便笺", body: "已经改过的内容" } } } }],
    ["fields disabled", { fieldsDisabled: true }],
    ["storage conflict", { hasStorageConflict: true }],
    ["route changed", { projectIdChanged: () => true }],
    ["project not loaded", { projectLoaded: false }],
  ];
  for (const [label, overrides] of cases) {
    const state = createHarness(overrides);
    state.handlers.replaceCurrentMatch();
    assert.equal(state.calls.length, 0, `${label} must not edit the local draft`);
  }
});

test("undo is refused when the draft no longer equals the recorded replacement", () => {
  const state = createHarness({
    undoReplacement: { projectId: "project-a", generation: 0, before: "before", after: "different current text" },
    undoAvailable: false,
  });
  state.handlers.undoCurrentReplacement();
  assert.equal(state.calls.length, 0);
  assert.equal(state.body, "前文 🌊潮汐 中段 潮汐🌊后文");
});

test("replacement controls are disabled until selection is current and edits use the local autosave path", () => {
  assert.match(pageSource, /aria-label="替换为"[^>]*onChange=\{\(event\)\s*=>\s*setReplacementText\(event\.target\.value\)\}/);
  assert.match(pageSource, /onClick=\{replaceCurrentMatch\}\s*disabled=\{!canReplaceCurrentMatch\}/);
  assert.match(pageSource, /onClick=\{undoCurrentReplacement\}\s*disabled=\{!undoAvailable\s*\|\|\s*fieldsDisabled\s*\|\|\s*hasStorageConflict\s*\|\|\s*importing\}/);
  assert.match(functions.get("replaceCurrentMatch"), /editBody\(nextBody\)/, "replacement goes through ordinary local edit/autosave handling");
  assert.doesNotMatch(functions.get("replaceCurrentMatch"), /\bfetch\s*\(/, "replacement must not call the server");
  assert.match(functions.get("undoCurrentReplacement"), /editBody\(undoReplacement!\.before\)/);
});
