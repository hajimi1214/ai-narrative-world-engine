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
const manualPatchValidationDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "manualPatchValidationError");
let patchesValidDeclaration;
const patchesErrorDeclaration = (() => {
  let result;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "patchesValid") patchesValidDeclaration = node;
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
let loadCallback;
const findLoadCallback = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "load"
    && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.arguments[0]
    && ts.isArrowFunction(node.initializer.arguments[0])) {
    loadCallback = node.initializer.arguments[0];
  }
  ts.forEachChild(node, findLoadCallback);
};
findLoadCallback(sourceFile);
const loadEffect = sourceFile.statements
  .find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "RecoveryCandidateDetail")
  ?.body?.statements
  .find((statement) => ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression)
    && statement.expression.expression.getText(sourceFile) === "useEffect")
  ?.expression;
const cleanupStatement = loadEffect?.arguments[0]?.body?.statements
  .find((statement) => ts.isReturnStatement(statement) && statement.expression && ts.isArrowFunction(statement.expression));
assert.ok(cleanupStatement?.expression, "candidate detail effect should expose its request cleanup");
const cleanupCompiled = ts.transpileModule(`exports.cleanup = ${cleanupStatement.expression.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
assert.ok(actionDeclaration, "candidate operation freshness should stay testable");
assert.ok(jsonValidationDeclaration, "manual JSON validation should stay testable");
assert.ok(manualPatchValidationDeclaration, "manual patch schema validation should stay testable");
assert.ok(patchesValidDeclaration?.initializer, "manual patch eligibility should remain derived from current input");
assert.ok(patchesErrorDeclaration?.initializer, "the inline JSON error should remain derived from current input");
assert.ok(actDeclaration, "candidate operations should stay testable through their shared handler");
assert.ok(loadCallback, "candidate detail refresh should stay testable through its existing loader");

const actionExports = {};
const actionCompiled = ts.transpileModule(`${actionDeclaration.getText(sourceFile)}\nexports.isCurrentCandidateAction = isCurrentCandidateAction;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(actionCompiled, { exports: actionExports });

const jsonValidationExports = {};
const jsonValidationCompiled = ts.transpileModule(`${jsonValidationDeclaration.getText(sourceFile)}
${manualPatchValidationDeclaration.getText(sourceFile)}
exports.isValidJson = isValidJson;
exports.manualPatchValidationError = manualPatchValidationError;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(jsonValidationCompiled, { exports: jsonValidationExports, JSON });
const patchesErrorExports = {
  getPatchesValid: (patches) => jsonValidationExports.manualPatchValidationError(patches) === "",
  getPatchesError: jsonValidationExports.manualPatchValidationError,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createActionHarness(projectId = "project-a", candidateId = "candidate-a", patches = '[{"operation":"SET","path":"/decision_summary","value":"revised"}]') {
  const calls = { requests: [], pendingRequests: [], actionStates: [], errors: [], reconciliationRouteKeys: [], reconciliations: [], loads: 0 };
  const params = { id: projectId, candidateId };
  const routeKey = `${projectId}\u0000${candidateId}`;
  const currentRouteKey = { current: routeKey };
  const actionSequence = { current: 0 };
  const activeAction = { current: null };
  const reconciliationByRouteRef = { current: new Map() };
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
    reconciliationByRouteRef,
    setReconciliationForRoute(key, value) {
      calls.reconciliationRouteKeys.push(value ? key : null);
      calls.reconciliations.push({ key, value });
      const next = new Map(reconciliationByRouteRef.current);
      if (value) next.set(key, value);
      else next.delete(key);
      reconciliationByRouteRef.current = next;
    },
    isCurrentCandidateAction: actionExports.isCurrentCandidateAction,
    ...jsonValidationExports,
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
  return { calls, act: exports.act, params, currentRouteKey, actionSequence, activeAction, reconciliationByRouteRef, routeKey };
}

function createCandidateLoadHarness(projectId = "project-a", candidateId = "candidate-a", needsReconciliation = true) {
  const calls = { requests: [], pendingRequests: [], data: [], versions: [], errors: [], loadStates: [], reconciliationRouteKeys: [] };
  const params = { id: projectId, candidateId };
  const requestSequence = { current: 0 };
  const routeKey = `${projectId}\u0000${candidateId}`;
  const currentRouteKey = { current: routeKey };
  const loadController = { current: null };
  const actionSequence = { current: 0 };
  const activeAction = { current: null };
  const reconciliationByRouteRef = { current: needsReconciliation ? new Map([[routeKey, { kind: "ai-repair", error: "synthetic operation failure" }]]) : new Map() };
  const exports = {};
  const compiled = ts.transpileModule(`exports.load = ${loadCallback.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    Promise,
    Error,
    params,
    currentRouteKey,
    requestSequence,
    loadController,
    AbortController,
    reconciliationByRouteRef,
    setReconciliationForRoute(key, value) {
      calls.reconciliationRouteKeys.push(value ? key : null);
      const next = new Map(reconciliationByRouteRef.current);
      if (value) next.set(key, value);
      else next.delete(key);
      reconciliationByRouteRef.current = next;
    },
    setData(value) { calls.data.push(value); },
    setVersions(value) { calls.versions.push(value); },
    setError(value) { calls.errors.push(value); },
    setLoadState(value) { calls.loadStates.push(value); },
    api(path, options) {
      const request = deferred();
      calls.requests.push({ path, options });
      calls.pendingRequests.push(request);
      return request.promise;
    },
  });
  const cleanupExports = {};
  vm.runInNewContext(cleanupCompiled, {
    exports: cleanupExports,
    requestSequence,
    actionSequence,
    loadController,
    activeAction,
  });
  return { calls, load: exports.load, cleanup: cleanupExports.cleanup, loadController, routeKey, reconciliationByRouteRef };
}

function createRecoveryWorkflowHarness(patches = '[{"operation":"SET","path":"/decision_summary","value":"revised"}]') {
  const calls = { requests: [], pendingRequests: [], actionStates: [], errors: [], data: undefined, versions: [], loadStates: [], patches, patchUpdates: [] };
  const params = { id: "project-a", candidateId: "candidate-a" };
  const routeKey = `${params.id}\u0000${params.candidateId}`;
  const currentRouteKey = { current: routeKey };
  const requestSequence = { current: 0 };
  const loadController = { current: null };
  const actionSequence = { current: 0 };
  const activeAction = { current: null };
  const reconciliationByRouteRef = { current: new Map() };
  const exports = {};
  const compiled = ts.transpileModule(`exports.act = ${actDeclaration.getText(sourceFile)}; exports.load = ${loadCallback.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports,
    Promise,
    JSON,
    Error,
    params,
    currentRouteKey,
    actionSequence,
    activeAction,
    requestSequence,
    loadController,
    AbortController,
    reconciliationByRouteRef,
    isCurrentCandidateAction: actionExports.isCurrentCandidateAction,
    ...jsonValidationExports,
    data: { candidate: { current_version_number: 3 } },
    patches: calls.patches,
    window: { confirm: () => true },
    setReconciliationForRoute(key, value) {
      const next = new Map(reconciliationByRouteRef.current);
      if (value) next.set(key, value);
      else next.delete(key);
      reconciliationByRouteRef.current = next;
    },
    setData(value) { calls.data = value; runtime.data = value; },
    setVersions(value) { calls.versions.push(value); },
    setLoadState(value) { calls.loadStates.push(value); },
    setActionState(value) { calls.actionStates.push(value); },
    setError(value) { calls.errors.push(value); },
    setPatches(value) { calls.patchUpdates.push(value); calls.patches = value; runtime.patches = value; },
    api(path, options) {
      const request = deferred();
      calls.requests.push({ path, options });
      calls.pendingRequests.push(request);
      return request.promise;
    },
    load(...args) { return exports.load(...args); },
  };
  vm.runInNewContext(compiled, runtime);
  return { calls, act: exports.act, load: exports.load, routeKey, reconciliationByRouteRef };
}

async function flushPromises() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("candidate detail distinguishes loading, failure with retry, and loaded content", () => {
  assert.match(source, /status: "loading" \| "failed" \| "ready"/);
  assert.match(source, /if \(state\.status === "loading"\) return <main className="stack">\{backToRecoveryCenter\}<LoadingState \/>/);
  assert.match(source, /currentAction && <p role="status">\{pendingActionLabels\[currentAction\]/);
  assert.match(source, /if \(state\.status === "failed"\) return <main className="stack">\{backToRecoveryCenter\}\{needsReconciliation && <p className="preview-warning" role="alert">上次/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "ready" \}\)/);
  assert.match(source, /setLoadState\(\{ routeKey: requestRouteKey, status: "failed", error:/);
});

test("candidate detail links back to the current project's recovery center in every page state", () => {
  const component = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "RecoveryCandidateDetail");
  assert.ok(component, "the recovery candidate detail component should remain identifiable");

  const backLinks = [];
  const visitLinks = (node) => {
    if (ts.isJsxElement(node)
      && node.openingElement.tagName.getText(sourceFile) === "Link"
      && node.getText(sourceFile).includes("返回恢复中心")) {
      backLinks.push(node);
    }
    ts.forEachChild(node, visitLinks);
  };
  visitLinks(component);
  assert.ok(backLinks.length > 0, "the detail page should expose a return link");

  const sharedLinkNames = new Set();
  for (const link of backLinks) {
    let hrefExpression;
    for (const attribute of link.openingElement.attributes.properties) {
      if (ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "href"
        && attribute.initializer && ts.isJsxExpression(attribute.initializer)) {
        hrefExpression = attribute.initializer.expression;
        break;
      }
    }
    assert.ok(hrefExpression, "the return link should have a route expression");
    assert.equal(
      hrefExpression.getText(sourceFile),
      "`/projects/${params.id}/recovery-candidates`",
      "the list destination must retain the current project id",
    );

    let parent = link.parent;
    while (parent && !ts.isVariableDeclaration(parent)) parent = parent.parent;
    if (parent && ts.isIdentifier(parent.name)) sharedLinkNames.add(parent.name.text);
  }

  const pageStateReturns = [];
  const visitReturns = (node) => {
    if (ts.isReturnStatement(node) && node.expression
      && (ts.isJsxElement(node.expression) || ts.isJsxFragment(node.expression))) {
      pageStateReturns.push(node.expression);
    }
    ts.forEachChild(node, visitReturns);
  };
  visitReturns(component);

  const includesBackLink = (root) => {
    let found = false;
    const visit = (node) => {
      if (found) return;
      if (ts.isJsxElement(node)
        && node.openingElement.tagName.getText(sourceFile) === "Link"
        && node.getText(sourceFile).includes("返回恢复中心")) {
        found = true;
        return;
      }
      if (ts.isIdentifier(node) && sharedLinkNames.has(node.text)) {
        found = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
    return found;
  };
  assert.ok(pageStateReturns.length >= 3, "loading, failed, and ready states should return page content");
  for (const [index, page] of pageStateReturns.entries()) {
    assert.equal(includesBackLink(page), true, `page return state ${index + 1} should include the recovery-center link`);
  }
});

test("project or candidate changes and stale requests cannot publish old detail", () => {
  assert.match(source, /const routeKey = `\$\{params\.id\}\\u0000\$\{params\.candidateId\}`/);
  assert.match(source, /const state = loadState\.routeKey === routeKey \? loadState : \{ routeKey, status: "loading" as const \}/);
  assert.match(source, /const requestId = \+\+requestSequence\.current/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*setData\(candidate\); setVersions\(history\)/);
  assert.match(source, /if \(requestId !== requestSequence\.current \|\| requestRouteKey !== currentRouteKey\.current\) return;[\s\S]*status: "failed"/);
  assert.match(source, /return \(\) => \{\s*requestSequence\.current \+= 1;\s*actionSequence\.current \+= 1;\s*loadController\.current\?\.abort\(\);\s*loadController\.current = null;\s*activeAction\.current = null;\s*\};/);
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
  const valid = '[{"operation":"SET","path":"/decision_summary","value":"revised"}]';
  const expectedError = "JSON 格式无效，请检查括号、引号和逗号。";

  assert.equal(patchesErrorExports.getPatchesError(invalid), expectedError);
  assert.equal(patchesErrorExports.getPatchesError(valid), "", "correcting the text clears the derived error without another submit");
  assert.match(source, /<textarea value=\{patches\} onChange=\{\(e\) => setPatches\(e\.target\.value\)\} rows=\{10\} disabled=\{mutationsDisabled\} aria-invalid=\{!patchesValid\} \/>\{patchesError && <p className="field-error" role="alert">\{patchesError\}<\/p>\}/);
  assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{mutationsDisabled \|\| !patchesValid\}>\{actionLabel\("edit", "保存候选修改"\)\}<\/button>/,
    "the save button stays disabled while current JSON input is invalid");
});

test("invalid manual patch exits before pending state or API request", async () => {
  const harness = createActionHarness("project-a", "candidate-a", '[{"operation":]');

  await harness.act("edit");

  assert.equal(harness.calls.requests.length, 0, "invalid JSON must not call the edit API");
  assert.equal(harness.calls.actionStates.length, 0, "invalid JSON must not enter pending state");
  assert.equal(harness.activeAction.current, null, "invalid JSON must not acquire the action guard");
});

const invalidPatchChanges = [
  ["null", null],
  ["object instead of an array", { operation: "SET", path: "/summary", value: "revised" }],
  ["number instead of an array", 42],
  ["empty array", []],
  ["null change", [null]],
  ["empty change", [{}]],
  ["array change", [[]]],
  ["number change", [42]],
  ["unknown operation", [{ operation: "ADD", path: "/summary" }]],
  ["missing operation", [{ path: "/summary" }]],
  ["missing path", [{ operation: "SET" }]],
  ["null path", [{ operation: "SET", path: null }]],
  ["non-string path", [{ operation: "SET", path: 42 }]],
  ["extra change property", [{ operation: "SET", path: "/summary", extra: true }]],
  ["invalid change after a valid one", [{ operation: "REMOVE", path: "/summary" }, null]],
];

for (const [label, changes] of invalidPatchChanges) {
  test(`manual patch schema rejects ${label} before submission`, async () => {
    const patches = JSON.stringify(changes);
    const harness = createActionHarness("project-a", "candidate-a", patches);

    assert.equal(patchesErrorExports.getPatchesValid(patches), false, "schema-invalid JSON must disable saving");
    assert.ok(patchesErrorExports.getPatchesError(patches), "schema-invalid JSON must explain why saving is disabled");
    await harness.act("edit");

    assert.equal(harness.calls.requests.length, 0, "direct handler invocation must not submit invalid changes");
    assert.equal(harness.calls.actionStates.length, 0, "invalid changes must not enter pending state");
    assert.equal(harness.activeAction.current, null, "invalid changes must not acquire the action guard");
  });
}

test("manual patch schema preserves optional values and every JSON value type", () => {
  for (const changes of [
    [{ operation: "REMOVE", path: "/summary" }],
    [{ operation: "SET", path: "", value: null }],
    [{ operation: "SET", path: "/summary", value: 0 }],
    [{ operation: "SET", path: "/summary", value: false }],
    [{ operation: "SET", path: "/summary", value: "" }],
    [{ operation: "SET", path: "/summary", value: [null, 0, false] }],
    [{ operation: "MERGE", path: "/summary", value: { nested: [true, null] } }],
    [{ operation: "SET", path: "/summary" }],
  ]) {
    const patches = JSON.stringify(changes);
    assert.equal(patchesErrorExports.getPatchesValid(patches), true, `valid changes must remain editable: ${patches}`);
    assert.equal(patchesErrorExports.getPatchesError(patches), "", "valid changes clear schema feedback immediately");
  }
});

for (const [label, changes] of [
  ["REMOVE without a value", [{ operation: "REMOVE", path: "/summary" }]],
  ["SET with a null value and an empty path", [{ operation: "SET", path: "", value: null }]],
]) {
  test(`manual patch submits ${label} through the existing contract`, async () => {
    const harness = createActionHarness("project-a", "candidate-a", JSON.stringify(changes));
    const pending = harness.act("edit");

    assert.equal(harness.calls.requests.length, 1);
    assert.equal(harness.calls.requests[0].path, "/projects/project-a/recovery-candidates/candidate-a/edit");
    assert.equal(harness.calls.requests[0].options.method, "POST");
    assert.deepEqual(JSON.parse(harness.calls.requests[0].options.body), { base_version: 3, changes });

    harness.calls.pendingRequests[0].resolve({ ok: true });
    await pending;
  });
}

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
      assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{mutationsDisabled \|\| !patchesValid\}>\{actionLabel\("edit", "保存候选修改"\)\}<\/button>/);
      assert.match(source, /<button onClick=\{\(\) => act\("ai-repair"\)\} disabled=\{mutationsDisabled\}>\{actionLabel\("ai-repair", "AI 修复"\)\}<\/button>/);
      assert.match(source, /<button onClick=\{\(\) => act\("adopt"\)\} disabled=\{mutationsDisabled\}>\{actionLabel\("adopt", "采用"\)\}<\/button>/);
      assert.match(source, /<button className="secondary" onClick=\{\(\) => act\("abort"\)\} disabled=\{mutationsDisabled\}>\{actionLabel\("abort", "放弃"\)\}<\/button>/);
      assert.match(source, /const mutationsDisabled = actionBusy \|\| needsReconciliation/);
      assert.match(source, /"ai-repair": "正在 AI 修复…", adopt: "正在采用…", abort: "正在放弃…"/);

      harness.calls.pendingRequests[0].resolve({ ok: true });
      await pending;
      assert.equal(harness.calls.actionStates.at(-1), null, "settled requests release the visible operation state");
    });
  }
});

test("every failed candidate mutation requires reconciliation and blocks duplicate requests", async (t) => {
  assert.match(source, /setReconciliationForRoute\(actionRouteKey, \{ kind, error: message \}\)/,
    "all mutation failures should retain the operation kind and error until an authoritative read succeeds");
  assert.match(source, /if \(reconciliationByRouteRef\.current\.has\(actionRouteKey\)\) return/,
    "the shared mutation handler must reject direct calls while reconciliation is required");
  assert.match(source, /<button onClick=\{\(\) => act\("edit"\)\} disabled=\{mutationsDisabled \|\| !patchesValid\}/);
  for (const kind of ["ai-repair", "adopt", "abort"]) {
    assert.match(source, new RegExp(`<button[^>]+onClick=\\{\\(\\) => act\\("${kind}"\\)\\} disabled=\\{mutationsDisabled\\}`),
      `${kind} must be disabled while the result is unknown`);
  }

  for (const kind of ["edit", "ai-repair", "adopt", "abort"]) {
    await t.test(kind, async () => {
      const harness = createActionHarness();
      const pending = harness.act(kind);
      assert.equal(harness.calls.requests.length, 1);
      harness.calls.pendingRequests[0].reject(new Error(`synthetic ${kind} failure`));
      await pending;

      assert.deepEqual(harness.calls.errors, [undefined]);
      assert.equal(harness.calls.reconciliationRouteKeys.at(-1), harness.routeKey,
        "the failed mutation marks the current candidate for authoritative reconciliation");
      assert.equal(harness.reconciliationByRouteRef.current.get(harness.routeKey).kind, kind);
      assert.equal(harness.reconciliationByRouteRef.current.get(harness.routeKey).error, `synthetic ${kind} failure`);
      assert.equal(harness.calls.actionStates.at(-1), null, "the failed request releases its in-flight action lock");
      assert.equal(harness.activeAction.current, null);

      await harness.act(kind === "abort" ? "adopt" : "abort");
      assert.equal(harness.calls.requests.length, 1, "no mutation can be retried until detail and version history reload");
    });
  }
});

test("successful reconciliation clears the gate only after both reads and respects refreshed actions", async (t) => {
  assert.match(source, /setData\(candidate\); setVersions\(history\); setLoadState\(\{ routeKey: requestRouteKey, status: "ready" \}\);\s*if \(reconciliationByRouteRef\.current\.has\(requestRouteKey\)\) setReconciliationForRoute\(requestRouteKey, null\)/,
    "the gate clears only after both current candidate and version-history reads succeed");
  assert.match(source, /actions\.includes\("AI_REPAIR"\) && !worldMissing && <button onClick=\{\(\) => act\("ai-repair"\)\} disabled=\{mutationsDisabled\}/,
    "the refreshed action list controls whether the repair button exists, while reconciliation still controls its disabled state");

  for (const availableActions of [["AI_REPAIR"], ["ADOPT"]]) {
    await t.test(availableActions.join(","), async () => {
      const harness = createCandidateLoadHarness();
      const pending = harness.load();
      assert.deepEqual(harness.calls.requests.map((request) => request.path), [
        "/projects/project-a/recovery-candidates/candidate-a",
        "/projects/project-a/recovery-candidates/candidate-a/versions",
      ], "reconciliation reloads both candidate and version history");
      assert.equal(harness.calls.requests[0].options.signal, harness.calls.requests[1].options.signal,
        "candidate and version history reads should share one abort signal");

      const candidate = { available_actions: availableActions };
      const history = [{ id: "version-current" }];
      harness.calls.pendingRequests[0].resolve(candidate);
      harness.calls.pendingRequests[1].resolve(history);
      await pending;

      assert.deepEqual(harness.calls.data.at(-1), candidate);
      assert.deepEqual(harness.calls.versions.at(-1), history);
      assert.deepEqual(JSON.parse(JSON.stringify(harness.calls.loadStates.at(-1))), { routeKey: harness.routeKey, status: "ready" });
      assert.deepEqual(harness.calls.reconciliationRouteKeys, [null]);
      assert.equal(availableActions.includes("AI_REPAIR"), harness.calls.data.at(-1).available_actions.includes("AI_REPAIR"));
      assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), false,
        "a complete successful candidate+history read clears the mutation gate");
    });
  }
});

test("authoritative refresh preserves manual JSON and supplies the next edit version and actions", async () => {
  const patches = JSON.stringify([{ operation: "SET", path: "/decision_summary", value: "author-entered text" }], null, 2);
  const harness = createRecoveryWorkflowHarness(patches);
  const failedEdit = harness.act("edit");
  assert.deepEqual(JSON.parse(harness.calls.requests[0].options.body), {
    base_version: 3,
    changes: JSON.parse(patches),
  });
  harness.calls.pendingRequests[0].reject(new Error("edit outcome unknown"));
  await failedEdit;
  assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), true);

  const reconciliation = harness.load();
  assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), true,
    "the gate remains set while candidate and version-history reads are pending");
  assert.deepEqual(harness.calls.requests.slice(1, 3).map((request) => request.path), [
    "/projects/project-a/recovery-candidates/candidate-a",
    "/projects/project-a/recovery-candidates/candidate-a/versions",
  ]);
  const refreshedCandidate = {
    candidate: { current_version_number: 8 },
    current_version: { version_number: 8 },
    available_actions: ["MANUAL_EDIT", "ADOPT"],
  };
  const refreshedHistory = [{ id: "version-8", version_number: 8 }];
  harness.calls.pendingRequests[1].resolve(refreshedCandidate);
  harness.calls.pendingRequests[2].resolve(refreshedHistory);
  await reconciliation;

  assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), false,
    "both authoritative reads clear the gate");
  assert.deepEqual(harness.calls.data, refreshedCandidate);
  assert.deepEqual(harness.calls.versions.at(-1), refreshedHistory);
  assert.equal(harness.calls.patches, patches, "refresh leaves the author's manual JSON input unchanged");
  assert.deepEqual(harness.calls.patchUpdates, [], "refresh does not replace the manual JSON input");
  assert.deepEqual(harness.calls.data.available_actions, ["MANUAL_EDIT", "ADOPT"],
    "the detail state uses the refreshed action list");
  assert.match(source, /actions\.includes\("MANUAL_EDIT"\) && !worldMissing/);
  assert.match(source, /actions\.includes\("ADOPT"\) && !worldMissing/);
  assert.match(source, /actions\.includes\("AI_REPAIR"\) && !worldMissing/);
  assert.match(source, /actions\.includes\("ABORT"\)/);

  const nextEdit = harness.act("edit");
  assert.equal(harness.calls.requests.length, 4);
  assert.deepEqual(JSON.parse(harness.calls.requests[3].options.body), {
    base_version: 8,
    changes: JSON.parse(patches),
  }, "the next edit uses the refreshed version and preserved manual changes");
  harness.calls.pendingRequests[3].resolve({ ok: true });
  await flushPromises();
  assert.equal(harness.calls.requests.length, 6, "a successful edit still refreshes candidate and version history");
  harness.calls.pendingRequests[4].resolve({ ...refreshedCandidate, candidate: { current_version_number: 9 } });
  harness.calls.pendingRequests[5].resolve([{ id: "version-9", version_number: 9 }]);
  await nextEdit;

  assert.equal(harness.calls.data.candidate.current_version_number, 9);
  assert.equal(harness.calls.patches, patches);
  assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), false);
});

test("a repeated same-route load aborts old reads and ignores their late failure", async () => {
  const harness = createCandidateLoadHarness();
  const oldLoad = harness.load();
  const oldSignal = harness.calls.requests[0].options.signal;
  assert.equal(harness.calls.requests.length, 2);
  assert.equal(oldSignal, harness.calls.requests[1].options.signal,
    "the first candidate and history reads should share one controller");

  const currentLoad = harness.load();
  const currentSignal = harness.calls.requests[2].options.signal;
  assert.equal(oldSignal.aborted, true, "a replacement load should abort both older reads");
  assert.notEqual(currentSignal, oldSignal, "the replacement load should own a fresh signal");
  assert.equal(harness.calls.requests[2].options.signal, harness.calls.requests[3].options.signal);

  const currentCandidate = { id: "candidate-current", available_actions: ["ADOPT"] };
  const currentHistory = [{ id: "history-current" }];
  harness.calls.pendingRequests[2].resolve(currentCandidate);
  harness.calls.pendingRequests[3].resolve(currentHistory);
  await currentLoad;
  const currentLoadState = JSON.parse(JSON.stringify(harness.calls.loadStates.at(-1)));

  harness.calls.pendingRequests[0].reject(new Error("old candidate read failed"));
  harness.calls.pendingRequests[1].resolve([{ id: "history-old" }]);
  await oldLoad;

  assert.equal(harness.calls.data.at(-1), currentCandidate, "an old failure must not replace current candidate data");
  assert.equal(harness.calls.versions.at(-1), currentHistory, "an old failure must not replace current version history");
  assert.deepEqual(JSON.parse(JSON.stringify(harness.calls.loadStates.at(-1))), currentLoadState,
    "an old failure must not replace the current ready state");
  assert.equal(currentLoadState.status, "ready");
  assert.equal(currentSignal.aborted, false, "settling the old load must not abort the current load");
});

test("candidate detail cleanup aborts its in-flight reads", async () => {
  const harness = createCandidateLoadHarness();
  const pendingLoad = harness.load();
  const signal = harness.calls.requests[0].options.signal;
  const dataBeforeCleanup = harness.calls.data.slice();
  const versionsBeforeCleanup = harness.calls.versions.slice();

  harness.cleanup();

  assert.equal(signal.aborted, true, "unmount cleanup should abort the active controller");
  assert.equal(harness.loadController.current, null, "cleanup should release the active controller ref");
  harness.calls.pendingRequests[0].resolve({ id: "late candidate" });
  harness.calls.pendingRequests[1].resolve([{ id: "late history" }]);
  await pendingLoad;

  assert.deepEqual(harness.calls.data, dataBeforeCleanup, "late reads after cleanup must not publish candidate state");
  assert.deepEqual(harness.calls.versions, versionsBeforeCleanup, "late reads after cleanup must not publish version history");
});

test("failed reconciliation keeps the gate and exposes another refresh attempt", async (t) => {
  assert.match(source, /上次\{mutationActionLabels\[reconciliation\?\.kind \|\| ""\] \|\| "操作"\}请求遇到错误：\{reconciliation\?\.error\} 正在刷新候选与版本历史以核对结果…/,
    "the pending message must leave the mutation outcome open until reconciliation completes");
  assert.match(source, /if \(state\.status === "failed"\) return <main className="stack">\{backToRecoveryCenter\}\{needsReconciliation && <p className="preview-warning" role="alert">上次\{mutationActionLabels\[reconciliation\?\.kind \|\| ""\] \|\| "操作"\}请求结果尚未确认。\{reconciliation\?\.error\} 请刷新核对候选与版本历史。<button type="button" className="button secondary" onClick=\{\(\) => void load\(\)\}>刷新核对状态<\/button><\/p>\}/);
  assert.match(source, /retry=\{needsReconciliation \? undefined : \(\) => void load\(\)\}/,
    "the candidate error retry cannot bypass the dedicated reconciliation action");

  assert.match(source, /onClick=\{\(\) => void load\(\)\}>刷新核对状态<\/button>/,
    "the dedicated refresh action remains available after the read failure");

  for (const failedIndex of [0, 1]) {
    await t.test(failedIndex === 0 ? "candidate read fails" : "version history read fails", async () => {
      const harness = createCandidateLoadHarness();
      const pending = harness.load();
      if (failedIndex === 0) {
        harness.calls.pendingRequests[0].reject(new Error("candidate refresh failed"));
        harness.calls.pendingRequests[1].resolve([]);
      } else {
        harness.calls.pendingRequests[0].resolve({ available_actions: ["AI_REPAIR"] });
        harness.calls.pendingRequests[1].reject(new Error("version history refresh failed"));
      }
      await pending;

      assert.equal(harness.calls.requests[0].options.signal, harness.calls.requests[1].options.signal,
        "candidate and version history reads should share one cancellation signal");
      assert.equal(harness.calls.requests[1 - failedIndex].options.signal.aborted, true,
        "a failed read should abort its still-pending sibling request");
      assert.deepEqual(JSON.parse(JSON.stringify(harness.calls.loadStates.at(-1))), {
        routeKey: harness.routeKey,
        status: "failed",
        error: failedIndex === 0 ? "candidate refresh failed" : "version history refresh failed",
      });
      assert.deepEqual(harness.calls.reconciliationRouteKeys, [], "a failed refresh must not clear the reconciliation gate");
      assert.equal(harness.reconciliationByRouteRef.current.has(harness.routeKey), true);
    });
  }
});

test("a successful AI repair continues to refresh candidate and version history", async () => {
  const harness = createActionHarness();
  const pending = harness.act("ai-repair");
  harness.calls.pendingRequests[0].resolve({ ok: true });
  await pending;

  assert.equal(harness.calls.loads, 1, "a completed repair retains the existing detail refresh path");
  assert.equal(harness.calls.actionStates.at(-1), null);
  assert.match(source, /if \(isCurrentAction\(\)\) await load\(\)/);
});

test("candidate operation failures use an accessible alert region", () => {
  assert.match(source, /\{error && !needsReconciliation && <p className="field-error" role="alert">\{error\}<\/p>\}/);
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
