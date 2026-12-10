const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const actionDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isCurrentCandidateAction");
const jsonValidationDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "isValidJson");
const patchesErrorDeclaration = (() => {
  let result;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "patchesError") result = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
})();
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
assert.ok(jsonValidationDeclaration, "manual JSON validation should stay testable");
assert.ok(patchesErrorDeclaration?.initializer, "the inline JSON error should remain derived from current input");
assert.ok(actDeclaration, "candidate operations should stay testable through their shared handler");

const actionExports = {};
const actionCompiled = ts.transpileModule(`${actionDeclaration.getText(sourceFile)}\nexports.isCurrentCandidateAction = isCurrentCandidateAction;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(actionCompiled, { exports: actionExports });

const jsonValidationExports = {};
const jsonValidationCompiled = ts.transpileModule(`${jsonValidationDeclaration.getText(sourceFile)}\nexports.isValidJson = isValidJson;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(jsonValidationCompiled, { exports: jsonValidationExports, JSON });
const patchesErrorCompiled = ts.transpileModule(`exports.getPatchesError = (patches) => { const patchesValid = isValidJson(patches); return ${patchesErrorDeclaration.initializer.getText(sourceFile)}; };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const patchesErrorExports = {};
vm.runInNewContext(patchesErrorCompiled, { exports: patchesErrorExports, isValidJson: jsonValidationExports.isValidJson });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createActionHarness(projectId = "project-a", candidateId = "candidate-a", patches = '[{"operation":"SET","path":"/decision_summary","value":"revised"}]') {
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
    isValidJson: jsonValidationExports.isValidJson,
    data: { candidate: { current_version_number: 3 } },
    patches,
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

test("manual patch JSON validation accepts valid JSON and rejects malformed input", () => {
  assert.equal(jsonValidationExports.isValidJson('[{"operation":"SET","value":"revised"}]'), true);
  assert.equal(jsonValidationExports.isValidJson('{"nested":[1,true,null]}'), true);
  for (const invalid of ["{", "[1,]", "{'operation':'SET'}", "undefined", ""]) {
    assert.equal(jsonValidationExports.isValidJson(invalid), false, `malformed JSON must be rejected: ${invalid}`);
  }
});

test("manual patch feedback is immediate, stable, and clears as soon as the JSON is corrected", () => {
  const invalid = '[{"operation":]';
  const valid = '[{"operation":"SET","value":"revised"}]';
  const expectedError = "JSON 格式无效，请检查括号、引号和逗号。";

  assert.equal(patchesErrorExports.getPatchesError(invalid), expectedError);
  assert.equal(patchesErrorExports.getPatchesError(valid), "", "correcting the text clears the derived error without another submit");
  assert.match(source, /<textarea value=\{patches\} onChange=\{\(e\) => setPatches\(e\.target\.value\)\} rows=\{10\} disabled=\{actionBusy\} aria-invalid=\{!patchesValid\} \/>\{patchesError && <p className="field-error" role="alert">\{patchesError\}<\/p>\}/);
  assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{actionBusy \|\| !patchesValid\}>\{actionLabel\("edit", "保存候选修改"\)\}<\/button>/,
    "the save button stays disabled while current JSON input is invalid");
});

test("invalid manual patch exits before pending state or API request", async () => {
  const harness = createActionHarness("project-a", "candidate-a", '[{"operation":]');

  await harness.act("edit");

  assert.equal(harness.calls.requests.length, 0, "invalid JSON must not call the edit API");
  assert.equal(harness.calls.actionStates.length, 0, "invalid JSON must not enter pending state");
  assert.equal(harness.activeAction.current, null, "invalid JSON must not acquire the action guard");
});

test("valid manual patch keeps the existing edit endpoint and parsed payload", async () => {
  const patches = '[{"operation":"SET","path":"/decision_summary","value":"修订内容"}]';
  const harness = createActionHarness("project-a", "candidate-a", patches);
  const pending = harness.act("edit");

  assert.equal(harness.calls.requests.length, 1);
  assert.equal(harness.calls.requests[0].path, "/projects/project-a/recovery-candidates/candidate-a/edit");
  assert.equal(harness.calls.requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(harness.calls.requests[0].options.body), {
    base_version: 3,
    changes: [{ operation: "SET", path: "/decision_summary", value: "修订内容" }],
  });

  harness.calls.pendingRequests[0].resolve({ ok: true });
  await pending;
  assert.equal(harness.calls.loads, 1, "successful edit keeps the existing detail refresh behavior");
  assert.equal(harness.calls.actionStates.at(-1), null);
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
      assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{actionBusy \|\| !patchesValid\}>\{actionLabel\("edit", "保存候选修改"\)\}<\/button>/);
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
