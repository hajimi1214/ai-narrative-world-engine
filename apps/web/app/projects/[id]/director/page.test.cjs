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
let dryRunDeclaration;
const findDryRun = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "dryRun") {
    dryRunDeclaration = node;
    return;
  }
  ts.forEachChild(node, findDryRun);
};
findDryRun(sourceFile);
assert.ok(dryRunDeclaration, "the dry-run action should remain directly testable");
const compiledDryRun = ts.transpileModule(`exports.dryRun = ${dryRunDeclaration.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
let retryNextChapterLoadDeclaration;
const findNextChapterRetry = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "retryNextChapterLoad") {
    retryNextChapterLoadDeclaration = node;
    return;
  }
  ts.forEachChild(node, findNextChapterRetry);
};
findNextChapterRetry(sourceFile);
assert.ok(retryNextChapterLoadDeclaration, "the next chapter read should have a directly testable retry handler");
const compiledNextChapterRetry = ts.transpileModule(`exports.retry = ${retryNextChapterLoadDeclaration.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const autonomyActionNames = ["startAutonomy", "advanceAutonomy", "pauseAutonomy", "resumeAutonomy"];
const autonomyActionDeclarations = new Map();
const findAutonomyActions = (node) => {
  if (ts.isFunctionDeclaration(node) && autonomyActionNames.includes(node.name?.text)) {
    autonomyActionDeclarations.set(node.name.text, node);
  }
  ts.forEachChild(node, findAutonomyActions);
};
findAutonomyActions(sourceFile);
assert.equal(autonomyActionDeclarations.size, autonomyActionNames.length, "all autonomy actions should remain testable through their existing handlers");
const compiledAutonomyActions = ts.transpileModule(
  [...autonomyActionDeclarations.values()].map((declaration) => `${declaration.getText(sourceFile)}\nexports.${declaration.name.text} = ${declaration.name.text};`).join("\n"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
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

function createAutonomyActionHarness(projectId = "project-a") {
  const calls = { requests: [], busy: [], activeActions: [], errors: [], messages: [], autonomy: [], loadStates: [] };
  const runtime = {
    exports: {},
    params: { id: projectId },
    projectIdRef: { current: projectId },
    autonomyActionRevision: { current: 0 },
    autonomy: { id: "run-a", status: "RUNNING", scene_budget: 3 },
    busy: false,
    activeAction: null,
    Date,
    setBusy(value) { runtime.busy = value; calls.busy.push(value); },
    setActiveAutonomyAction(value) { runtime.activeAction = value; calls.activeActions.push(value); },
    setError(value) { calls.errors.push(value); },
    setMessage(value) { calls.messages.push(value); },
    setAutonomyState(value) { calls.autonomy.push(value); },
    setAutonomyLoadState(value) { calls.loadStates.push(value); },
    updateAutonomy(id, value) { calls.autonomy.push({ projectId: id, value }); },
    api(path, options) {
      const request = deferred();
      calls.requests.push({ path, options, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(compiledAutonomyActions, runtime);
  return { runtime, calls, actions: Object.fromEntries(autonomyActionNames.map((name) => [name, runtime.exports[name]])) };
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

test("role simulation selector has an accessible name", () => {
  assert.match(source, /<SectionCard title="角色选择模拟"[\s\S]*?<select[^>]*aria-label="选择要模拟的角色"/);
});

test("director hides old project context until current reads resolve and ignores late action results", () => {
  assert.equal(projectHelpersApi.isCurrentDirectorProject(2, 2, "project-b", "project-b"), true);
  assert.equal(projectHelpersApi.isCurrentDirectorProject(1, 2, "project-a", "project-b"), false);
  assert.equal(projectHelpersApi.isCurrentDirectorAction("project-a", "project-b", 3, 4), false);
  assert.equal(projectHelpersApi.isCurrentDirectorAction("project-b", "project-b", 4, 4), true);
  assert.match(source, /if \(!directorLoaded\) return <main[^]*?正在读取当前项目/);
  assert.match(source, /setOverview\(overviewValue\); setDirectorProjectId\(projectId\)/);
  assert.match(source, /controller\.abort\(\); if \(directorRequestSequence\.current === requestId\) directorRequestSequence\.current \+= 1/);
  assert.match(source, /sceneActionRevision\.current \+= 1; sceneActionRef\.current = null; setSceneAction\(null\)/);
  assert.match(source, /if \(isCurrentDirectorAction\(projectId, projectIdRef\.current, revision, sceneActionRevision\.current\)\) setPerformance\(result\)/);
});

test("failed next chapter reads show a retry alert instead of an empty-task state", async () => {
  const { requests, states, effect } = createNextChapterRuntime();
  const cleanup = effect();

  assert.equal(states.at(-1).status, "loading");
  assert.equal(requests[0].path, "/projects/project-a/long-form/next");
  requests[0].reject(new Error("synthetic task read failure"));
  await flushNextChapterEffect();

  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-a", status: "failed" });
  assert.match(source, /nextChapterLoadStatus === "failed"[^]*?role="alert"[^]*?retryNextChapterLoad/);
  assert.match(source, /nextChapterLoadStatus === "failed"[^]*?暂时无法读取下一章任务/);
  const failedBranch = source.match(/nextChapterLoadStatus === "failed" && (<p[^]*?<\/p>)/)?.[0] || "";
  assert.ok(failedBranch);
  assert.doesNotMatch(failedBranch, /还没有可执行的章节任务/);
  assert.match(source, /nextChapterLoadStatus === "ready" && \(!nextChapter\?\.task \? <div className="compact-empty">/);
  cleanup();
});

test("failed next chapter reads disable and guard dry-run until the task is available", async () => {
  assert.match(source, /<button onClick=\{dryRun\} disabled=\{[^}]*nextChapterLoadStatus !== "ready"/);
  assert.match(source, /async function dryRun\(\)[\s\S]*?if \(nextChapterLoadStatus !== "ready"\) return/);

  const calls = [];
  const exports = {};
  vm.runInNewContext(compiledDryRun, {
    exports,
    nextChapterLoadStatus: "failed",
    params: { id: "project-a" },
    sceneActionRevision: { current: 0 },
    projectIdRef: { current: "project-a" },
    runSceneAction(...args) { calls.push(args); },
  });
  await exports.dryRun();
  assert.deepEqual(calls, [], "a failed task read must not start a scene dry-run request");
});

test("retrying the next chapter read recovers the task and ready state", async () => {
  const { runtime, requests, states, effect, retry } = createNextChapterRuntime();
  const values = [];
  runtime.setNextChapter = (value) => values.push(value);
  let cleanup = effect();
  requests[0].reject(new Error("temporary task read failure"));
  await flushNextChapterEffect();
  assert.equal(states.at(-1).status, "failed");

  cleanup();
  retry();
  assert.equal(runtime.nextChapterRetry, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-a", status: "loading" });
  cleanup = effect();
  assert.equal(states.at(-1).status, "loading");
  assert.equal(requests.length, 2);
  const task = { task: { number: 3, title: "合成章节任务" } };
  requests[1].resolve(task);
  await flushNextChapterEffect();

  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-a", status: "ready" });
  assert.deepEqual(values.at(-1), task);
  cleanup();
});

test("a stale next chapter success cannot overwrite the current project's task", async () => {
  const { runtime, requests, states, effect } = createNextChapterRuntime();
  const values = [];
  runtime.setNextChapter = (value) => values.push(value);
  const cleanupA = effect();
  runtime.params.id = "project-b";
  runtime.projectIdRef.current = "project-b";
  cleanupA();
  const cleanupB = effect();

  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ task: { title: "过期 A 任务" } });
  await flushNextChapterEffect();
  assert.equal(states.at(-1).projectId, "project-b");
  assert.equal(values.length, 2, "late success from A must not add a task write after A and B effect initialization");

  const taskB = { task: { title: "当前 B 任务" } };
  requests[1].resolve(taskB);
  await flushNextChapterEffect();
  assert.deepEqual(values.at(-1), taskB);
  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-b", status: "ready" });
  cleanupB();
});

test("a stale next chapter rejection and A to B to A generation cannot restore obsolete state", async () => {
  const { runtime, requests, states, effect } = createNextChapterRuntime();
  const values = [];
  runtime.setNextChapter = (value) => values.push(value);
  const cleanupFirstA = effect();
  runtime.params.id = "project-b";
  runtime.projectIdRef.current = "project-b";
  cleanupFirstA();
  const cleanupB = effect();
  runtime.params.id = "project-a";
  runtime.projectIdRef.current = "project-a";
  cleanupB();
  const cleanupSecondA = effect();

  requests[0].reject(new Error("stale A failure"));
  requests[1].resolve({ task: { title: "stale B task" } });
  await flushNextChapterEffect();
  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-a", status: "loading" });
  assert.equal(values.length, 3, "older project generations must not add task writes after each effect initialization");

  const currentTask = { task: { title: "最新 A 任务" } };
  requests[2].resolve(currentTask);
  await flushNextChapterEffect();
  assert.deepEqual(JSON.parse(JSON.stringify(states.at(-1))), { projectId: "project-a", status: "ready" });
  assert.deepEqual(values.at(-1), currentTask);
  cleanupSecondA();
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

function nextChapterEffectSource() {
  let effect;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
      && node.arguments[1]?.getText(sourceFile) === "[params.id, nextChapterRetry]") {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(effect && ts.isArrowFunction(effect), "next chapter task reads should have a retryable project-scoped effect");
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
    setActiveAutonomyAction() {},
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

function createNextChapterRuntime(projectId = "project-a") {
  const requests = [];
  const states = [];
  const exports = {};
  const compiledEffect = ts.transpileModule(`exports.effect = ${nextChapterEffectSource()};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports,
    params: { id: projectId },
    projectIdRef: { current: projectId },
    nextChapterRetry: 0,
    nextChapterRequestSequence: { current: 0 },
    nextChapterController: { current: null },
    AbortController,
    isCurrentDirectorProject: projectHelpersApi.isCurrentDirectorProject,
    setNextChapter() {},
    setNextChapterLoadState(value) { states.push(value); },
    setNextChapterRetry(update) { runtime.nextChapterRetry = update(runtime.nextChapterRetry); },
    api(path, options) {
      const request = deferred();
      requests.push({ path, signal: options.signal, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(compiledEffect, runtime);
  vm.runInNewContext(compiledNextChapterRetry, runtime);
  return { runtime, requests, states, effect: runtime.exports.effect, retry: runtime.exports.retry };
}

async function flushNextChapterEffect() {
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

test("autonomy start and run actions show the matching pending label and accessible status", async (t) => {
  const cases = [
    { name: "startAutonomy", action: "create", label: "正在创建…", path: "/projects/project-a/autonomy/runs", result: { id: "run-new", status: "RUNNING", scene_budget: 3 } },
    { name: "advanceAutonomy", action: "advance", label: "正在推进…", path: "/projects/project-a/autonomy/runs/run-a/advance", result: { run: { id: "run-a", status: "RUNNING", scene_budget: 3, committed_scene_count: 1 }, steps: [] } },
    { name: "pauseAutonomy", action: "pause", label: "正在暂停…", path: "/projects/project-a/autonomy/runs/run-a/pause", result: { id: "run-a", status: "PAUSED", scene_budget: 3 } },
    { name: "resumeAutonomy", action: "resume", label: "正在恢复…", path: "/projects/project-a/autonomy/runs/run-a/resume", result: { id: "run-a", status: "RUNNING", scene_budget: 3 } },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const harness = createAutonomyActionHarness();
      const pending = harness.actions[item.name]();

      assert.equal(harness.runtime.busy, true);
      assert.equal(harness.runtime.activeAction, item.action);
      assert.equal(harness.calls.requests[0].path, item.path);
      assert.ok(source.includes(item.label), `${item.name} should expose its pending label`);
      assert.match(source, /<p className="muted" role="status" aria-live="polite">\{autonomyActionMessage\}<\/p>/);
      assert.match(source, new RegExp(`activeAutonomyAction === "${item.action}" \\? "${item.label}"`));

      harness.calls.requests[0].resolve(item.result);
      await pending;

      assert.equal(harness.runtime.busy, false, "the current request should clear busy after completion");
      assert.equal(harness.runtime.activeAction, null, "the current request should clear its pending label after completion");
      assert.deepEqual(harness.calls.busy, [true, false]);
      assert.deepEqual(harness.calls.activeActions, [item.action, null]);
    });
  }

  for (const [label, handler] of [
    ["正在创建…", "startAutonomy"],
    ["正在推进…", "advanceAutonomy"],
    ["正在暂停…", "pauseAutonomy"],
    ["正在恢复…", "resumeAutonomy"],
  ]) {
    const buttonHandler = handler === "startAutonomy" ? "startAutonomy" : handler;
    assert.match(source, new RegExp(`onClick=\\{${buttonHandler}\\}[\\s\\S]{0,120}disabled=\\{busy \\|\\| sceneAction !== null`), `${label} button should stay disabled while busy`);
  }
});

test("a stale autonomy completion cannot clear a newer project's pending action", async () => {
  const harness = createAutonomyActionHarness();
  const oldRequest = harness.actions.startAutonomy();
  assert.equal(harness.runtime.activeAction, "create");

  harness.runtime.projectIdRef.current = "project-b";
  harness.runtime.autonomyActionRevision.current += 1;
  harness.runtime.busy = true;
  harness.runtime.activeAction = "pause";

  harness.calls.requests[0].resolve({ id: "stale-run", status: "RUNNING", scene_budget: 3 });
  await oldRequest;

  assert.equal(harness.runtime.busy, true, "the stale finally handler must not clear the new project's busy state");
  assert.equal(harness.runtime.activeAction, "pause", "the stale finally handler must not erase the new action label");
  assert.deepEqual(harness.calls.busy, [true], "the old request must not publish a cleanup update");
  assert.deepEqual(harness.calls.activeActions, ["create"], "the old request must not publish a pending-label cleanup");
  assert.deepEqual(harness.calls.autonomy, [], "the stale response must not update autonomy data");
});
