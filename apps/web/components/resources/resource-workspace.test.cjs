const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const page = fs.readFileSync(path.join(__dirname, "resource-workspace.tsx"), "utf8");
const sourceFile = ts.createSourceFile("resource-workspace.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let currentSelectionGuard;
let selectChapterDeclaration;
const visit = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "isCurrentChapterSelection") currentSelectionGuard = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "selectChapter") selectChapterDeclaration = node;
  ts.forEachChild(node, visit);
};
visit(sourceFile);
assert.ok(currentSelectionGuard, "chapter selection freshness should stay testable");
assert.ok(selectChapterDeclaration, "chapter selection should stay testable through its real handler");
const compiledGuard = ts.transpileModule(`${currentSelectionGuard.getText(sourceFile)}\nexports.guard = isCurrentChapterSelection;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const guardExports = {};
vm.runInNewContext(compiledGuard, { exports: guardExports });
const compiled = ts.transpileModule(
  `${currentSelectionGuard.getText(sourceFile)}\n${selectChapterDeclaration.getText(sourceFile)}\nexports.isCurrentChapterSelection = isCurrentChapterSelection;\nexports.selectChapter = selectChapter;`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createHarness(projectId = "project-a") {
  const calls = { requests: [], selected: [], drafts: [] };
  const pending = new Map();
  const state = {
    projectId,
    selectionRequest: { current: 0 },
    currentProjectId: { current: projectId },
    selectedChapterId: { current: null },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    projectId: state.projectId,
    selectionRequest: state.selectionRequest,
    currentProjectId: state.currentProjectId,
    selectedChapterId: state.selectedChapterId,
    setSelected(value) { calls.selected.push(value); },
    setDraft(value) { calls.drafts.push(value); },
    api(requestPath) {
      calls.requests.push(requestPath);
      const request = deferred();
      pending.set(requestPath, request);
      return request.promise;
    },
  });
  return { calls, pending, state, ...exports };
}

const draftListPath = (chapterId) => `/projects/project-a/chapters/${chapterId}/writer/drafts`;
const draftDetailPath = (chapterId, draftId) => `${draftListPath(chapterId)}/${draftId}`;
const chapter = (id, number) => ({ id, number, title: `合成第${number}章` });
async function flushPromiseContinuations() { await new Promise((resolve) => setImmediate(resolve)); }
function resolveRequest(harness, requestPath, value) {
  const request = harness.pending.get(requestPath);
  assert.ok(request, `expected pending request: ${requestPath}`);
  request.resolve(value);
}

test("the chapter selection guard rejects stale request, project, and chapter ownership", () => {
  assert.equal(harnessGuard(1, 1, "project-a", "project-a", "chapter-a", "chapter-a"), true);
  assert.equal(harnessGuard(1, 2, "project-a", "project-a", "chapter-a", "chapter-a"), false);
  assert.equal(harnessGuard(1, 1, "project-a", "project-b", "chapter-a", "chapter-a"), false);
  assert.equal(harnessGuard(1, 1, "project-a", "project-a", "chapter-a", "chapter-b"), false);
});

function harnessGuard(...args) { return guardExports.guard(...args); }

test("a late chapter A draft detail cannot replace chapter B after B finishes first", async () => {
  const harness = createHarness();
  const requestA = harness.selectChapter(chapter("chapter-a", 1));
  resolveRequest(harness, draftListPath("chapter-a"), [{ id: "draft-a" }]);
  await flushPromiseContinuations();
  assert.ok(harness.pending.has(draftDetailPath("chapter-a", "draft-a")), "chapter A detail should be in flight before selecting B");

  const requestB = harness.selectChapter(chapter("chapter-b", 2));
  resolveRequest(harness, draftListPath("chapter-b"), [{ id: "draft-b" }]);
  await flushPromiseContinuations();
  resolveRequest(harness, draftDetailPath("chapter-b", "draft-b"), { id: "draft-b", status: "PENDING", prose: "B 的合成草稿" });
  await requestB;

  resolveRequest(harness, draftDetailPath("chapter-a", "draft-a"), { id: "draft-a", status: "VALIDATED", prose: "A 的迟到合成草稿" });
  await requestA;

  assert.equal(harness.calls.selected.at(-1).id, "chapter-b");
  assert.deepEqual(harness.calls.drafts.map((draft) => draft?.id ?? null), [null, null, "draft-b"]);
  assert.equal(harness.calls.drafts.at(-1).status, "PENDING", "the validated A draft cannot enable adoption while B is selected");
});

test("a late chapter A draft list does not request detail or change chapter B state", async () => {
  const harness = createHarness();
  const requestA = harness.selectChapter(chapter("chapter-a", 1));
  const requestB = harness.selectChapter(chapter("chapter-b", 2));
  resolveRequest(harness, draftListPath("chapter-b"), [{ id: "draft-b" }]);
  await flushPromiseContinuations();
  resolveRequest(harness, draftDetailPath("chapter-b", "draft-b"), { id: "draft-b", status: "VALIDATED", prose: "B 的合成草稿" });
  await requestB;

  resolveRequest(harness, draftListPath("chapter-a"), [{ id: "draft-a" }]);
  await requestA;

  assert.equal(harness.calls.requests.includes(draftDetailPath("chapter-a", "draft-a")), false, "stale chapter A must not trigger its detail request");
  assert.equal(harness.calls.selected.at(-1).id, "chapter-b");
  assert.deepEqual(harness.calls.drafts.map((draft) => draft?.id ?? null), [null, null, "draft-b"]);
});

test("resource search misses are distinct from empty collections and can be cleared", () => {
  assert.match(page, /items\.length === 0 \? \(query\.data\?\.length \? <EmptyState title="没有匹配结果"/);
  assert.match(page, /description="更换关键词，或清除搜索与筛选条件。" action=\{<button className="secondary" type="button" onClick=\{\(\) => \{ setSearch\(""\); setFilter\("全部"\); \}\}>清除搜索与筛选<\/button>\}/);
  assert.match(page, /<EmptyState title=\{`还没有\$\{spec\.title\}`\}/, "a truly empty collection should keep its create-first guidance");
});
