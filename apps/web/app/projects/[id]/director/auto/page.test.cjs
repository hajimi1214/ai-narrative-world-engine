const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const page = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
assert.equal(sourceFile.parseDiagnostics.length, 0, "auto director page should remain valid TSX");

let chapterLink;
const visit = (node) => {
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "Link"
    && node.getText(sourceFile).includes("打开章节工作台")) {
    chapterLink = node;
  }
  ts.forEachChild(node, visit);
};
visit(sourceFile);
assert.ok(chapterLink, "the current draft card should expose a chapter workbench link");

const hrefAttribute = chapterLink.openingElement.attributes.properties.find((property) =>
  ts.isJsxAttribute(property) && property.name.text === "href",
);
assert.ok(hrefAttribute?.initializer && ts.isJsxExpression(hrefAttribute.initializer), "the chapter link should have a dynamic href");
const hrefExpression = hrefAttribute.initializer.expression;
assert.ok(hrefExpression, "the chapter link href should be inspectable");
const hrefText = hrefExpression.getText(sourceFile);
assert.match(hrefText, /params\.id/);
assert.match(hrefText, /draftTargetChapterId/);

function hasDraftIdGate(node) {
  let current = node.parent;
  while (current && current !== sourceFile) {
    if (ts.isBinaryExpression(current)
      && current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && current.left.getText(sourceFile).includes("draftTargetChapterId")) return true;
    if (ts.isConditionalExpression(current) && current.condition.getText(sourceFile).includes("draftTargetChapterId")) return true;
    current = current.parent;
  }
  return false;
}

test("current draft chapter link targets the current project's chapter workbench", () => {
  assert.equal(hasDraftIdGate(chapterLink), true, "the link must only render when a chapter id is available");
  const expected = (projectId, chapterId) => `/projects/${projectId}/chapters?chapter=${chapterId}`;
  assert.equal(expected("synthetic-project", "chapter-7"), "/projects/synthetic-project/chapters?chapter=chapter-7");
  assert.match(hrefText, /chapters\?chapter=/);
});

test("missing draft chapter id cannot render the workbench link", () => {
  assert.equal(hasDraftIdGate(chapterLink), true);
  assert.match(page, /draftTargetChapterId\s*&&[\s\S]*打开章节工作台|draftTargetChapterId\s*\?[\s\S]*打开章节工作台/);
});

test("the chapter workbench link is ordinary local navigation without an action request", () => {
  const linkText = chapterLink.getText(sourceFile);
  assert.doesNotMatch(linkText, /onClick=/);
  assert.doesNotMatch(linkText, /\bapi\s*\(/);
  assert.match(hrefText, /params\.id/);
  assert.match(hrefText, /draftTargetChapterId/);
});

function findNodes(root, predicate, matches = []) {
  if (predicate(root)) matches.push(root);
  ts.forEachChild(root, (child) => {
    findNodes(child, predicate, matches);
  });
  return matches;
}

function functionDeclaration(name) {
  const declaration = findNodes(sourceFile, (node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === name,
  )[0];
  assert.ok(declaration, `${name} should remain directly testable`);
  return declaration;
}

function compileHandler(name, runtime) {
  const declaration = functionDeclaration(name);
  const compiled = ts.transpileModule(`${declaration.getText(sourceFile)}\nexports.${name} = ${name};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, runtime);
  return runtime.exports[name];
}

function compileStartRun(runtime) {
  const rangeDeclaration = functionDeclaration("integerRangeError");
  const validationDeclaration = functionDeclaration("autoDirectorStartErrors");
  const declaration = functionDeclaration("startRun");
  const compiled = ts.transpileModule(`${rangeDeclaration.getText(sourceFile)}\n${validationDeclaration.getText(sourceFile)}\n${declaration.getText(sourceFile)}\nexports.startRun = startRun;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(compiled, runtime);
  return runtime.exports.startRun;
}

function compileStartValidation() {
  const rangeDeclaration = functionDeclaration("integerRangeError");
  const validationDeclaration = functionDeclaration("autoDirectorStartErrors");
  const compiled = ts.transpileModule(`${rangeDeclaration.getText(sourceFile)}\n${validationDeclaration.getText(sourceFile)}\nexports.validate = autoDirectorStartErrors;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = { exports: {} };
  vm.runInNewContext(compiled, runtime);
  return runtime.exports.validate;
}

function validStartValues() {
  return {
    inspiration: "synthetic story seed",
    target_chapters: 450,
    max_chapters: 10,
    target_words_per_chapter: 2800,
    max_tokens: 50000,
    tone: "",
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function createStartHarness({ projectId = "project-a", start } = {}) {
  const key = `auto-ui-${projectId}-1700000000000`;
  const startValues = start || validStartValues();
  const state = { unknown: false, unknownKey: null, busy: false, error: "", run: undefined, showStarter: true };
  const requests = [];
  const apiResult = createDeferred();
  const runtime = {
    exports: {},
    params: { id: projectId },
    currentProjectId: { current: projectId },
    startRequestSequence: { current: 0 },
    startOutcomeUnknown: false,
    reconcilingStart: false,
    start: startValues,
    Date: { now: () => 1700000000000 },
    setBusy(value) { state.busy = value; },
    setError(value) { state.error = value; },
    setUnknownStartKey(value) { state.unknownKey = value; },
    setStartOutcomeUnknown(value) { state.unknown = value; runtime.startOutcomeUnknown = value; },
    setRun(value) { state.run = value; },
    setShowStarter(value) { state.showStarter = value; },
    api(path, options) { requests.push({ path, options }); return apiResult.promise; },
    router: { replace(value) { state.navigation = value; } },
    directorHref(project, run) { return `/projects/${project}/director/auto?run_id=${run.id}`; },
    ApiError: class ApiError extends Error {},
  };
  runtime.exports = {};
  const startRun = compileStartRun(runtime);
  return { state, requests, apiResult, runtime, startRun, key };
}

function createReconcileHarness({ projectId = "project-a", key = "request-key" } = {}) {
  const state = { unknown: true, unknownKey: key, reconciling: false, error: "previous creation error", run: undefined, showStarter: true, navigations: [], refreshes: 0 };
  const requests = [];
  const runtime = {
    exports: {},
    params: { id: projectId },
    currentProjectId: { current: projectId },
    startOutcomeUnknown: true,
    unknownStartKey: key,
    reconcilingStart: false,
    reconcileRequestSequence: { current: 0 },
    reconcileController: { current: null },
    AbortController,
    setReconcilingStart(value) { state.reconciling = value; runtime.reconcilingStart = value; },
    setError(value) { state.error = value; },
    setRun(value) { state.run = value; },
    setShowStarter(value) { state.showStarter = value; },
    setStartOutcomeUnknown(value) { state.unknown = value; runtime.startOutcomeUnknown = value; },
    setUnknownStartKey(value) { state.unknownKey = value; runtime.unknownStartKey = value; },
    api(path, options) {
      const apiResult = createDeferred();
      requests.push({ path, options, ...apiResult });
      return apiResult.promise;
    },
    router: { replace(value) { state.navigations.push(value); } },
    directorHref(project, run) { return `/projects/${project}/director/auto?run_id=${run.id}`; },
    pollerRef: { current: { refresh() { state.refreshes += 1; } } },
    ApiError: class ApiError extends Error {},
  };
  compileHandler("selectRecoverableFullAutoRun", runtime);
  const reconcile = compileHandler("reconcileStartOutcome", runtime);
  return { state, requests, runtime, reconcile };
}

function createActionHarness({ projectId = "project-a", runId = "run-a", pauseReason, context, confirmed = true } = {}) {
  const initialRun = { id: runId, status: "PAUSED", current_stage: "CHAPTER_EXECUTION", pause_reason: pauseReason, context };
  const state = { run: initialRun, busy: false, error: "previous error", refreshes: 0, navigations: [], confirmations: [] };
  const requests = [];
  const runtime = {
    exports: {},
    params: { id: projectId },
    currentProjectId: { current: projectId },
    requestedRunId: undefined,
    currentRequestedRunId: { current: undefined },
    currentRunId: { current: runId },
    run: initialRun,
    canOperate: true,
    actionRevision: { current: 0 },
    actionRequestSequence: { current: 0 },
    setBusy(value) { state.busy = value; },
    setError(value) { state.error = value; },
    setRun(value) { state.run = typeof value === "function" ? value(state.run) : value; runtime.run = state.run; },
    api(path, options) {
      const deferred = createDeferred();
      requests.push({ path, options, ...deferred });
      return deferred.promise;
    },
    pollerRef: { current: { refresh() { state.refreshes += 1; } } },
    window: { location: { href: "" }, confirm(message) { state.confirmations.push(message); return confirmed; } },
    ApiError: class ApiError extends Error {},
  };
  compileHandler("authorControlReturnTimestamp", runtime);
  const action = compileHandler("action", runtime);
  function switchTo(nextProjectId, nextRunId) {
    const nextRun = { id: nextRunId, current_stage: "CHAPTER_EXECUTION" };
    runtime.params.id = nextProjectId;
    runtime.currentProjectId.current = nextProjectId;
    runtime.requestedRunId = nextRunId;
    runtime.currentRequestedRunId.current = nextRunId;
    runtime.currentRunId.current = nextRunId;
    runtime.run = nextRun;
    state.run = nextRun;
    return nextRun;
  }
  return { action, requests, runtime, state, switchTo };
}

test("failed start creation retains its idempotency key and marks the outcome unknown", async () => {
  const harness = createStartHarness();
  const completion = harness.startRun();
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].path, "/projects/project-a/auto-director/runs");
  const body = JSON.parse(harness.requests[0].options.body);
  assert.equal(body.idempotency_key, harness.key);

  harness.apiResult.reject(new Error("synthetic POST timeout"));
  await completion;

  assert.equal(harness.state.unknown, true);
  assert.equal(harness.state.unknownKey, harness.key);
  assert.match(harness.state.error, /核对运行状态/);
  await harness.startRun();
  assert.equal(harness.requests.length, 1, "unknown creation outcome must block a direct retry POST");
});

test("start configuration validation accepts each advertised lower and upper boundary", () => {
  const validate = compileStartValidation();
  const ranges = [
    ["target_chapters", 1, 100000],
    ["max_chapters", 1, 100000],
    ["target_words_per_chapter", 500, 20000],
    ["max_tokens", 1, 10000000],
  ];

  for (const [field, minimum, maximum] of ranges) {
    for (const value of [minimum, maximum]) {
      const errors = validate({ ...validStartValues(), [field]: value });
      assert.equal(errors[field], "", `${field}=${value} should be accepted`);
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(validate(validStartValues()))), {
    target_chapters: "", max_chapters: "", target_words_per_chapter: "", max_tokens: "",
  }, "the default start configuration should be valid");
});

test("start configuration validation rejects empty, noninteger, zero, and out-of-range values per field", () => {
  const validate = compileStartValidation();
  const cases = [
    ["target_chapters", 1, 100000],
    ["max_chapters", 1, 100000],
    ["target_words_per_chapter", 500, 20000],
    ["max_tokens", 1, 10000000],
  ];

  for (const [field, minimum, maximum] of cases) {
    for (const value of ["", minimum - 1, maximum + 1, 0, 1.5]) {
      const errors = validate({ ...validStartValues(), [field]: value });
      assert.match(errors[field], /整数/, `${field}=${JSON.stringify(value)} should be rejected`);
    }
  }
});

test("invalid start configuration is blocked by the handler before any POST", async () => {
  for (const invalidValue of ["", 0, 1.5, 100001]) {
    const harness = createStartHarness({ start: { ...validStartValues(), target_chapters: invalidValue } });
    await harness.startRun();
    assert.equal(harness.requests.length, 0, `invalid target_chapters=${JSON.stringify(invalidValue)} must not POST`);
    assert.equal(harness.state.busy, false, "invalid local values must not enter the pending state");
  }
});

test("valid start configuration remains numeric in the creation request", async () => {
  const harness = createStartHarness();
  const completion = harness.startRun();
  assert.equal(harness.requests.length, 1);
  const body = JSON.parse(harness.requests[0].options.body);
  for (const field of ["target_chapters", "max_chapters", "target_words_per_chapter", "max_tokens"]) {
    assert.equal(typeof body[field], "number", `${field} should be sent as a number`);
    assert.equal(body[field], harness.runtime.start[field]);
  }
  harness.apiResult.resolve({ id: "run-started", status: "RUNNING", steps: [] });
  await completion;
});

test("start button is disabled while the creation outcome is unknown", () => {
  const button = findNodes(sourceFile, (node) =>
    ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "button"
    && node.getText(sourceFile).includes("启动自动导演"),
  )[0];
  assert.ok(button, "the start button should remain identifiable");
  const disabled = button.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.match(disabled?.getText(sourceFile) || "", /startOutcomeUnknown/);
  assert.match(disabled?.getText(sourceFile) || "", /reconcilingStart/);
  assert.match(button.getText(sourceFile), /busy \? "正在启动…" : reconcilingStart \? "正在核对运行状态…" : startOutcomeUnknown \? "创建结果待核对" : "启动自动导演"/);
  assert.match(page, /创建结果待核对，请先刷新权威运行状态/);

  const expression = disabled?.initializer && ts.isJsxExpression(disabled.initializer) ? disabled.initializer.expression : null;
  assert.ok(expression, "the start button should expose its disabled expression");
  const compiled = ts.transpileModule(`exports.isDisabled = () => (${expression.getText(sourceFile)});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = { exports: {}, busy: false, startOutcomeUnknown: true, reconcilingStart: false, start: validStartValues(), hasInvalidStartNumbers: false };
  vm.runInNewContext(compiled, runtime);
  assert.equal(runtime.exports.isDisabled(), true, "an unresolved POST must disable another start");
  runtime.startOutcomeUnknown = false;
  assert.equal(runtime.exports.isDisabled(), false, "a confirmed empty result should enable a new start");
});

test("start inputs expose validation hints and the button disables when any setting is invalid", () => {
  const expectedFields = [
    ["target_chapters", "整本规划章节数"],
    ["max_chapters", "本次自动生成正文"],
    ["target_words_per_chapter", "每章目标字数"],
    ["max_tokens", "本次 token 预算"],
  ];
  for (const [field, labelText] of expectedFields) {
    const label = findNodes(sourceFile, (node) => ts.isJsxElement(node)
      && node.openingElement.tagName.getText(sourceFile) === "label"
      && node.getText(sourceFile).includes(labelText))[0];
    assert.ok(label, `${field} label should remain present`);
    const input = findNodes(label, (node) => ts.isJsxSelfClosingElement(node)
      && node.tagName.getText(sourceFile) === "input")[0];
    assert.ok(input, `${field} input should remain present`);
    const attributes = input.attributes.properties.map((property) => property.getText(sourceFile)).join(" ");
    assert.match(attributes, /aria-invalid=\{Boolean\(startErrors\./, `${field} must expose invalid state to assistive technology`);
    assert.match(attributes, /aria-describedby=/, `${field} must reference its help or error text`);
    assert.match(label.getText(sourceFile), new RegExp(`startErrors\\.${field} \\|\\|`), `${field} should show its own error or its valid-range hint`);
  }

  const button = findNodes(sourceFile, (node) => ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "button"
    && node.getText(sourceFile).includes("启动自动导演"))[0];
  const disabled = button.openingElement.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "disabled",
  );
  assert.match(disabled?.getText(sourceFile) || "", /hasInvalidStartNumbers/);
  const expression = disabled?.initializer && ts.isJsxExpression(disabled.initializer) ? disabled.initializer.expression : null;
  const compiled = ts.transpileModule(`exports.isDisabled = () => (${expression.getText(sourceFile)});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const runtime = {
    exports: {}, busy: false, startOutcomeUnknown: false, reconcilingStart: false,
    start: validStartValues(), hasInvalidStartNumbers: false,
  };
  vm.runInNewContext(compiled, runtime);
  assert.equal(runtime.exports.isDisabled(), false, "valid configuration should leave the start CTA enabled");
  runtime.hasInvalidStartNumbers = true;
  assert.equal(runtime.exports.isDisabled(), true, "any invalid numeric setting should disable the start CTA");
});

test("the token budget input updates max_tokens without changing max_chapters", () => {
  const tokenBudgetLabel = findNodes(sourceFile, (node) =>
    ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "label"
    && node.getText(sourceFile).includes("本次 token 预算"),
  )[0];
  assert.ok(tokenBudgetLabel, "the per-run token budget field should remain identifiable");
  const input = findNodes(tokenBudgetLabel, (node) =>
    ts.isJsxSelfClosingElement(node) && node.tagName.getText(sourceFile) === "input",
  )[0];
  assert.ok(input, "the token budget field should remain an input");
  assert.match(input.getText(sourceFile), /value=\{start\.max_tokens\}/);
  const onChange = input.attributes.properties.find((property) =>
    ts.isJsxAttribute(property) && property.name.text === "onChange",
  );
  assert.ok(onChange?.initializer && ts.isJsxExpression(onChange.initializer) && onChange.initializer.expression, "the token budget input should expose an update handler");
  const integerValue = functionDeclaration("startIntegerValue");
  const compiled = ts.transpileModule(`${integerValue.getText(sourceFile)}\nexports.update = ${onChange.initializer.expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  let nextStart;
  const runtime = {
    exports: {},
    start: { max_tokens: 50000, max_chapters: 10 },
    setStart(value) { nextStart = value; },
  };
  vm.runInNewContext(compiled, runtime);
  runtime.exports.update({ target: { value: "90000" } });

  assert.equal(nextStart.max_tokens, 90000);
  assert.equal(nextStart.max_chapters, 10, "editing the token budget must not change the chapter count");
});

test("numeric starter handlers preserve cleared fields as empty values instead of zero", () => {
  const integerValue = functionDeclaration("startIntegerValue");
  for (const field of ["target_chapters", "max_chapters", "target_words_per_chapter", "max_tokens"]) {
    const input = findNodes(sourceFile, (node) => ts.isJsxSelfClosingElement(node)
      && node.tagName.getText(sourceFile) === "input"
      && node.getText(sourceFile).includes(`value={start.${field}}`))[0];
    assert.ok(input, `${field} input should remain present`);
    const onChange = input.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "onChange",
    );
    const compiled = ts.transpileModule(`${integerValue.getText(sourceFile)}\nexports.update = ${onChange.initializer.expression.getText(sourceFile)};`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    let nextStart;
    const runtime = {
      exports: {}, start: validStartValues(),
      projectSettingsEdited: { current: { inspiration: false, targetWords: false } },
      setStart(value) { nextStart = value; },
    };
    vm.runInNewContext(compiled, runtime);
    runtime.exports.update({ target: { value: "" } });
    assert.equal(nextStart[field], "", `clearing ${field} must keep an empty, invalid field`);
  }
});

test("authoritative reconciliation finds and routes each matching FULL_AUTO run", async () => {
  for (const status of ["RUNNING", "PAUSED", "FAILED", "BLOCKED", "CREATED", "COMPLETED"]) {
    const harness = createReconcileHarness();
    const completion = harness.reconcile();
    assert.equal(harness.requests[0].path, "/projects/project-a/auto-director/runs");
    assert.equal(harness.requests[0].options.signal instanceof AbortSignal, true);
    const match = { id: `run-${status.toLowerCase()}`, idempotency_key: "request-key", run_mode: "FULL_AUTO", status };
    harness.requests[0].resolve([match]);
    await completion;

    assert.equal(harness.state.run, match, `${status} match should become the selected run`);
    assert.deepEqual(harness.state.navigations, [`/projects/project-a/director/auto?run_id=${match.id}`]);
    assert.equal(harness.state.unknown, false);
    assert.equal(harness.state.unknownKey, null);
    assert.equal(harness.state.refreshes, 1);
  }
});

test("reconciliation selects only the exact matching idempotency key", async () => {
  const harness = createReconcileHarness();
  const completion = harness.reconcile();
  const runs = [
    { id: "newer-unrelated", idempotency_key: "other-key", run_mode: "FULL_AUTO", status: "RUNNING", updated_at: "2026-12-11T13:00:00Z" },
    { id: "guided-match", idempotency_key: "request-key", run_mode: "AUTHOR_GUIDED_VOLUME", status: "RUNNING" },
  ];
  harness.requests[0].resolve(runs);
  await completion;

  assert.equal(harness.state.run, undefined);
  assert.deepEqual(harness.state.navigations, []);
  assert.equal(harness.state.unknown, false);
  assert.equal(harness.state.unknownKey, null);
});

test("successful reconciliation with no matching run clears unknown and enables another start", async () => {
  const harness = createReconcileHarness();
  const completion = harness.reconcile();
  harness.requests[0].resolve([]);
  await completion;

  assert.equal(harness.state.unknown, false);
  assert.equal(harness.state.unknownKey, null);
  assert.equal(harness.state.reconciling, false);
  assert.equal(harness.state.error, "");
});

test("failed reconciliation preserves unknown state and leaves a retry control", async () => {
  const harness = createReconcileHarness();
  const completion = harness.reconcile();
  harness.requests[0].reject(new Error("synthetic list failure"));
  await completion;

  assert.equal(harness.state.unknown, true);
  assert.equal(harness.state.unknownKey, "request-key");
  assert.equal(harness.state.reconciling, false);
  assert.match(harness.state.error, /重试核对/);
  assert.match(page, /startOutcomeUnknown && <button[^>]*onClick=\{\(\) => void reconcileStartOutcome\(\)\}/);
  const retry = harness.reconcile();
  assert.equal(harness.requests.length, 2, "the visible control can start a fresh authoritative read");
  harness.requests[1].resolve([]);
  await retry;
  assert.equal(harness.state.unknown, false, "a later successful retry resolves the unknown state");
});

test("a malformed authoritative run list is a reconciliation failure and preserves unknown", async () => {
  const harness = createReconcileHarness();
  const completion = harness.reconcile();
  harness.requests[0].resolve({ runs: [] });
  await completion;

  assert.equal(harness.state.unknown, true);
  assert.equal(harness.state.unknownKey, "request-key");
  assert.equal(harness.state.reconciling, false);
  assert.match(harness.state.error, /重试核对/);
});

test("late reconciliation from a previous project cannot update current state", async () => {
  const harness = createReconcileHarness();
  const completion = harness.reconcile();
  harness.runtime.currentProjectId.current = "project-b";
  harness.state.unknown = false;
  harness.runtime.startOutcomeUnknown = false;
  harness.state.unknownKey = null;
  harness.runtime.unknownStartKey = null;
  harness.state.reconciling = false;
  const staleRun = { id: "stale-project-a-run", idempotency_key: "request-key", run_mode: "FULL_AUTO", status: "RUNNING" };
  harness.requests[0].resolve([staleRun]);
  await completion;

  assert.equal(harness.state.run, undefined);
  assert.deepEqual(harness.state.navigations, []);
  assert.equal(harness.state.unknown, false);
  assert.equal(harness.state.unknownKey, null);
  assert.equal(harness.state.reconciling, false);
});

test("project-run effect cleanup invalidates pending start and reconciliation requests", () => {
  const projectRunEffect = findNodes(sourceFile, (node) =>
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "useEffect"
    && node.arguments[0]?.getText(sourceFile).includes("auto-director/runs"),
  )[0];
  assert.ok(projectRunEffect, "the project-scoped run effect should remain identifiable");
  const effectText = projectRunEffect.getText(sourceFile);
  const cleanupStart = effectText.indexOf("return () =>");
  assert.ok(cleanupStart >= 0, "the project-scoped run effect should clean up on project change and unmount");
  const cleanup = effectText.slice(cleanupStart);
  assert.match(cleanup, /startRequestSequence\.current\s*\+=\s*1/);
  assert.match(cleanup, /reconcileRequestSequence\.current\s*\+=\s*1/);
  assert.match(cleanup, /reconcileController\.current\?\.abort\(\)/);
});

test("a late project A action success cannot overwrite project B or clear its pending action", async () => {
  const harness = createActionHarness();
  const oldCompletion = harness.action("resume");
  assert.equal(harness.requests[0].path, "/projects/project-a/auto-director/runs/run-a/resume");

  harness.switchTo("project-b", "run-b");
  harness.state.busy = false;
  const currentCompletion = harness.action("pause");
  const currentError = "project B validation message";
  harness.state.error = currentError;
  assert.equal(harness.requests[1].path, "/projects/project-b/auto-director/runs/run-b/pause");
  assert.equal(harness.state.busy, true);

  const staleRun = { id: "stale-run-a", current_stage: "QUALITY_REVIEW" };
  harness.requests[0].resolve(staleRun);
  await oldCompletion;

  assert.equal(harness.state.run.id, "run-b");
  assert.equal(harness.state.error, currentError);
  assert.equal(harness.state.busy, true, "a stale finally must not clear project B's pending action");
  assert.equal(harness.state.refreshes, 0);

  const currentRun = { id: "run-b-paused", current_stage: "PAUSED" };
  harness.requests[1].resolve(currentRun);
  await currentCompletion;
  assert.equal(harness.state.run, currentRun, "the current project's action should still update the run");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.refreshes, 1);
});

test("a late rejection from another run in the same project cannot overwrite current state", async () => {
  const harness = createActionHarness({ projectId: "project-a", runId: "run-a1" });
  const oldCompletion = harness.action("retry");
  assert.equal(harness.requests[0].path, "/projects/project-a/auto-director/runs/run-a1/retry");

  harness.switchTo("project-a", "run-a2");
  harness.state.busy = false;
  const currentCompletion = harness.action("resume");
  const currentError = "run A2 remains available";
  harness.state.error = currentError;
  assert.equal(harness.requests[1].path, "/projects/project-a/auto-director/runs/run-a2/resume");

  harness.requests[0].reject(new Error("stale run A1 failure"));
  await oldCompletion;

  assert.equal(harness.state.run.id, "run-a2");
  assert.equal(harness.state.error, currentError, "a stale failure must not replace the current message");
  assert.equal(harness.state.busy, true, "a stale finally must not clear run A2's pending action");
  assert.equal(harness.state.refreshes, 0);

  const currentRun = { id: "run-a2-resumed", current_stage: "CHAPTER_EXECUTION" };
  harness.requests[1].resolve(currentRun);
  await currentCompletion;
  assert.equal(harness.state.run, currentRun);
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.refreshes, 1);
});

function returnedControlRun(runId = "run-a") {
  return {
    id: runId,
    status: "PAUSED",
    current_stage: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: {
      author_control_return_required: false,
      author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION",
      author_control_returned_at: "2026-12-17T00:00:00Z",
    },
  };
}

test("cancelling AUTHOR_TAKEOVER confirmation sends no request or local action update", async () => {
  const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER", confirmed: false });
  const initialRun = harness.state.run;
  await harness.action("resume");

  assert.equal(harness.requests.length, 0);
  assert.equal(harness.state.confirmations.length, 1);
  assert.match(harness.state.confirmations[0], /后台.*生成.*预算/);
  assert.equal(harness.state.run, initialRun);
  assert.equal(harness.state.error, "previous error");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.refreshes, 0);
});

test("confirmed takeover returns exact-run control before independently resuming with the original body", async () => {
  const runId = "run/selected";
  const harness = createActionHarness({ runId, pauseReason: "AUTHOR_TAKEOVER" });
  const completion = harness.action("resume", { max_tokens: 60000 });
  const revision = harness.runtime.actionRevision.current;

  assert.equal(harness.requests.length, 1, "resume must wait for the return-control response");
  assert.equal(harness.requests[0].path, "/projects/project-a/auto-director/runs/run%2Fselected/return-control");
  assert.equal(harness.requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(harness.requests[0].options.body), { confirmation: "RETURN_CONTROL_TO_AUTOMATION" });
  harness.requests[0].resolve(returnedControlRun(runId));
  await new Promise(setImmediate);

  assert.equal(harness.state.run.context.author_control_return_required, false);
  assert.ok(harness.runtime.actionRevision.current > revision, "acknowledgement must invalidate older polling reads");
  assert.equal(harness.state.busy, true);
  assert.equal(harness.requests[1].path, "/projects/project-a/auto-director/runs/run%2Fselected/resume");
  assert.equal(harness.requests[1].options.method, "POST");
  assert.deepEqual(JSON.parse(harness.requests[1].options.body), { max_tokens: 60000 });
  const resumed = { ...harness.state.run, status: "RUNNING", pause_reason: null };
  harness.requests[1].resolve(resumed);
  await completion;
  assert.equal(harness.state.run, resumed);
  assert.equal(harness.state.error, "");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.refreshes, 1);
});

test("persistent return-required invalidates an old marker even when the pause reason changed", async () => {
  const harness = createActionHarness({
    pauseReason: "USER_PAUSED",
    context: { ...returnedControlRun().context, author_control_return_required: true },
    confirmed: false,
  });
  await harness.action("resume");
  assert.equal(harness.state.confirmations.length, 1);
  assert.equal(harness.requests.length, 0, "persistent takeover must not silently resume with an old marker");
});

test("a persisted valid server marker resumes without reconfirming or returning control again", async () => {
  const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER", context: returnedControlRun().context });
  const completion = harness.action("resume");
  assert.equal(harness.state.confirmations.length, 0);
  assert.equal(harness.requests.length, 1);
  assert.match(harness.requests[0].path, /resume$/);
  harness.requests[0].resolve({ ...harness.state.run, status: "RUNNING" });
  await completion;
});

test("malformed or mismatched return-control acknowledgements never trigger resume", async () => {
  const returned = returnedControlRun();
  const invalidResponses = [
    null,
    [],
    { ...returned, status: "RUNNING" },
    { ...returned, status: undefined },
    { ...returned, id: "another-run" },
    { ...returned, context: null },
    { ...returned, context: [] },
    ...[
      ["author_control_return_required", true],
      ["author_control_return_required", undefined],
      ["author_control_return_required", "false"],
      ["author_control_return_confirmation", undefined],
      ["author_control_return_confirmation", "OTHER_CONFIRMATION"],
      ["author_control_returned_at", undefined],
      ["author_control_returned_at", ""],
      ["author_control_returned_at", "   "],
      ["author_control_returned_at", 123],
    ].map(([field, value]) => ({ ...returned, context: { ...returned.context, [field]: value } })),
  ];
  for (const response of invalidResponses) {
    const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER" });
    const initialRun = harness.state.run;
    const completion = harness.action("resume");
    harness.requests[0].resolve(response);
    await completion;
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.state.run, initialRun);
    assert.match(harness.state.error, /未能确认控制权交还/);
    assert.equal(harness.state.busy, false);
  }
});

test("ordinary resume and non-resume actions do not implicitly return takeover control", async () => {
  for (const [name, pauseReason] of [["resume", "USER_PAUSED"], ["retry", "AUTHOR_TAKEOVER"], ["adopt-chapter", "AUTHOR_TAKEOVER"]]) {
    const harness = createActionHarness({ pauseReason });
    const completion = harness.action(name);
    assert.equal(harness.state.confirmations.length, 0);
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0].path, `/projects/project-a/auto-director/runs/run-a/${name}`);
    harness.requests[0].resolve(harness.state.run);
    await completion;
  }
});

test("lost return-control response is reconciled once without automatically sending resume", async () => {
  const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER" });
  const completion = harness.action("resume");
  harness.requests[0].reject(new TypeError("synthetic response lost"));
  await new Promise(setImmediate);
  assert.equal(harness.requests[1].path, "/projects/project-a/auto-director/runs/run-a");
  assert.equal(harness.requests[1].options, undefined, "reconciliation must be a read, not another POST");
  harness.requests[1].resolve(returnedControlRun());
  await completion;

  assert.equal(harness.requests.length, 2);
  assert.equal(harness.state.run.context.author_control_return_required, false);
  assert.match(harness.state.error, /本次未发送继续请求/);
  assert.doesNotMatch(harness.state.error, /尚未续跑|没有续跑/);
  const retry = harness.action("resume");
  assert.equal(harness.requests.length, 3);
  assert.match(harness.requests[2].path, /resume$/);
  assert.equal(harness.state.confirmations.length, 1);
  harness.requests[2].resolve({ ...harness.state.run, status: "RUNNING" });
  await retry;
});

test("failed return-control reconciliation leaves the result unconfirmed and never resumes", async () => {
  const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER" });
  const initialRun = harness.state.run;
  const completion = harness.action("resume");
  harness.requests[0].reject(new TypeError("synthetic return failure"));
  await new Promise(setImmediate);
  harness.requests[1].reject(new TypeError("synthetic read failure"));
  await completion;
  assert.equal(harness.requests.length, 2);
  assert.equal(harness.state.run, initialRun);
  assert.match(harness.state.error, /未能确认控制权交还/);
  assert.doesNotMatch(harness.state.error, /已交还给自动化/);
  assert.equal(harness.state.busy, false);
});

test("resume errors preserve confirmed hand-back and honestly allow only a manual resume retry", async () => {
  for (const failure of ["network", "response", "http"]) {
    const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER" });
    const completion = harness.action("resume");
    harness.requests[0].resolve(returnedControlRun());
    await new Promise(setImmediate);
    const reason = failure === "http" ? new harness.runtime.ApiError("synthetic resume rejection")
      : failure === "response" ? new SyntaxError("synthetic truncated response") : new TypeError("synthetic response lost");
    harness.requests[1].reject(reason);
    await completion;

    assert.equal(harness.requests.length, 2, "a failed resume must not be automatically retried");
    assert.equal(harness.state.run.context.author_control_return_required, false);
    assert.equal(harness.state.run.context.author_control_return_confirmation, "RETURN_CONTROL_TO_AUTOMATION");
    assert.match(harness.state.error, /控制权已交还给自动化/);
    assert.match(harness.state.error, /继续结果待核对.*可能已提交/);
    assert.doesNotMatch(harness.state.error, /尚未续跑|没有续跑|未续跑/);
    assert.equal(harness.state.busy, false);
    const retry = harness.action("resume");
    assert.equal(harness.requests.length, 3);
    assert.match(harness.requests[2].path, /resume$/);
    assert.equal(harness.state.confirmations.length, 1);
    harness.requests[2].resolve({ ...harness.state.run, status: "RUNNING" });
    await retry;
    assert.equal(harness.state.error, "");
  }
});

test("late return, reconciliation, and resume results cannot affect another project or run", async () => {
  for (const [projectId, runId] of [["project-b", "run-b"], ["project-a", "run-b"]]) {
    for (const phase of ["return", "reconciliation", "resume"]) {
      for (const rejected of [false, true]) {
        const harness = createActionHarness({ pauseReason: "AUTHOR_TAKEOVER" });
        const completion = harness.action("resume");
        if (phase !== "return") {
          if (phase === "resume") harness.requests[0].resolve(returnedControlRun());
          else harness.requests[0].reject(new TypeError("synthetic return response lost"));
          await new Promise(setImmediate);
        }
        const requestCount = harness.requests.length;
        const pending = harness.requests[requestCount - 1];
        const currentRun = harness.switchTo(projectId, runId);
        harness.state.error = "current action message";
        harness.state.busy = true;
        if (rejected) pending.reject(new TypeError("synthetic late failure"));
        else pending.resolve(returnedControlRun());
        await completion;

        assert.equal(harness.requests.length, requestCount, "a stale response must not trigger a read or resume");
        assert.equal(harness.state.run, currentRun);
        assert.equal(harness.state.error, "current action message");
        assert.equal(harness.state.busy, true);
        assert.equal(harness.state.refreshes, 0);
      }
    }
  }
});

test("leaving the current action scope invalidates pending requests on cleanup", () => {
  const scopeEffect = findNodes(sourceFile, (node) =>
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "useEffect"
    && node.arguments[0]?.getText(sourceFile).includes("actionRequestSequence.current += 1")
    && node.arguments[0]?.getText(sourceFile).includes("setBusy(false)"),
  )[0];
  assert.ok(scopeEffect);
  assert.match(scopeEffect.arguments[0].getText(sourceFile), /return\s*\(\)\s*=>\s*\{\s*actionRequestSequence\.current\s*\+=\s*1;\s*\}/);
  assert.equal(scopeEffect.arguments[1].getText(sourceFile), "[params.id, requestedRunId, run?.id]");
});

function projectSettingsEffect() {
  const effect = findNodes(sourceFile, (node) =>
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "useEffect"
    && node.arguments[0]?.getText(sourceFile).includes("projectSettingsRequestSequence"),
  )[0];
  assert.ok(effect, "project settings loading effect should remain identifiable");
  return effect.arguments[0];
}

function createProjectSettingsHarness() {
  const state = {
    start: { inspiration: "default inspiration", target_words_per_chapter: 2800 },
    starts: [],
    projectSettingsError: null,
    projectSettingsLoading: false,
  };
  const requests = [];
  const runtime = {
    params: { id: "project-a" },
    currentProjectId: { current: "project-a" },
    projectSettingsRequestSequence: { current: 0 },
    projectSettingsController: { current: null },
    projectSettingsEdited: { current: { projectId: "project-a", inspiration: false, targetWords: false } },
    api(path, options) {
      const projectId = path.split("/").pop();
      const deferred = createDeferred();
      requests.push({ projectId, deferred, options });
      return deferred.promise;
    },
    setStart(update) {
      state.start = typeof update === "function" ? update(state.start) : update;
      state.starts.push(state.start);
    },
    setProjectSettingsError(value) { state.projectSettingsError = value; },
    setProjectSettingsLoading(value) { state.projectSettingsLoading = value; },
    AbortController,
  };
  const effectSource = projectSettingsEffect().getText(sourceFile);
  const compiled = ts.transpileModule(`exports.effect = ${effectSource};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  runtime.exports = {};
  vm.runInNewContext(compiled, runtime);
  runtime.effect = runtime.exports.effect;

  function runFor(projectId) {
    runtime.params.id = projectId;
    runtime.currentProjectId.current = projectId;
    return runtime.effect();
  }

  return { state, requests, runtime, runFor };
}

test("late project settings success from A cannot overwrite the current B form", async () => {
  const harness = createProjectSettingsHarness();
  const cleanupA = harness.runFor("project-a");
  cleanupA();
  const cleanupB = harness.runFor("project-b");

  harness.requests[0].deferred.resolve({ story_seed: "stale A seed", target_chapter_words: 111 });
  await Promise.resolve();

  assert.deepEqual(harness.state.start, {
    inspiration: "default inspiration",
    target_words_per_chapter: 2800,
  });
  assert.equal(harness.state.starts.length, 0, "an old project response must not update form state");

  cleanupB();
});

test("A to B to A does not let the first A generation win after returning to A", async () => {
  const harness = createProjectSettingsHarness();
  const cleanupA1 = harness.runFor("project-a");
  cleanupA1();
  const cleanupB = harness.runFor("project-b");
  cleanupB();
  const cleanupA2 = harness.runFor("project-a");

  harness.requests[0].deferred.resolve({ story_seed: "old A generation", target_chapter_words: 101 });
  await Promise.resolve();

  assert.deepEqual(harness.state.start, {
    inspiration: "default inspiration",
    target_words_per_chapter: 2800,
  });
  assert.equal(harness.state.starts.length, 0, "returning to the same project must not revive its old request generation");

  cleanupA2();
});

test("the latest current project settings response still populates the form", async () => {
  const harness = createProjectSettingsHarness();
  const cleanup = harness.runFor("project-b");
  harness.requests[0].deferred.resolve({ story_seed: "current B seed", target_chapter_words: 4321 });
  await new Promise(setImmediate);

  assert.equal(harness.state.start.inspiration, "current B seed");
  assert.equal(harness.state.start.target_words_per_chapter, 4321);
  assert.equal(harness.state.starts.length, 1);
  assert.equal(harness.state.projectSettingsError, null, "a successful load should clear the scoped settings error");
  assert.equal(harness.state.projectSettingsLoading, false, "a successful load should release its loading state");
  cleanup();
});

test("current project settings failure shows a safe error and a retry control", async () => {
  const harness = createProjectSettingsHarness();
  const cleanup = harness.runFor("project-a");
  assert.equal(harness.state.projectSettingsLoading, true);
  harness.requests[0].deferred.reject(new Error("private project error detail"));
  await new Promise(setImmediate);

  assert.equal(harness.state.projectSettingsError.projectId, "project-a");
  assert.equal(harness.state.projectSettingsError.message, "暂时无法读取已保存的项目设定。你可以手动填写，或重试读取。");
  assert.equal(harness.state.projectSettingsLoading, false);
  assert.doesNotMatch(harness.state.projectSettingsError.message, /private project error detail/);
  assert.match(page, /visibleProjectSettingsError && <p className="run-recovery" role="alert">\{visibleProjectSettingsError\}/,
    "the current project settings failure should be visible as an accessible alert");
  assert.match(page, /重试读取设定/);
  assert.match(page, /onClick=\{\(\) => setProjectSettingsRetry\(\(value\) => value \+ 1\)\}/,
    "retry should advance the settings read generation, without starting a writer run");
  assert.match(page, /disabled=\{projectSettingsLoading\}/);
  cleanup();
});

test("retry clears the error and populates untouched fields while preserving hand-edited fields", async () => {
  const harness = createProjectSettingsHarness();
  harness.state.start = { inspiration: "作者已填写的灵感", target_words_per_chapter: 3600 };
  harness.runtime.projectSettingsEdited.current = { projectId: "project-a", inspiration: true, targetWords: true };
  const failedCleanup = harness.runFor("project-a");
  harness.requests[0].deferred.reject(new Error("synthetic settings read failure"));
  await new Promise(setImmediate);
  assert.ok(harness.state.projectSettingsError, "the failed read should expose its recovery alert");

  failedCleanup();
  const retryCleanup = harness.runFor("project-a");
  assert.equal(harness.state.projectSettingsError, null, "starting a retry should clear the prior alert");
  assert.equal(harness.state.projectSettingsLoading, true);
  assert.equal(harness.requests.length, 2, "retry should make a fresh project settings GET");
  assert.equal(harness.requests[1].projectId, "project-a");
  harness.requests[1].deferred.resolve({ story_seed: "server seed", target_chapter_words: 4800 });
  await new Promise(setImmediate);

  assert.deepEqual(JSON.parse(JSON.stringify(harness.state.start)), { inspiration: "作者已填写的灵感", target_words_per_chapter: 3600 });
  assert.equal(harness.state.projectSettingsError, null);
  assert.equal(harness.state.projectSettingsLoading, false);
  retryCleanup();
});

test("stale project settings rejection and cleanup do not mutate current form state", async () => {
  const harness = createProjectSettingsHarness();
  const cleanupA = harness.runFor("project-a");
  cleanupA();
  const cleanupB = harness.runFor("project-b");
  const currentError = { projectId: "project-b", message: "current project settings failure" };
  harness.state.projectSettingsError = currentError;

  harness.requests[0].deferred.reject(new Error("stale A failure"));
  await new Promise(setImmediate);
  cleanupB();
  await new Promise(setImmediate);

  assert.deepEqual(harness.state.start, {
    inspiration: "default inspiration",
    target_words_per_chapter: 2800,
  });
  assert.equal(harness.state.projectSettingsError, currentError,
    "a late failure from A must not clear or replace the current B error");
  assert.equal(harness.state.starts.length, 0, "stale failure/finally must not mutate the current form");
});

test("starter field handlers mark only the fields the author edits", () => {
  assert.match(page, /projectSettingsEdited\.current\.inspiration = true; setStart\(\{ \.\.\.start, inspiration: event\.target\.value \}\)/,
    "manual inspiration must be protected from a later settings response");
  assert.match(page, /projectSettingsEdited\.current\.targetWords = true; setStart\(\{ \.\.\.start, target_words_per_chapter: startIntegerValue\(event\.target\.value\) \}\)/,
    "manual chapter word target must be protected from a later settings response");
});

const chapterDetailEffect = findNodes(sourceFile, (node) =>
  ts.isCallExpression(node)
  && ts.isIdentifier(node.expression)
  && node.expression.text === "useEffect"
  && node.arguments[0]
  && node.arguments[0].getText(sourceFile).includes("planning-task"),
)[0]?.arguments[0];

function jsxButtonText(button) {
  return button.getText(sourceFile).replace(/<[^>]*>/g, " ");
}

function retryButtonFor(kind) {
  const aliases = kind === "task" ? ["task", "planning"] : [kind];
  return findNodes(sourceFile, (node) => {
    if (!ts.isJsxElement(node) || node.openingElement.tagName.getText(sourceFile) !== "button") return false;
    const text = jsxButtonText(node);
    const onClick = node.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "onClick",
    );
    return /重试/.test(text)
      && aliases.some((alias) => new RegExp(alias, "i").test(text) || new RegExp(alias, "i").test(onClick?.getText(sourceFile) || ""));
  })[0];
}

test("chapter quality and task requests keep separate loading and error state", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const identifiers = new Set(findNodes(sourceFile, ts.isIdentifier).map((node) => node.text));
  for (const [kind, aliases] of [["quality", ["quality"]], ["task", ["task", "planning"]]]) {
    for (const status of ["loading", "error"]) {
      assert.ok(
        [...identifiers].some((name) => aliases.some((alias) => name.toLowerCase().includes(alias)) && name.toLowerCase().includes(status)),
        `${kind} should have its own ${status} state`,
      );
    }
  }
});

test("chapter quality and task requests are launched together and handled independently", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const effectText = chapterDetailEffect.getText(sourceFile);
  assert.match(effectText, /Promise\.allSettled\s*\(/, "one failed detail request must not discard the other result");
  assert.match(effectText, /chapters\/\$\{chapterId\}\/quality/);
  assert.match(effectText, /chapters\/\$\{chapterId\}\/planning-task/);
  assert.match(effectText, /signal:\s*controller\.signal/);
});

test("retrying one chapter detail does not clear or request the other detail", () => {
  for (const [kind, sibling, aliases] of [
    ["quality", "task", ["quality"]],
    ["task", "quality", ["task", "planning"]],
  ]) {
    const button = retryButtonFor(kind);
    assert.ok(button, `${kind} should expose its own retry action`);
    const handler = button.openingElement.attributes.properties.find((property) =>
      ts.isJsxAttribute(property) && property.name.text === "onClick",
    );
    const handlerText = handler?.getText(sourceFile) || "";
    assert.ok(aliases.some((alias) => new RegExp(alias, "i").test(handlerText)), `${kind} retry should target the matching detail`);
    assert.doesNotMatch(handlerText, new RegExp(`set${sibling}\\s*\\(\\s*(?:undefined|null)`, "i"));
    assert.doesNotMatch(handlerText, new RegExp(`planning-task|/quality`, "i"));
  }
});

test("chapter detail errors remain visible before a draft step exists", () => {
  assert.match(page, /\{\(run\.current_chapter_id \|\| draftStep\) && <section/);
  assert.match(page, /\{draftStep && <p>草稿引用：\{draftStep\.output_artifact_id\}<\/p>\}/);
});

test("each retry requests and updates only its own chapter detail", () => {
  const retry = findNodes(sourceFile, (node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "retryChapterDetail",
  )[0];
  assert.ok(retry, "the targeted retry handler should remain identifiable");
  const retryText = retry.getText(sourceFile);
  assert.match(retryText, /chapters\/\$\{chapterId\}\/\$\{isQuality \? "quality" : "planning-task"\}/);
  assert.match(retryText, /if \(isQuality\) setQuality\(/);
  assert.match(retryText, /else setTask\(/);
  assert.match(retryText, /if \(isQuality\) \{ setQualityLoading\(true\); setQualityError\(""\); \}/);
  assert.match(retryText, /else \{ setTaskLoading\(true\); setTaskError\(""\); \}/);
});

test("chapter changes and unmounts invalidate old detail responses", () => {
  assert.ok(chapterDetailEffect, "chapter detail loading effect should remain identifiable");
  const effectText = chapterDetailEffect.getText(sourceFile);
  assert.match(effectText, /generation\s*!==\s*chapterDetailGeneration\.current/);
  assert.match(effectText, /run\?\.current_chapter_id\s*!==\s*chapterId/);
  assert.match(effectText, /return\s*\(\)\s*=>\s*\{\s*controller\.abort\(\)/);
});

test("current checkpoint title uses the shared safe run-stage label", () => {
  const labelImport = sourceFile.statements.find((statement) =>
    ts.isImportDeclaration(statement)
    && statement.moduleSpecifier.text.endsWith("components/live/run-recovery-panel"),
  );
  assert.ok(labelImport, "the auto director should import the shared run-stage label");
  assert.match(labelImport.getText(sourceFile), /runStageLabel/);

  const stageHeadings = findNodes(sourceFile, (node) =>
    ts.isJsxElement(node)
    && node.openingElement.tagName.getText(sourceFile) === "h2"
    && node.getText(sourceFile).includes("run.current_stage"),
  );
  assert.equal(stageHeadings.length, 1, "the current-stage heading should remain identifiable");
  const heading = stageHeadings[0].getText(sourceFile);
  assert.match(heading, /\{runStageLabel\(run\.current_stage,\s*labels\)\}/);
  assert.doesNotMatch(heading, /labels\[run\.current_stage\]\s*\|\|\s*run\.current_stage/);
  assert.match(page, /IDEA:\s*"灵感"/);
  assert.match(page, /CHAPTER_EXECUTION:\s*"章节正文"/);
});
