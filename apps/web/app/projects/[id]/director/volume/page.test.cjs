const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = new Map(sourceFile.statements
  .filter((statement) => ts.isFunctionDeclaration(statement) && statement.name)
  .map((statement) => [statement.name.text, statement]));
const requiredFunctions = [
  "chapterWindowStatusLabel",
  "hasSupportedWorldResolutionContract",
  "normalizeWorldResolutionCostPreflight",
  "canConfirmBookCompletion",
  "bookCompletionConfirmationMessage",
  "chapterWorkbenchHref",
  "acquireOperationLockToken",
  "releaseOperationLockToken",
  "authorControlReturnTimestamp",
];
for (const name of requiredFunctions) assert.ok(declarations.has(name), `${name} should remain defined in the page`);
const compiled = ts.transpileModule(requiredFunctions
  .map((name) => `export ${declarations.get(name).getText(sourceFile)}`)
  .join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

const operationFunctions = [
  "acquireOperationLockToken",
  "releaseOperationLockToken",
  "authorControlReturnTimestamp",
  "acquireOperationLock",
  "releaseOperationLock",
  "beginOperationRequest",
  "isCurrentOperationRequest",
  "action",
  "runAction",
];
function findFunctionDeclaration(name) {
  let result;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}
const operationFunctionDeclarations = operationFunctions.map((name) => {
  const declaration = findFunctionDeclaration(name);
  assert.ok(declaration, `${name} should remain available to the operation request harness`);
  return `exports.${name} = ${declaration.getText(sourceFile)};`;
}).join("\n");
const operationHandlerCompiled = ts.transpileModule(operationFunctionDeclarations, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const projectRequestEffect = sourceFile.statements.length ? (() => {
  let match;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect") {
      const callback = node.arguments[0];
      if (callback && ts.isArrowFunction(callback) && callback.getText(sourceFile).includes("operationRequestSequence.current += 1")) match = callback;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return match;
})() : undefined;
assert.ok(projectRequestEffect, "project changes should invalidate the previous operation request");
const projectRequestEffectCompiled = ts.transpileModule(`exports.createCleanup = ${projectRequestEffect.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function createOperationHarness(initialProjectId = "project-a") {
  const state = {
    busy: false,
    message: "",
    actionError: "",
    error: "",
    completionProposal: { id: "proposal-1", status: "PROPOSED" },
    completionProposalUpdates: [],
    confirmationAccepted: false,
    confirmationMessages: [],
  };
  const requests = [];
  const operationLockRef = { current: null };
  const activeOperationRequest = { current: null };
  const operationRequestSequence = { current: 0 };
  const actionRevision = { current: 0 };
  const currentProjectId = { current: initialProjectId };
  const pollerRef = { current: { refreshes: 0, refresh() { this.refreshes += 1; } } };
  const shared = {
    state,
    requests,
    operationLockRef,
    activeOperationRequest,
    operationRequestSequence,
    actionRevision,
    currentProjectId,
    pollerRef,
    setBusy(value) { state.busy = value; },
    setMessage(value) { state.message = value; },
    setActionError(value) { state.actionError = value; },
    setError(value) { state.error = value; },
    setRun(value) { state.run = typeof value === "function" ? value(state.run) : value; },
    setCompletionProposal(value) { state.completionProposalUpdates.push(value); state.completionProposal = value; },
    setOperationFailure(reason, fallback) { state.actionError = reason instanceof Error ? reason.message : fallback; },
    acquireOperationLockToken: helper.acquireOperationLockToken,
    releaseOperationLockToken: helper.releaseOperationLockToken,
    api(endpoint, options) {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
      requests.push({ endpoint, options, resolve, reject });
      return promise;
    },
  };

  function projectRuntime(projectId, volumeId = `volume-${projectId}`, runId = `run-${projectId}`, pauseReason, requestedRunId, runContext = {}) {
    const activeRun = state.run?.id === runId ? state.run : { id: runId, status: "PAUSED", pause_reason: pauseReason, context: { volume_id: volumeId, ...runContext } };
    state.run = activeRun;
    const runtime = {
      exports: {},
      ...shared,
      params: { id: projectId },
      requestedRunId,
      volume: { id: volumeId },
      run: activeRun,
      window: { confirm(message) { state.confirmationMessages.push(message); return state.confirmationAccepted; } },
      completionProposal: state.completionProposal,
      ApiError: class ApiError extends Error {},
    };
    vm.runInNewContext(operationHandlerCompiled, runtime);
    Object.assign(runtime, runtime.exports);
    vm.runInNewContext(projectRequestEffectCompiled, runtime);
    return {
      ...runtime.exports,
      params: runtime.params,
      cleanupProjectEffect: runtime.exports.createCleanup(),
    };
  }

  function switchProject(previous, projectId) {
    currentProjectId.current = projectId;
    previous.cleanupProjectEffect();
    const next = projectRuntime(projectId);
    pollerRef.current = { projectId, refreshes: 0, refresh() { this.refreshes += 1; } };
    return next;
  }

  return { state, requests, operationLockRef, activeOperationRequest, operationRequestSequence, currentProjectId, pollerRef, projectRuntime, switchProject };
}

let completionContinuityCondition;
let completionContinuityHref;
const findCompletionContinuityLink = (node) => {
  if (ts.isJsxExpression(node) && node.expression && ts.isBinaryExpression(node.expression)
    && node.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    && node.expression.right.getText(sourceFile).includes("打开连续性审查")) {
    completionContinuityCondition = node.expression.left;
  }
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "Link"
    && node.getText(sourceFile).includes("打开连续性审查")) {
    const href = node.openingElement.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.text === "href");
    if (href?.initializer && ts.isJsxExpression(href.initializer)) completionContinuityHref = href.initializer.expression;
  }
  ts.forEachChild(node, findCompletionContinuityLink);
};
findCompletionContinuityLink(sourceFile);
assert.ok(completionContinuityCondition, "continuity review link should be conditional on completion blockers");
assert.ok(completionContinuityHref, "continuity review link should have an inspectable project destination");
const continuityLinkCompiled = ts.transpileModule(
  `exports.shouldShow = (completionThreads, completionForeshadowings) => (${completionContinuityCondition.getText(sourceFile)});\nexports.href = (params) => (${completionContinuityHref.getText(sourceFile)});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const continuityLinkHelper = {};
vm.runInNewContext(continuityLinkCompiled, { exports: continuityLinkHelper });

const ready = {
  version: "world-resolver-cost-preflight-v1",
  eligible: true,
  reason_code: "READY_FOR_SINGLE_REQUEST",
  estimated_input_tokens: 1200,
  max_output_tokens: 2048,
  has_claim: false,
  lease_active: false,
  in_flight_call: false,
};

test("preflight only passes for exact version and clear claim, lease, and in-flight flags", () => {
  assert.equal(helper.normalizeWorldResolutionCostPreflight(ready).eligible, true);
  for (const field of ["version", "eligible", "has_claim", "lease_active", "in_flight_call"]) {
    const value = { ...ready, [field]: field === "version" ? "future-version" : field === "eligible" ? 1 : true };
    assert.equal(helper.normalizeWorldResolutionCostPreflight(value).eligible, false, field);
  }
  assert.equal(helper.normalizeWorldResolutionCostPreflight(null).eligible, false);
});

test("checkpoint contract marker must match the supported backend contract", () => {
  assert.equal(helper.hasSupportedWorldResolutionContract({
    available: true,
    contract_version: "author-guided-world-resolution.v1",
  }), true);
  for (const contractVersion of [undefined, "author-guided-world-resolution.v0", "future-version"]) {
    assert.equal(helper.hasSupportedWorldResolutionContract({ available: true, contract_version: contractVersion }), false);
  }
  assert.equal(helper.hasSupportedWorldResolutionContract({ available: false }), false);
});

test("preflight display keeps only sanitized reason and server-redacted estimates", () => {
  const display = helper.normalizeWorldResolutionCostPreflight({
    ...ready,
    reason_code: "READY_FOR_SINGLE_REQUEST",
    provider: "private-provider",
    model: "private-model",
    base_url: "https://host.invalid/private/path?key=secret",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(display)), {
    eligible: true,
    reasonCode: "READY_FOR_SINGLE_REQUEST",
    estimatedInputTokens: 1200,
    maxOutputTokens: 2048,
  });
  const invalid = helper.normalizeWorldResolutionCostPreflight({
    ...ready,
    reason_code: "route=https://host.invalid/private",
    estimated_input_tokens: Number.MAX_SAFE_INTEGER + 1,
  });
  assert.equal(invalid.eligible, false);
  assert.equal(invalid.reasonCode, "PREFLIGHT_RESPONSE_INVALID");
  assert.equal(invalid.estimatedInputTokens, null);
  const unsupported = helper.normalizeWorldResolutionCostPreflight({ ...ready, version: "future-version" });
  assert.equal(unsupported.reasonCode, "PREFLIGHT_VERSION_UNSUPPORTED");
  assert.equal(unsupported.estimatedInputTokens, null);
  assert.equal(unsupported.maxOutputTokens, null);
});

test("book completion can only be confirmed from an explicit PROPOSED response", () => {
  assert.equal(helper.canConfirmBookCompletion({ status: "PROPOSED" }), true);
  for (const proposal of [
    { status: "NOT_READY" },
    { status: "AUTHOR_CONFIRMED" },
    { status: "COMPLETED" },
    { status: "proposed" },
    {},
    null,
    [],
    "PROPOSED",
  ]) {
    assert.equal(helper.canConfirmBookCompletion(proposal), false, JSON.stringify(proposal));
  }
});

test("completion result reports the contract as completed only for boolean true", () => {
  const completed = helper.bookCompletionConfirmationMessage({ book_completed: true });
  assert.match(completed, /完结/);
  assert.doesNotMatch(completed, /保持开放/);

  const stillOpen = helper.bookCompletionConfirmationMessage({ book_completed: false });
  assert.match(stillOpen, /保持开放/);
  assert.doesNotMatch(stillOpen, /已完结/);
});

test("malformed completion result does not claim the book is complete or echo server text", () => {
  for (const value of [null, undefined, [], {}, { book_completed: "true", next_action: "PRIVATE_RESPONSE_MUST_NOT_RENDER" }, { book_completed: 1 }]) {
    const message = helper.bookCompletionConfirmationMessage(value);
    assert.equal(typeof message, "string");
    assert.ok(message.length > 0);
    assert.doesNotMatch(message, /已完结/);
    assert.doesNotMatch(message, /PRIVATE_RESPONSE_MUST_NOT_RENDER/);
  }
});

test("completion proposal links to continuity when either unresolved threads or foreshadowings exist", () => {
  assert.equal(continuityLinkHelper.shouldShow(["thread"], []), true);
  assert.equal(continuityLinkHelper.shouldShow([], ["foreshadowing"]), true);
  assert.equal(continuityLinkHelper.shouldShow(["thread"], ["foreshadowing"]), true);
  assert.equal(continuityLinkHelper.shouldShow([], []), false);
});

test("completion continuity link uses the current project route", () => {
  assert.equal(continuityLinkHelper.href({ id: "synthetic-project" }), "/projects/synthetic-project/continuity");
});

test("chapter workbench deep link only accepts positive safe chapter numbers", () => {
  assert.equal(helper.chapterWorkbenchHref("book", 4), "/projects/book/chapters?chapter_number=4");
  assert.equal(helper.chapterWorkbenchHref("book", null), "/projects/book/chapters");
  for (const chapterNumber of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4", NaN]) {
    assert.equal(helper.chapterWorkbenchHref("book", chapterNumber), "/projects/book/chapters");
  }
  assert.match(source, /chapterWorkbenchHref\(params\.id, statusForRun\?\.current_chapter_number\)/);
});

test("chapter window statuses use author-facing labels with a safe unknown fallback", () => {
  const expected = {
    PLANNING: "待规划",
    ACTIVE: "进行中",
    EXTENDING: "正在扩展",
    COMPLETED: "已完成",
    STALE: "已过期",
    BLOCKED: "已阻断",
  };
  for (const [status, label] of Object.entries(expected)) {
    assert.equal(helper.chapterWindowStatusLabel(status), label, status);
  }
  for (const status of [undefined, null, "FUTURE_STATUS", "active", 1]) {
    assert.equal(helper.chapterWindowStatusLabel(status), "状态待确认", String(status));
  }
  assert.match(source, /chapterWindowStatusLabel\(window\.status\)/);
  assert.doesNotMatch(source, /第 \$\{window\.start_chapter_number\}-\$\{window\.end_chapter_number\} 章 · \$\{window\.status\}/);
});

test("operation lock blocks duplicate writes and can only be released by its owner", () => {
  const first = helper.acquireOperationLockToken(null);
  assert.ok(first);
  assert.equal(helper.acquireOperationLockToken(first), null);

  const second = helper.acquireOperationLockToken(null);
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(helper.releaseOperationLockToken(first, second), first);
  assert.equal(helper.releaseOperationLockToken(second, first), second);
  assert.equal(helper.releaseOperationLockToken(second, second), null);
});

test("returned-control marker requires explicit backend clearance, confirmation, and timestamp", () => {
  const returnedRun = {
    id: "run-1",
    status: "PAUSED",
    context: {
      author_control_return_required: false,
      author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION",
      author_control_returned_at: "2026-12-17T00:00:00Z",
    },
  };
  assert.equal(helper.authorControlReturnTimestamp(returnedRun, "run-1"), "2026-12-17T00:00:00Z");
  assert.equal(helper.authorControlReturnTimestamp(returnedRun, "run-2"), undefined, "another run's marker must not apply");
  assert.equal(helper.authorControlReturnTimestamp({ ...returnedRun, status: "RUNNING" }, "run-1"), undefined);
  assert.equal(helper.authorControlReturnTimestamp({ ...returnedRun, status: undefined }, "run-1"), undefined);
  for (const patch of [
    { author_control_return_required: true },
    { author_control_return_required: undefined },
    { author_control_return_confirmation: "NOT_CONFIRMED" },
    { author_control_return_confirmation: undefined },
    { author_control_returned_at: " " },
    { author_control_returned_at: undefined },
  ]) {
    const candidate = { ...returnedRun, context: { ...returnedRun.context, ...patch } };
    assert.equal(helper.authorControlReturnTimestamp(candidate, "run-1"), undefined, JSON.stringify(patch));
  }
});

test("an old successful project action cannot replace or refresh the new project's pending operation", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const oldAction = projectA.action("seal");
  assert.equal(harness.requests[0].endpoint, "/projects/project-a/volumes/volume-project-a/seal");

  const projectB = harness.switchProject(projectA, "project-b");
  const newAction = projectB.runAction("retry");
  const projectBLock = harness.operationLockRef.current;
  const projectBRequest = harness.activeOperationRequest.current;
  harness.state.message = "B 请求仍在处理中";
  harness.state.actionError = "B 当前错误状态";

  harness.requests[0].resolve({ ok: true });
  await oldAction;

  assert.equal(harness.state.message, "B 请求仍在处理中");
  assert.equal(harness.state.actionError, "B 当前错误状态");
  assert.equal(harness.state.busy, true);
  assert.equal(harness.operationLockRef.current, projectBLock, "A's finally must not release B's lock");
  assert.equal(harness.activeOperationRequest.current, projectBRequest);
  assert.equal(harness.pollerRef.current.refreshes, 0, "A must not refresh B's poller");

  harness.requests[1].resolve({ ok: true });
  await newAction;
  assert.equal(harness.state.message, "已加入重试队列，任务将从保存的检查点继续。");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.operationLockRef.current, null);
  assert.equal(harness.pollerRef.current.refreshes, 1);
});

test("an old failed project action cannot show its error or clear the new project's pending state", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const oldAction = projectA.runAction("takeover");
  const projectB = harness.switchProject(projectA, "project-b");
  const newAction = projectB.action("continue");
  const projectBLock = harness.operationLockRef.current;
  const projectBRequest = harness.activeOperationRequest.current;
  harness.state.message = "B 的进行中状态";
  harness.state.actionError = "";

  harness.requests[0].reject(new Error("A 的迟到失败"));
  await oldAction;

  assert.equal(harness.state.actionError, "", "the stale failure must not replace B's error state");
  assert.equal(harness.state.message, "B 的进行中状态");
  assert.equal(harness.state.busy, true, "the stale finally must not clear B's pending indicator");
  assert.equal(harness.operationLockRef.current, projectBLock);
  assert.equal(harness.activeOperationRequest.current, projectBRequest);
  assert.equal(harness.pollerRef.current.refreshes, 0);

  harness.requests[1].resolve({ ok: true });
  await newAction;
  assert.equal(harness.state.message, "任务将从保存的检查点继续。");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.pollerRef.current.refreshes, 1);
});

test("A→B→A does not make an old A request current or let it release the new A lock", async () => {
  const harness = createOperationHarness("project-a");
  const firstA = harness.projectRuntime("project-a");
  const staleAAction = firstA.action("pause");
  const projectB = harness.switchProject(firstA, "project-b");
  const currentA = harness.switchProject(projectB, "project-a");
  const newAAction = currentA.runAction("retry");
  const currentALock = harness.operationLockRef.current;
  const currentARequest = harness.activeOperationRequest.current;
  harness.state.message = "返回 A 后的新操作仍待完成";

  harness.requests[0].resolve({ ok: true });
  await staleAAction;

  assert.equal(harness.state.message, "返回 A 后的新操作仍待完成");
  assert.equal(harness.state.busy, true);
  assert.equal(harness.operationLockRef.current, currentALock);
  assert.equal(harness.activeOperationRequest.current, currentARequest);
  assert.equal(harness.pollerRef.current.projectId, "project-a");
  assert.equal(harness.pollerRef.current.refreshes, 0);

  harness.requests[1].resolve({ ok: true });
  await newAAction;
  assert.equal(harness.state.message, "已加入重试队列，任务将从保存的检查点继续。");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.pollerRef.current.refreshes, 1);
});

test("a failure from the current project's action remains visible and releases its own pending state", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const action = projectA.action("seal");
  const ownLock = harness.operationLockRef.current;
  assert.ok(ownLock);

  harness.requests[0].reject(new Error("current project action failed"));
  assert.equal(await action, false);

  assert.equal(harness.state.actionError, "current project action failed");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.operationLockRef.current, null, "the current request should release its own lock");
  assert.equal(harness.pollerRef.current.refreshes, 1);
});

test("a successful current-project action clears the old completion proposal", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const action = projectA.action("continue");

  assert.equal(harness.state.completionProposal.id, "proposal-1", "the proposal remains while the operation is pending");
  harness.requests[0].resolve({ ok: true });
  assert.equal(await action, true);

  assert.deepEqual(harness.state.completionProposalUpdates, [null]);
  assert.equal(harness.state.completionProposal, null);
});

test("a successful current-project run action clears the old completion proposal", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const action = projectA.runAction("retry");

  harness.requests[0].resolve({ ok: true });
  await action;

  assert.deepEqual(harness.state.completionProposalUpdates, [null]);
  assert.equal(harness.state.completionProposal, null);
});

test("a failed current-project action preserves the existing completion proposal", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const action = projectA.action("continue");

  harness.requests[0].reject(new Error("continue failed"));
  assert.equal(await action, false);

  assert.deepEqual(harness.state.completionProposalUpdates, []);
  assert.deepEqual(harness.state.completionProposal, { id: "proposal-1", status: "PROPOSED" });
});

test("a failed current-project run action preserves the existing completion proposal", async () => {
  const harness = createOperationHarness("project-a");
  const projectA = harness.projectRuntime("project-a");
  const action = projectA.runAction("retry");

  harness.requests[0].reject(new Error("retry failed"));
  await action;

  assert.deepEqual(harness.state.completionProposalUpdates, []);
  assert.deepEqual(harness.state.completionProposal, { id: "proposal-1", status: "PROPOSED" });
});

test("AUTHOR_TAKEOVER continue requires explicit confirmation before making any request", async () => {
  const harness = createOperationHarness();
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");

  assert.equal(await project.action("continue"), false);

  assert.equal(harness.state.confirmationMessages.length, 1);
  assert.match(harness.state.confirmationMessages[0], /后台会继续生成内容/);
  assert.match(harness.state.confirmationMessages[0], /消耗本次运行预算/);
  assert.equal(harness.requests.length, 0, "cancelled confirmation must not call return-control or continue");
});

test("confirmed AUTHOR_TAKEOVER returns control before continuing and reports success last", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = project.action("continue");

  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].endpoint, "/projects/project-a/author-guided-volume/runs/run-project-a/return-control");
  assert.equal(harness.requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(harness.requests[0].options.body), { confirmation: "RETURN_CONTROL_TO_AUTOMATION" });
  assert.equal(harness.state.message, "", "return intent alone must not show success");

  harness.requests[0].resolve({
    id: "run-project-a",
    status: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: { author_control_return_required: false, author_control_returned_at: "2026-12-17T00:00:00Z", author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION" },
  });
  await new Promise(setImmediate);
  assert.equal(harness.requests.length, 2);
  assert.equal(harness.requests[1].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  assert.equal(harness.requests[1].options.method, "POST");
  assert.equal(harness.requests[1].options.body, undefined);
  assert.equal(harness.state.message, "", "success must wait for the continue response");

  harness.requests[1].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.match(harness.state.message, /控制权已交还给自动化/);
});

test("failed return-control never resumes or displays success", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = project.action("continue");

  harness.requests[0].reject(new Error("return-control failed"));
  await new Promise(setImmediate);
  assert.equal(harness.requests.length, 2, "a failed response is reconciled against the authoritative run state");
  harness.requests[1].resolve({ id: "run-project-a", context: {} });
  assert.equal(await operation, false);
  assert.equal(harness.requests.length, 2);
  assert.equal(harness.state.message, "");
  assert.equal(harness.state.actionError, "return-control failed");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.operationLockRef.current, null);
});

test("failed continue after control return does not display success", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = project.action("continue");

  harness.requests[0].resolve({
    id: "run-project-a",
    status: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: { author_control_return_required: false, author_control_returned_at: "2026-12-17T00:00:00Z", author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION" },
  });
  await new Promise(setImmediate);
  harness.requests[1].reject(new Error("continue failed"));
  assert.equal(await operation, false);
  assert.match(harness.state.message, /控制权已交还.*续跑结果尚未确认/);
  assert.doesNotMatch(harness.state.message, /尚未续跑/);
  assert.equal(harness.state.actionError, "continue failed");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.operationLockRef.current, null);
  assert.equal(harness.state.run.context.author_control_returned_at, "2026-12-17T00:00:00Z");

  const retry = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER").action("continue");
  assert.equal(harness.state.confirmationMessages.length, 1, "a saved return marker must suppress a second confirmation");
  assert.equal(harness.requests.length, 3, "manual retry sends only the continuation request");
  assert.equal(harness.requests[2].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  harness.requests[2].resolve({ ok: true });
  assert.equal(await retry, true);
  assert.equal(harness.requests.filter((request) => request.endpoint.endsWith("/return-control")).length, 1);
});

test("a lost return-control response is reconciled without automatically continuing", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = project.action("continue");

  harness.requests[0].reject(new Error("response lost after commit"));
  await new Promise(setImmediate);
  assert.equal(harness.requests[1].endpoint, "/projects/project-a/author-guided-volume/runs/run-project-a");
  harness.requests[1].resolve({
    id: "run-project-a",
    status: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: { author_control_return_required: false, author_control_returned_at: "2026-12-17T00:00:00Z", author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION" },
  });
  assert.equal(await operation, false);
  assert.equal(harness.requests.length, 2, "reconciliation must never automatically retry continue");
  assert.match(harness.state.message, /服务端已确认控制权交还.*刷新核对运行状态/);
  assert.doesNotMatch(harness.state.message, /尚未续跑/);
  assert.equal(harness.state.run.context.author_control_returned_at, "2026-12-17T00:00:00Z");

  const retry = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER").action("continue");
  assert.equal(harness.requests.length, 3);
  assert.equal(harness.requests[2].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  harness.requests[2].resolve({ ok: true });
  assert.equal(await retry, true);
  assert.equal(harness.requests.filter((request) => request.endpoint.endsWith("/return-control")).length, 1);
});

test("a server-marked AUTHOR_TAKEOVER run retries continue without reconfirming or returning control", async () => {
  const harness = createOperationHarness();
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER", undefined, {
    author_control_returned_at: "2026-12-17T00:00:00Z",
    author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION",
    author_control_return_required: false,
  });
  const operation = project.action("continue");

  assert.equal(harness.state.confirmationMessages.length, 0);
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  harness.requests[0].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.equal(harness.requests.filter((request) => request.endpoint.endsWith("/return-control")).length, 0);
});

test("persistent return-required marker still requires hand-back when pause reason changed", async () => {
  const harness = createOperationHarness();
  const project = harness.projectRuntime("project-a", undefined, undefined, "USER_PAUSED", undefined, {
    author_control_return_required: true,
  });
  harness.state.confirmationAccepted = false;

  assert.equal(await project.action("continue"), false);
  assert.equal(harness.state.confirmationMessages.length, 1);
  assert.equal(harness.requests.length, 0);
});

test("confirmed return-control reconciles a pending marker after pause reason changed", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const runId = "run-project-a";
  const project = harness.projectRuntime("project-a", undefined, undefined, "USER_PAUSED", undefined, {
    author_control_return_required: true,
  });
  const operation = project.action("continue");

  assert.equal(harness.state.confirmationMessages.length, 1);
  assert.equal(harness.requests[0].endpoint, `/projects/project-a/author-guided-volume/runs/${runId}/return-control`);
  harness.requests[0].resolve({
    id: runId,
    status: "PAUSED",
    pause_reason: "USER_PAUSED",
    context: {
      author_control_return_required: false,
      author_control_returned_at: "2026-12-17T00:00:00Z",
      author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION",
    },
  });
  await new Promise(setImmediate);

  assert.equal(harness.requests[1].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  harness.requests[1].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.match(harness.state.message, /控制权已交还给自动化/);
});

test("confirmed AUTHOR_TAKEOVER preserves the exact-run continue route", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const runId = "run/selected";
  const project = harness.projectRuntime("project-a", undefined, runId, "AUTHOR_TAKEOVER", runId);
  const operation = project.action("continue");

  assert.equal(harness.requests[0].endpoint, "/projects/project-a/author-guided-volume/runs/run%2Fselected/return-control");
  harness.requests[0].resolve({
    id: runId,
    status: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: { author_control_return_required: false, author_control_returned_at: "2026-12-17T00:00:00Z", author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION" },
  });
  await new Promise(setImmediate);
  assert.equal(harness.requests[1].endpoint, "/projects/project-a/author-guided-volume/runs/run%2Fselected/continue");
  harness.requests[1].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.match(harness.state.message, /控制权已交还给自动化/);
});

test("a project change during return-control prevents the old run from continuing", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const projectA = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = projectA.action("continue");
  harness.switchProject(projectA, "project-b");
  harness.state.message = "B 当前状态";

  harness.requests[0].resolve({ ok: true });
  assert.equal(await operation, false);
  assert.equal(harness.requests.length, 1, "the stale return-control response must not trigger continue");
  assert.equal(harness.state.message, "B 当前状态");
});

test("a late continue failure after hand-back cannot pollute the next project's state", async () => {
  const harness = createOperationHarness();
  harness.state.confirmationAccepted = true;
  const projectA = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_TAKEOVER");
  const operation = projectA.action("continue");
  harness.requests[0].resolve({
    id: "run-project-a",
    status: "PAUSED",
    pause_reason: "AUTHOR_TAKEOVER",
    context: { author_control_return_required: false, author_control_returned_at: "2026-12-17T00:00:00Z", author_control_return_confirmation: "RETURN_CONTROL_TO_AUTOMATION" },
  });
  await new Promise(setImmediate);
  assert.equal(harness.requests.length, 2);

  const projectB = harness.switchProject(projectA, "project-b");
  harness.state.message = "B 当前状态";
  harness.state.actionError = "";
  harness.requests[1].reject(new Error("A continue failed late"));
  assert.equal(await operation, false);

  assert.equal(harness.state.run.id, "run-project-b");
  assert.equal(harness.state.message, "B 当前状态");
  assert.equal(harness.state.actionError, "");
  assert.equal(harness.currentProjectId.current, projectB.params.id);
});

test("budget continuation keeps its existing body and bypasses control hand-back", async () => {
  const harness = createOperationHarness();
  const project = harness.projectRuntime("project-a", undefined, undefined, "TOKEN_BUDGET_EXCEEDED");
  const body = { operational_token_budget: 50000 };
  const operation = project.action("continue", body);

  assert.equal(harness.state.confirmationMessages.length, 0);
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  assert.deepEqual(JSON.parse(harness.requests[0].options.body), body);
  harness.requests[0].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.equal(harness.state.message, "Token 预算已提高，任务将从保存的检查点继续。");
});

test("ordinary paused runs continue without the AUTHOR_TAKEOVER confirmation", async () => {
  const harness = createOperationHarness();
  const project = harness.projectRuntime("project-a", undefined, undefined, "AUTHOR_PAUSE");
  const operation = project.action("continue");

  assert.equal(harness.state.confirmationMessages.length, 0);
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].endpoint, "/projects/project-a/volumes/volume-project-a/continue");
  harness.requests[0].resolve({ ok: true });
  assert.equal(await operation, true);
  assert.equal(harness.state.message, "任务将从保存的检查点继续。");
});
