const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const actionDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentCandidateAction");
let actDeclaration;
const findAct = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "act") {
    actDeclaration = node;
    return;
  }
  ts.forEachChild(node, findAct);
};
findAct(sourceFile);
assert.ok(actionDeclaration, "candidate operation freshness should stay testable");
assert.ok(actDeclaration, "candidate operations should stay testable through their shared handler");

const actionExports = {};
const actionCompiled = ts.transpileModule(`${actionDeclaration.getText(sourceFile)}\nexports.isCurrentCandidateAction = isCurrentCandidateAction;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(actionCompiled, { exports: actionExports });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createActionHarness(projectId = "project-a", candidateId = "candidate-a") {
  const calls = { requests: [], pendingRequests: [], actionStates: [], errors: [], loads: 0 };
  const params = { id: projectId, candidateId };
  const currentRouteKey = { current: `${projectId}\u0000${candidateId}` };
  const actionSequence = { current: 0 };
  const activeAction = { current: null };
  const compiled = ts.transpileModule(`exports.act = ${actDeclaration.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    Promise,
    JSON,
    Error,
    params,
    currentRouteKey,
    actionSequence,
    activeAction,
    isCurrentCandidateAction: actionExports.isCurrentCandidateAction,
    data: { candidate: { current_version_number: 3 } },
    patches: '[{"operation":"SET","path":"/decision_summary","value":"revised"}]',
    window: { confirm: () => true },
    api(path, options) {
      calls.requests.push({ path, options });
      const request = deferred();
      calls.pendingRequests.push(request);
      return request.promise;
    },
    load() { calls.loads += 1; },
    setActionState(value) { calls.actionStates.push(value); },
    setError(value) { calls.errors.push(value); },
  });
  return { calls, act: exports.act, params, currentRouteKey, actionSequence, activeAction };
}

async function flushPromises() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("candidate detail distinguishes loading, failure with retry, and loaded content", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /if \(state\.status === "loading"\) return <main className="stack"><LoadingState \/>/);
  assert.match(source, /currentAction && <p role="status">\{pendingActionLabels\[currentAction\]/);
  assert.match(source, /if \(state\.status === "failed"\) return <main className="stack"><ErrorState message=\{state\.error \|\| [^}]+\} retry=\{\(\) => void load\(\)\} \/><\/main>;/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "ready" \}\)/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "failed", error:/);
});

test("project or candidate changes and stale requests cannot publish old detail", () => {
  assert.match(source, /const routeKey = `\$\{params\.id\}\\u0000\$\{params\.candidateId\}`/);
  assert.match(source, /const state = loadState\.routeKey === routeKey \? loadState : \{ routeKey, status: "loading" as const \}/);
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*setData\(candidate\); setVersions\(history\)/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{\s*requestSequence\.current \+= 1;\s*actionSequence\.current \+= 1;\s*activeAction\.current = null;\s*\};/);
});

test("only the current candidate operation may publish completion state", () => {
  assert.equal(actionExports.isCurrentCandidateAction(1, 1, "project-a\u0000candidate-a", "project-a\u0000candidate-a"), true);
  assert.equal(actionExports.isCurrentCandidateAction(1, 2, "project-a\u0000candidate-a", "project-a\u0000candidate-a"), false);
  assert.equal(actionExports.isCurrentCandidateAction(1, 1, "project-a\u0000candidate-a", "project-b\u0000candidate-a"), false);
});

test("every candidate operation shares the in-flight guard and exposes disabled progress UI", async (t) => {
  for (const kind of ["edit", "ai-repair", "adopt", "abort"]) {
    await t.test(kind, async () => {
      const harness = createActionHarness();
      const pending = harness.act(kind);

      await harness.act(kind === "abort" ? "adopt" : "abort");

      assert.equal(harness.calls.requests.length, 1, "a second operation must not send another request");
      assert.equal(harness.calls.actionStates.length, 1);
      assert.equal(harness.calls.actionStates[0].kind, kind);
      assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{actionBusy\}>\{actionLabel\("edit", "保存候选修改"\)\}<\/button>/);
      assert.match(source, /<button onClick=\{\(\) => act\("ai-repair"\)\} disabled=\{actionBusy\}>\{actionLabel\("ai-repair", "AI 修复"\)\}<\/button>/);
      assert.match(source, /<button onClick=\{\(\) => act\("adopt"\)\} disabled=\{actionBusy\}>\{actionLabel\("adopt", "采用"\)\}<\/button>/);
      assert.match(source, /<button className="secondary" onClick=\{\(\) => act\("abort"\)\} disabled=\{actionBusy\}>\{actionLabel\("abort", "放弃"\)\}<\/button>/);
      assert.match(source, /"ai-repair": "正在 AI 修复…", adopt: "正在采用…", abort: "正在放弃…"/);

      harness.calls.pendingRequests[0].resolve({ ok: true });
      await pending;
      assert.equal(harness.calls.actionStates.at(-1), null, "settled requests release the visible operation state");
    });
  }
});

test("a current operation failure reports its error and restores controls", async () => {
  const harness = createActionHarness();
  const pending = harness.act("abort");
  const failure = new Error("synthetic operation failure");

  harness.calls.pendingRequests[0].reject(failure);
  await pending;

  assert.deepEqual(harness.calls.errors, [undefined, failure.message], "the new action clears stale errors before reporting its own failure");
  assert.equal(harness.calls.actionStates.at(-1), null);
  assert.equal(harness.activeAction.current, null);

  const retry = harness.act("abort");
  assert.equal(harness.calls.requests.length, 2, "the failed action should release the guard so it can be retried");
  assert.equal(harness.calls.actionStates.at(-1).kind, "abort");
  harness.calls.pendingRequests[1].resolve({ ok: true });
  await retry;
  assert.equal(harness.calls.actionStates.at(-1), null, "the retry should also clear its pending state when it completes");
});

test("candidate operation failures use an accessible alert region", () => {
  assert.match(source, /\{error && <p className="field-error" role="alert">\{error\}<\/p>\}/);
});

test("old candidate success or failure cannot change a new route operation", async (t) => {
  for (const outcome of ["success", "failure"]) {
    await t.test(outcome, async () => {
      const harness = createActionHarness();
      const oldRequest = harness.act("ai-repair");
      harness.params.id = "project-b";
      harness.params.candidateId = "candidate-b";
      harness.currentRouteKey.current = "project-b\u0000candidate-b";
      harness.actionSequence.current += 1;
      harness.activeAction.current = null;
      const newOperation = harness.act("adopt");
      const currentActionState = harness.calls.actionStates.at(-1);
      const currentErrors = harness.calls.errors.slice();

      if (outcome === "success") harness.calls.pendingRequests[0].resolve({ old: true });
      else harness.calls.pendingRequests[0].reject(new Error("old candidate failed"));
      await oldRequest;

      assert.equal(harness.calls.actionStates.at(-1), currentActionState, "old finally must not clear the new operation state");
      assert.equal(harness.calls.loads, 0, "the old response must not reload detail for the new route");
      assert.deepEqual(harness.calls.errors, currentErrors, "an old failure must not surface on the new route");

      harness.calls.pendingRequests[1].resolve({ new: true });
      await newOperation;
      assert.equal(harness.calls.loads, 1, "the current route operation may refresh its detail");
      assert.equal(harness.calls.actionStates.at(-1), null);
    });
  }
});
