const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let runSceneActionDeclaration;
const findRunSceneAction = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "runSceneAction") {
    runSceneActionDeclaration = node;
    return;
  }
  ts.forEachChild(node, findRunSceneAction);
};
findRunSceneAction(sourceFile);
assert.ok(runSceneActionDeclaration, "scene workflow operations should share a testable guard");
const compiledAction = ts.transpileModule(`exports.runSceneAction = ${runSceneActionDeclaration.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectHelpers = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["isCurrentDirectorProject", "isCurrentDirectorAction"].includes(statement.name?.text));
assert.equal(projectHelpers.length, 2, "project reads and actions should expose testable ownership guards");
const compiledProjectHelpers = ts.transpileModule(projectHelpers.map((statement) => `exports.${statement.name.text} = ${statement.getText(sourceFile)}`).join("; "), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectHelpersApi = {};
vm.runInNewContext(compiledProjectHelpers, { exports: projectHelpersApi });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createActionHarness(busy = false) {
  const calls = { states: [], errors: [] };
  const sceneActionRef = { current: null };
  const sceneActionRevision = { current: 0 };
  const projectIdRef = { current: "project-a" };
  const exports = {};
  vm.runInNewContext(compiledAction, {
    exports, Error, sceneActionRef, busy, sceneActionRevision, projectIdRef, params: { id: "project-a" }, isCurrentDirectorAction: projectHelpersApi.isCurrentDirectorAction,
    setSceneAction(value) { calls.states.push(value); },
    setError(value) { calls.errors.push(value); },
  });
  return { calls, sceneActionRef, sceneActionRevision, projectIdRef, run: exports.runSceneAction };
}

test("one scene action blocks duplicate and conflicting operations until finally releases the guard", async () => {
  const harness = createActionHarness();
  const request = deferred();
  let executions = 0;
  const first = harness.run("simulate-ai", () => { executions += 1; return request.promise; });
  await harness.run("create-ai", async () => { executions += 1; });
  assert.equal(executions, 1);
  assert.equal(harness.sceneActionRef.current, "simulate-ai");
  assert.deepEqual(harness.calls.states, ["simulate-ai"]);
  request.resolve();
  await first;
  assert.equal(harness.sceneActionRef.current, null);
  assert.deepEqual(harness.calls.states, ["simulate-ai", null]);
  await harness.run("create-ai", async () => { executions += 1; });
  assert.equal(executions, 2);
});

test("existing autonomy busy state rejects a scene action without running it", async () => {
  const harness = createActionHarness(true);
  let executions = 0;
  await harness.run("dry-run", async () => { executions += 1; });
  assert.equal(executions, 0);
  assert.deepEqual(harness.calls.states, []);
});

test("a failed scene action reports its error and releases the guard", async () => {
  const harness = createActionHarness();
  const failure = new Error("synthetic director failure");
  await harness.run("resolve-ai", async () => { throw failure; });
  assert.deepEqual(harness.calls.errors, ["", failure.message]);
  assert.deepEqual(harness.calls.states, ["resolve-ai", null]);
  assert.equal(harness.sceneActionRef.current, null);
});

test("all scene workflow handlers route through the shared guard", () => {
  for (const action of ["dry-run", "simulate-rule", "simulate-ai", "approve", "reject", "create-heuristic", "create-ai", "step", "resolve-heuristic", "resolve-ai"]) {
    assert.ok(source.includes(`"${action}"`), `${action} should be represented by shared state`);
  }
  for (const pattern of [
    /async function dryRun\(\)[\s\S]*?runSceneAction\("dry-run"/,
    /async function simulate\(ai: boolean\)[\s\S]*?runSceneAction\(action/,
    /async function transition\(action:[\s\S]*?runSceneAction\(action/,
    /async function createPerformance\([\s\S]*?runSceneAction\(action/,
    /async function stepPerformance\(\)[\s\S]*?runSceneAction\("step"/,
    /async function resolveWorld\([\s\S]*?runSceneAction\(action/,
  ]) assert.match(source, pattern);
});

test("scenario controls are disabled while an action is pending and show progress labels", () => {
  assert.ok((source.match(/disabled=\{[^}]*sceneAction !== null/g) || []).length >= 10);
  for (const label of ["正在推演", "正在模拟", "正在 AI 模拟", "正在批准", "正在拒绝", "正在创建排演", "正在创建 AI 排演", "正在排演", "正在裁定", "正在 AI 裁定"]) assert.ok(source.includes(label), label);
});

test("director hides old project context until current reads resolve and ignores late action results", () => {
  assert.equal(projectHelpersApi.isCurrentDirectorProject(2, 2, "project-b", "project-b"), true);
  assert.equal(projectHelpersApi.isCurrentDirectorProject(1, 2, "project-a", "project-b"), false);
  assert.equal(projectHelpersApi.isCurrentDirectorAction("project-a", "project-b", 3, 4), false);
  assert.equal(projectHelpersApi.isCurrentDirectorAction("project-b", "project-b", 4, 4), true);
  assert.match(source, /if \(!directorLoaded\) return <main[^]*?正在读取当前项目/);
  assert.match(source, /setOverview\(overviewValue\); setNextChapter\(nextValue\); setDirectorProjectId\(projectId\)/);
  assert.match(source, /controller\.abort\(\); if \(directorRequestSequence\.current === requestId\) directorRequestSequence\.current \+= 1/);
  assert.match(source, /sceneActionRevision\.current \+= 1; sceneActionRef\.current = null; setSceneAction\(null\)/);
  assert.match(source, /if \(isCurrentDirectorAction\(projectId, projectIdRef\.current, revision, sceneActionRevision\.current\)\) setPerformance\(result\)/);
});

function autonomyEffectSource() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && node.arguments[1]?.getText(sourceFile) === "[params.id, autonomyRetry]") {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect && ts.isArrowFunction(effect), "autonomy status effect should remain testable");
  return effect.getText(sourceFile);
}

function createAutonomyRuntime(projectId = "project-a") {
  const requests = [];
  const states = { autonomy: [], load: [] };
  const compiledEffect = ts.transpileModule(`exports.effect = ${autonomyEffectSource()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {},
    params: { id: projectId },
    projectIdRef: { current: projectId },
    autonomyRetry: 0,
    autonomyRequestSequence: { current: 0 },
    autonomyController: { current: null },
    autonomyActionRevision: { current: 0 },
    AbortController,
    setBusy() {},
    setAutonomyState(value) { states.autonomy.push(value); },
    setAutonomyLoadState(value) { states.load.push(value); },
    api(path, options) {
      const request = deferred();
      requests.push({ path, signal: options.signal, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(compiledEffect, runtime);
  return { runtime, requests, states, effect: runtime.exports.effect };
}

async function flushAutonomyEffect() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("autonomy status stays loading until a successful empty list confirms creation is safe", async () => {
  const { requests, states, effect } = createAutonomyRuntime();
  const cleanup = effect();

  assert.equal(states.load.at(-1).status, "loading");
  assert.deepEqual(requests.map(({ path }) => path), ["/projects/project-a/autonomy/runs"]);
  assert.match(source, /autonomyLoadStatus === "ready" && !autonomy && <div className="row"><button onClick=\{startAutonomy\}/);
  assert.match(source, /autonomyLoadStatus === "loading" && <p[^>]*role="status"/);

  requests[0].resolve([]);
  await flushAutonomyEffect();
  assert.deepEqual(JSON.parse(JSON.stringify(states.load.at(-1))), { projectId: "project-a", status: "ready" });
  assert.deepEqual(JSON.parse(JSON.stringify(states.autonomy.at(-1))), { projectId: "project-a" });
  cleanup();
});

test("autonomy status failure hides creation and retry reloads the list", async () => {
  const { runtime, requests, states, effect } = createAutonomyRuntime();
  let cleanup = effect();
  requests[0].reject(new Error("synthetic list failure"));
  await flushAutonomyEffect();

  assert.equal(states.load.at(-1).status, "failed");
  assert.ok(source.includes('autonomyLoadStatus === "failed" && <ErrorState message="暂时无法读取自治运行状态。" retry={retryAutonomyLoad} />'));
  assert.match(source, /autonomyLoadStatus === "ready" && !autonomy/);

  cleanup();
  runtime.autonomyRetry = 1;
  cleanup = effect();
  assert.equal(states.load.at(-1).status, "loading");
  assert.equal(requests.length, 2);
  requests[1].resolve([]);
  await flushAutonomyEffect();
  assert.equal(states.load.at(-1).status, "ready");
  assert.equal(states.autonomy.at(-1).value, undefined);
  cleanup();
});

test("active and paused autonomy runs replace the creation state with run controls", async () => {
  for (const run of [
    { id: "running", status: "RUNNING", scene_budget: 3 },
    { id: "paused", status: "PAUSED", scene_budget: 3 },
    { id: "active", status: "COMPLETED", scene_budget: 3, active: true },
  ]) {
    const { requests, states, effect } = createAutonomyRuntime();
    const cleanup = effect();
    requests[0].resolve([run]);
    await flushAutonomyEffect();

    assert.equal(states.load.at(-1).status, "ready", run.id);
    assert.equal(states.autonomy.at(-1).value.id, run.id);
    cleanup();
  }
  assert.match(source, /autonomyLoadStatus === "ready" && autonomy && <div className="run-control">/);
});

test("switching projects aborts the prior autonomy lookup and ignores its late result", async () => {
  const { runtime, requests, states, effect } = createAutonomyRuntime();
  const cleanupFirst = effect();
  runtime.params.id = "project-b";
  runtime.projectIdRef.current = "project-b";
  cleanupFirst();
  const cleanupSecond = effect();

  assert.equal(requests[0].signal.aborted, true);
  assert.equal(states.load.at(-1).projectId, "project-b");
  requests[0].resolve([{ id: "stale-run", status: "RUNNING", scene_budget: 3 }]);
  await flushAutonomyEffect();
  assert.equal(states.load.at(-1).status, "loading", "the stale response must not change the current project state");
  assert.equal(states.autonomy.at(-1).projectId, "project-b");

  requests[1].resolve([]);
  await flushAutonomyEffect();
  assert.deepEqual(JSON.parse(JSON.stringify(states.load.at(-1))), { projectId: "project-b", status: "ready" });
  cleanupSecond();
});
