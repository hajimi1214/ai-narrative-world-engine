const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

let loadInitializer;
const findLoad = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "load") {
    loadInitializer = node.initializer;
    return;
  }
  ts.forEachChild(node, findLoad);
};
findLoad(sourceFile);
assert.ok(loadInitializer, "planning data should be loaded through a testable load handler");
const currentLoadGuard = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentPlanningLoad");
assert.ok(currentLoadGuard, "planning load freshness should use a testable project-and-request guard");
const guardExports = {};
const guardCompiled = ts.transpileModule(`${currentLoadGuard.getText(sourceFile)}\nexports.isCurrentPlanningLoad = isCurrentPlanningLoad;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(guardCompiled, { exports: guardExports });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createPlanningLoader() {
  const calls = { busy: [], errors: [], plans: [], premises: [], forms: [], messages: [], views: [], saved: [] };
  const params = { id: "project-a" };
  const currentProjectId = { current: "project-a" };
  const planningLoadRequest = { current: 0 };
  const requests = new Map();
  for (const projectId of ["project-a", "project-b"]) {
    requests.set(`${projectId}:plan`, deferred());
    requests.set(`${projectId}:project`, deferred());
  }
  const compiled = ts.transpileModule(`exports.load = ${loadInitializer.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    Promise,
    params,
    currentProjectId,
    planningLoadRequest,
    isCurrentPlanningLoad: guardExports.isCurrentPlanningLoad,
    allowDiscard() { return true; },
    setBusy(value) { calls.busy.push(value); },
    setError(value) { calls.errors.push(value); },
    setPlan(value) { calls.plans.push(value); },
    setPremise(value) { calls.premises.push(value); },
    setForm(value) { calls.forms.push(value); },
    setChapter() {},
    setVolume() {},
    setArc() {},
    setView(value) { calls.views.push(value); },
    setMessage(value) { calls.messages.push(value); },
    savedMacroPlan: { current: {} },
    markSaved(value) { calls.saved.push(value); },
    planningEditorSnapshot(...values) { return JSON.stringify(values); },
    blank: { inspiration: "", genre: "" },
    api(path) {
      const projectId = path.split("/")[2];
      return requests.get(`${projectId}:${path.endsWith("/planning/plan") ? "plan" : "project"}`).promise;
    },
  });
  return { calls, load: exports.load, params, currentProjectId, planningLoadRequest, requests };
}

async function flushPromises() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("planning volume tree exposes expanded state and controls a stable subtree", () => {
  assert.equal(sourceFile.parseDiagnostics.length, 0, "planning page TSX should parse");
  assert.match(source, /const isOpen = Boolean\(open\[item\.number\]\)/);
  assert.match(source, /const childrenId = `plan-volume-\$\{plan\.id\}-\$\{item\.number\}-children`/);
  assert.match(source, /aria-expanded=\{isOpen\} aria-controls=\{childrenId\}/);
  assert.match(source, /<div id=\{childrenId\} className="tree-children" style=\{\{ display: isOpen \? undefined : "none" \}\}/);
  assert.match(source, /if \(selectNode\("volume", item\)\) setOpen\(\(current\) => \(\{ \.\.\.current, \[item\.number\]: !current\[item\.number\] \}\)\)/);
});

test("selected chapter task links to its workbench only in chapter view", () => {
  assert.match(source, /action=\{view === "chapter" && chapter \? <Link className="button secondary" href=\{`\/projects\/\$\{params\.id\}\/chapters\?chapter_number=\$\{chapter\.number\}`\}>打开章节工作台<\/Link> : undefined\}/);
});

test("locked chapter task fields are read-only", () => {
  assert.match(source, /disabled=\{busy \|\| \(view === "chapter" && Boolean\(chapter\?\.locked\)\)\}/);
  assert.match(source, /\{chapter\.locked && <StatusBadge value="已锁定，不能直接修改" \/>\}/);
});

test("a late successful load from the previous project cannot overwrite the current planning page", async () => {
  const harness = createPlanningLoader();
  harness.load(false);
  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.load(false);

  harness.requests.get("project-b:plan").resolve({ plan: null });
  harness.requests.get("project-b:project").resolve({ story_seed: "B 项目的合成故事种子" });
  await flushPromises();

  assert.deepEqual(harness.calls.premises, ["B 项目的合成故事种子"]);
  assert.equal(harness.calls.forms.length, 1);
  assert.equal(harness.calls.forms[0].inspiration, "B 项目的合成故事种子");
  assert.deepEqual(harness.calls.busy, [true, true, false]);
  assert.deepEqual(harness.calls.errors, []);
  const afterCurrentProjectLoad = JSON.stringify(harness.calls);

  harness.requests.get("project-a:plan").resolve({ plan: null });
  harness.requests.get("project-a:project").resolve({ story_seed: "A 项目的过期合成故事种子" });
  await flushPromises();

  assert.equal(JSON.stringify(harness.calls), afterCurrentProjectLoad, "stale success and finally must not write project state or busy state");
});

test("a late failed load from the previous project cannot surface an error or clear current loading", async () => {
  const harness = createPlanningLoader();
  harness.load(false);
  harness.params.id = "project-b";
  harness.currentProjectId.current = "project-b";
  harness.load(false);

  harness.requests.get("project-a:plan").reject(new Error("旧项目请求失败"));
  await flushPromises();

  assert.deepEqual(harness.calls.errors, [], "stale failure must not surface on the current project");
  assert.deepEqual(harness.calls.busy, [true, true], "stale finally must not clear the current project's loading state");

  harness.requests.get("project-b:plan").resolve({ plan: null });
  harness.requests.get("project-b:project").resolve({ story_seed: "B 项目的合成故事种子" });
  await flushPromises();
  harness.requests.get("project-a:project").resolve({ story_seed: "A 项目的过期合成故事种子" });
  await flushPromises();

  assert.deepEqual(harness.calls.premises, ["B 项目的合成故事种子"]);
  assert.deepEqual(harness.calls.busy, [true, true, false]);
  assert.deepEqual(harness.calls.errors, []);
});
