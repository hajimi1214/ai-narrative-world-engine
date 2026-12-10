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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createActionHarness(busy = false) {
  const calls = { states: [], errors: [] };
  const sceneActionRef = { current: null };
  const exports = {};
  vm.runInNewContext(compiledAction, {
    exports, Error, sceneActionRef, busy,
    setSceneAction(value) { calls.states.push(value); },
    setError(value) { calls.errors.push(value); },
  });
  return { calls, sceneActionRef, run: exports.runSceneAction };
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