const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "project-shell.tsx"), "utf8");
const sourceFile = ts.createSourceFile("project-shell.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "activeNavigationHref");
assert.equal(declarations.length, 1, "sidebar route matching should stay testable");
const compiled = ts.transpileModule(`export ${declarations[0].getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const projectStatusDeclarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "projectStatusLabel");
assert.equal(projectStatusDeclarations.length, 1, "project status labeling should stay testable");
const projectStatusCompiled = ts.transpileModule(`${projectStatusDeclarations[0].getText(sourceFile)}\nexports.projectStatusLabel = projectStatusLabel;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectStatusHelper = {};
const displayStatusCalls = [];
vm.runInNewContext(projectStatusCompiled, {
  exports: projectStatusHelper,
  displayStatus: (status) => { displayStatusCalls.push(status); return `mapped:${status}`; },
});

const projectLoadFunction = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentProjectLoad");
assert.ok(projectLoadFunction, "project summary requests should expose a testable ownership guard");
const projectLoadCompiled = ts.transpileModule(`export ${projectLoadFunction.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectLoadHelper = {};
vm.runInNewContext(projectLoadCompiled, { exports: projectLoadHelper });

let projectLoadEffect;
let retryHandler;
const findProjectLoadEffect = (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect"
    && node.arguments[1]?.getText(sourceFile) === "[projectId, projectRetry]") {
    projectLoadEffect = node.arguments[0];
  }
  if (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === "onClick" && node.initializer && ts.isJsxExpression(node.initializer)
    && node.initializer.expression?.getText(sourceFile).includes("setProjectRetry((value) => value + 1)")) {
    retryHandler = node.initializer.expression;
  }
  ts.forEachChild(node, findProjectLoadEffect);
};
findProjectLoadEffect(sourceFile);
assert.ok(projectLoadEffect && ts.isArrowFunction(projectLoadEffect), "the project summary request effect should remain testable");
assert.ok(retryHandler, "the topbar retry button should expose a testable local handler");
const projectLoadRuntimeCompiled = ts.transpileModule(`exports.loadEffect = ${projectLoadEffect.getText(sourceFile)}; exports.retry = ${retryHandler.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createProjectLoadHarness(initialProjectId = "project-a") {
  const calls = [];
  const states = [];
  let projectId = initialProjectId;
  let retryCount = 0;
  const requestSequence = { current: 0 };
  const projectIdRef = { current: initialProjectId };
  function makeRuntime() {
    const runtime = {};
    vm.runInNewContext(projectLoadRuntimeCompiled, {
      exports: runtime,
      AbortController,
      localStorage: { getItem: () => null },
      projectId,
      projectRetry: retryCount,
      projectLoadSequence: requestSequence,
      currentProjectId: projectIdRef,
      isCurrentProjectLoad: projectLoadHelper.isCurrentProjectLoad,
      setCollapsed() {},
      setProjectLoadState(value) { states.push(value); },
      setProjectRetry(update) { retryCount = typeof update === "function" ? update(retryCount) : update; },
      api(url, options) {
        const request = deferred();
        calls.push({ url, signal: options.signal, ...request });
        return request.promise;
      },
    });
    return runtime;
  }
  return {
    calls,
    states,
    requestSequence,
    projectIdRef,
    get retryCount() { return retryCount; },
    get projectId() { return projectId; },
    setProjectId(value) {
      projectId = value;
      projectIdRef.current = value;
    },
    loadEffect() { return makeRuntime().loadEffect(); },
    retry() {
      runtime.retry = vm.runInNewContext(`(${retryHandler.getText(sourceFile)})`, {
        projectId,
        setProjectLoadState(value) { states.push(value); },
        setProjectRetry(update) { retryCount = typeof update === "function" ? update(retryCount) : update; },
      });
      makeRuntime().retry();
    },
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

test("nested routes select only the longest matching sidebar destination", () => {
  const hrefs = ["/projects/book", "/projects/book/director", "/projects/book/director/auto"];
  assert.equal(helper.activeNavigationHref("/projects/book/director/auto/runs/42", hrefs), "/projects/book/director/auto");
  assert.equal(helper.activeNavigationHref("/projects/book/director/volume", hrefs), "/projects/book/director");
  assert.equal(helper.activeNavigationHref("/projects/book/characters/42", ["/projects/book/characters"]), "/projects/book/characters");
});

test("route matching respects segment boundaries and active links expose current-page state", () => {
  assert.equal(helper.activeNavigationHref("/projects/book/director-old", ["/projects/book/director"]), null);
  assert.match(source, /const active = href === activeHref/);
  assert.match(source, /aria-current=\{active \? "page" : undefined\}/);
});

test("the project topbar labels ACTIVE as enabled and delegates other statuses", () => {
  displayStatusCalls.length = 0;
  assert.equal(projectStatusHelper.projectStatusLabel("ACTIVE"), "已启用");
  assert.deepEqual(displayStatusCalls, [], "ACTIVE has a project-specific label");
  assert.equal(projectStatusHelper.projectStatusLabel("DRAFT"), "mapped:DRAFT");
  assert.deepEqual(displayStatusCalls, ["DRAFT"], "non-ACTIVE statuses keep the shared displayStatus mapping");
});

test("project header failure exposes an in-place retry that reloads and shows the successful project name", async () => {
  const harness = createProjectLoadHarness();
  const cleanup = harness.loadEffect();
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].url, "/projects/project-a");
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });

  harness.calls[0].reject(new Error("synthetic unavailable"));
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "failed" });
  assert.match(source, /projectState\.status === "failed" \? <span role="alert">/);
  assert.match(source, /无法读取项目。/);
  assert.match(source, /重试<\/button>/);
  assert.match(source, /projectState\.status === "ready" \? <strong>\{project\?\.name \|\| "未命名项目"\}<\/strong>/);

  harness.retry();
  assert.equal(harness.retryCount, 1);
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });
  cleanup();
  const retryCleanup = harness.loadEffect();
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].url, "/projects/project-a", "retry must fetch the same project again");
  harness.calls[1].resolve({ name: "Recovered project" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "ready", project: { name: "Recovered project" } });
  retryCleanup();
});

test("late project responses cannot replace a newer project or retry state", async () => {
  const harness = createProjectLoadHarness();
  const cleanupA = harness.loadEffect();
  harness.setProjectId("project-b");
  const cleanupB = harness.loadEffect();
  assert.equal(harness.calls[0].signal.aborted, true);
  assert.equal(harness.calls[1].url, "/projects/project-b");

  harness.calls[0].resolve({ name: "Stale project A" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-b", status: "loading" });

  harness.calls[1].resolve({ name: "Current project B" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-b", status: "ready", project: { name: "Current project B" } });
  cleanupA(); cleanupB();
});

test("a superseded same-project request cannot turn a successful retry back into failure", async () => {
  const harness = createProjectLoadHarness();
  const cleanupOld = harness.loadEffect();
  harness.retry();
  cleanupOld();
  const cleanupNew = harness.loadEffect();
  harness.calls[0].reject(new Error("stale failure"));
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "loading" });
  harness.calls[1].resolve({ name: "Latest project" });
  await flushPromises();
  assert.deepEqual(harness.states.at(-1), { projectId: "project-a", status: "ready", project: { name: "Latest project" } });
  cleanupNew();
});
