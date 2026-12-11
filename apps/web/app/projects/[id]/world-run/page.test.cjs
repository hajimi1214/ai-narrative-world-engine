const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "advanceRequestPayload");
const progressDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "committedSceneSummary");
const stopReasonDeclaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "worldRunStopReasonMessage");
let directorRecoveryLinkCondition;
let actionDeclaration;
let createDeclaration;
let loadInitializer;
let acquireMutationLockInitializer;
let sceneBudgetNumberInitializer;
let sceneBudgetValidInitializer;
const findActionDeclaration = (node) => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "action") actionDeclaration = node;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "create") createDeclaration = node;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "load") {
    loadInitializer = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "acquireMutationLock") {
    acquireMutationLockInitializer = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "sceneBudgetNumber") {
    sceneBudgetNumberInitializer = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "sceneBudgetValid") {
    sceneBudgetValidInitializer = node.initializer;
  }
  ts.forEachChild(node, findActionDeclaration);
};
findActionDeclaration(sourceFile);
const findDirectorRecoveryLinkCondition = (node) => {
  if (ts.isJsxExpression(node) && node.expression) {
    const expression = node.expression.getText(sourceFile);
    if (expression.includes("AUTONOMY_AUTHOR_INTERVENTION_REQUIRED") && expression.includes("打开导演台处理")) {
      directorRecoveryLinkCondition = node.expression;
    }
  }
  ts.forEachChild(node, findDirectorRecoveryLinkCondition);
};
findDirectorRecoveryLinkCondition(sourceFile);
assert.ok(declaration, "advance request payload should stay testable");
assert.ok(progressDeclaration, "committed-scene progress summary should stay testable");
assert.ok(stopReasonDeclaration, "world-run stop reasons should stay testable");
assert.ok(directorRecoveryLinkCondition, "author-intervention runs should expose a conditional director recovery link");
assert.ok(actionDeclaration, "world run actions should stay testable through their real handler");
assert.ok(createDeclaration, "world run creation should stay testable through its real handler");
assert.ok(loadInitializer, "world run lookups should stay testable through their real handler");
assert.ok(acquireMutationLockInitializer, "run mutations should share the synchronous project-scoped lock helper");
assert.ok(sceneBudgetNumberInitializer, "the scene budget should be converted to a number for validation");
assert.ok(sceneBudgetValidInitializer, "the scene budget should have an explicit validity check");
const compiled = ts.transpileModule(`exports.advanceRequestPayload = ${declaration.getText(sourceFile)}; exports.committedSceneSummary = ${progressDeclaration.getText(sourceFile)}; exports.worldRunStopReasonMessage = ${stopReasonDeclaration.getText(sourceFile)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });
const compiledDirectorRecoveryLink = ts.transpileModule(
  `exports.render = (run, params) => (${directorRecoveryLinkCondition.getText(sourceFile)});`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } },
).outputText;
const directorRecoveryLinkHelper = {};
vm.runInNewContext(compiledDirectorRecoveryLink, {
  exports: directorRecoveryLinkHelper,
  Link: "NextLink",
  React: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) },
});
const compiledMutations = ts.transpileModule(`const acquireMutationLock = ${acquireMutationLockInitializer.getText(sourceFile)};\n${createDeclaration.getText(sourceFile)}\n${actionDeclaration.getText(sourceFile)}\nexports.create = create;\nexports.action = action;\nexports.load = ${loadInitializer.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

class TestApiError extends Error {}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createMutationHarness(projectId = "project-a", requestId = 7, sceneBudget = "3") {
  const state = {
    request: { current: requestId },
    project: { current: projectId },
    params: { id: projectId },
    run: { id: "run-1", status: "RUNNING", scene_budget: 3, committed_scene_count: 0 },
    mutationLock: { current: null },
    loadController: { current: null },
    loading: [],
    busy: [],
    activeActions: [],
    runs: [],
    unknown: [],
    errors: [],
    messages: [],
    requests: [],
  };
  const exports = {};
  vm.runInNewContext(compiledMutations, {
    exports,
    run: state.run,
    params: state.params,
    sceneBudget,
    loadRequest: state.request,
    loadController: state.loadController,
    currentProjectId: state.project,
    mutationLock: state.mutationLock,
    AbortController,
    setLoading(value) { state.loading.push(value); },
    setLoadedProjectId() {},
    setBusy(value) { state.busy.push(value); },
    setActiveActionKind(value) { state.activeActions.push(value); },
    setRun(value) { state.runs.push(value); },
    setRunProjectId() {},
    setRunStateUnknown(value) { state.unknown.push(value); },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    api(requestPath, options) {
      const request = { path: requestPath, options, pending: deferred() };
      state.requests.push(request);
      return request.pending.promise;
    },
    ApiError: TestApiError,
    advanceRequestPayload: helper.advanceRequestPayload,
  });
  return { ...exports, state };
}

function createRejectedActionHarness() {
  const state = {
    request: { current: 7 },
    project: { current: "project-a" },
    run: { id: "run-1", status: "RUNNING", scene_budget: 3, committed_scene_count: 0 },
    mutationLock: { current: null },
    busy: [],
    activeActions: [],
    runs: [],
    unknown: [],
    errors: [],
    messages: [],
    requests: [],
  };
  const exports = {};
  vm.runInNewContext(compiledMutations, {
    exports,
    run: state.run,
    params: { id: "project-a" },
    loadRequest: state.request,
    currentProjectId: state.project,
    mutationLock: state.mutationLock,
    setBusy(value) { state.busy.push(value); },
    setActiveActionKind(value) { state.activeActions.push(value); },
    setRun(value) { state.runs.push(value); },
    setRunProjectId() {},
    setRunStateUnknown(value) { state.unknown.push(value); },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    api(requestPath) {
      state.requests.push(requestPath);
      return Promise.reject(new TestApiError("PRIVATE_SYNTHETIC_DIAG"));
    },
    ApiError: TestApiError,
    advanceRequestPayload: helper.advanceRequestPayload,
  });
  return { action: exports.action, state };
}

test("failed lookups hide private diagnostics and preserve unknown state after cleanup", async () => {
  const harness = createMutationHarness();
  const pending = harness.load();
  harness.state.requests[0].pending.reject(new TestApiError("PRIVATE_SYNTHETIC_DIAG"));
  await pending;

  assert.equal(harness.state.errors.at(-1), "无法读取世界运行状态，请刷新后重试。");
  assert.doesNotMatch(harness.state.errors.join(" "), /PRIVATE_SYNTHETIC_DIAG/);
  assert.equal(harness.state.unknown.at(-1), true);
  assert.equal(harness.state.runs.at(-1), undefined);
  assert.deepEqual(harness.state.loading, [true, false]);
  assert.equal(harness.state.loadController.current, null);
});

test("failed creation hides private diagnostics and preserves unknown state while releasing its lock", async () => {
  const harness = createMutationHarness();
  const pending = harness.create();
  harness.state.requests[0].pending.reject(new Error("PRIVATE_SYNTHETIC_DIAG"));
  await pending;

  assert.equal(harness.state.errors.at(-1), "无法确认世界运行是否已创建，请刷新状态。");
  assert.doesNotMatch(harness.state.errors.join(" "), /PRIVATE_SYNTHETIC_DIAG/);
  assert.deepEqual(harness.state.unknown, [true]);
  assert.deepEqual(harness.state.busy, [true, false]);
  assert.deepEqual(harness.state.activeActions, ["create", null]);
  assert.equal(harness.state.mutationLock.current, null);
});

test("same-render duplicate create calls send one POST and release the lock after settling", async () => {
  const harness = createMutationHarness();
  const first = harness.create();
  const duplicate = harness.create();

  assert.equal(harness.state.requests.length, 1, "a duplicate create in the same render must not issue another POST");
  assert.equal(harness.state.requests[0].path, "/projects/project-a/autonomy/runs");
  assert.equal(harness.state.requests[0].options.method, "POST");
  harness.state.requests[0].pending.resolve({ id: "run-created", status: "RUNNING", scene_budget: 3 });
  await Promise.all([first, duplicate]);
  assert.equal(harness.state.mutationLock.current, null, "the current create lock should release after its request settles");

  harness.state.run.id = "run-created";
  const afterSettle = harness.action("advance");
  assert.equal(harness.state.requests.length, 2, "a later action may proceed after the create lock settles");
  assert.equal(harness.state.requests[1].path, "/projects/project-a/autonomy/runs/run-created/advance");
  harness.state.requests[1].pending.resolve({ run: { id: "run-created", status: "RUNNING", scene_budget: 3, committed_scene_count: 1 } });
  await afterSettle;
});

test("world run creation keeps the default scene budget and posts the selected valid budget", async () => {
  assert.match(source, /const \[sceneBudget, setSceneBudget\] = useState\("3"\)/);

  for (const [sceneBudget, expectedBudget] of [["3", 3], ["5", 5]]) {
    const harness = createMutationHarness("project-a", 7, sceneBudget);
    const pending = harness.create();
    const request = harness.state.requests[0];
    assert.equal(request.options.method, "POST");
    assert.equal(JSON.parse(request.options.body).scene_budget, expectedBudget);
    request.pending.resolve({ id: "run-created", status: "RUNNING", scene_budget: expectedBudget });
    await pending;
  }
});

test("the scene budget input exposes the supported integer range and disables invalid values", () => {
  assert.match(source, /<input type="number" min=\{1\} max=\{100\} step=\{1\} value=\{sceneBudget\} onChange=\{\(event\) => setSceneBudget\(event.target.value\)\}/);
  assert.match(source, /disabled=\{busy \|\| !sceneBudgetValid\}/, "invalid scene budgets should disable the create button");

  const compiledBudgetChecks = ts.transpileModule(`
    exports.valid = (sceneBudget) => {
      const sceneBudgetNumber = ${sceneBudgetNumberInitializer.getText(sourceFile)};
      return ${sceneBudgetValidInitializer.getText(sourceFile)};
    };
  `, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const budgetChecks = {};
  vm.runInNewContext(compiledBudgetChecks, { exports: budgetChecks, Number });

  for (const invalidBudget of ["", "1.5", "0", "101"]) {
    const valid = budgetChecks.valid(invalidBudget);
    assert.equal(valid, false, `scene budget ${JSON.stringify(invalidBudget)} should be invalid`);
  }
  for (const validBudget of ["1", "100", "3"]) {
    const valid = budgetChecks.valid(validBudget);
    assert.equal(valid, true, `scene budget ${JSON.stringify(validBudget)} should be valid`);
  }
});

test("same-render duplicate advance, pause, and resume calls each send one POST", async () => {
  for (const kind of ["advance", "pause", "resume"]) {
    const harness = createMutationHarness();
    const first = harness.action(kind);
    const duplicate = harness.action(kind);

    assert.equal(harness.state.requests.length, 1, `${kind} duplicates in the same render must issue one POST`);
    assert.equal(harness.state.requests[0].path, `/projects/project-a/autonomy/runs/run-1/${kind}`);
    assert.equal(harness.state.requests[0].options.method, "POST");
    const result = { id: "run-1", status: kind === "pause" ? "PAUSED" : "RUNNING", scene_budget: 3, committed_scene_count: 1 };
    harness.state.requests[0].pending.resolve(kind === "advance" ? { run: result } : result);
    await Promise.all([first, duplicate]);
    assert.equal(harness.state.mutationLock.current, null, `${kind} should release its lock after settling`);
  }
});

test("a stale request finally cannot release a newer project's mutation lock", async () => {
  const harness = createMutationHarness("project-a", 7);
  const oldProjectCreate = harness.create();

  harness.state.params.id = "project-b";
  harness.state.project.current = "project-b";
  harness.state.request.current = 8;
  harness.state.run.id = "run-b";
  const currentProjectAction = harness.action("advance");
  assert.equal(harness.state.requests.length, 2, "a new project generation may start while the old request is pending");
  assert.equal(harness.state.requests[1].path, "/projects/project-b/autonomy/runs/run-b/advance", "the new render should issue its action against the new project's run");

  harness.state.requests[0].pending.resolve({ id: "run-a", status: "RUNNING", scene_budget: 3 });
  await oldProjectCreate;
  assert.deepEqual(JSON.parse(JSON.stringify(harness.state.mutationLock.current)), { projectId: "project-b", requestId: 8 });
  assert.deepEqual(harness.state.busy, [true, true], "the old finally must not clear the new project's busy state");
  assert.deepEqual(harness.state.activeActions, ["create", "advance"], "the old finally must not clear the new project's operation label");

  const duplicateCurrentAction = harness.action("advance");
  assert.equal(harness.state.requests.length, 2, "the current project's active lock must remain held after old finally completes");
  harness.state.requests[1].pending.resolve({ run: { id: "run-1", status: "RUNNING", scene_budget: 3, committed_scene_count: 1 } });
  await Promise.all([currentProjectAction, duplicateCurrentAction]);
  assert.equal(harness.state.mutationLock.current, null, "the current request releases its own lock on completion");

  const laterCurrentAction = harness.action("pause");
  assert.equal(harness.state.requests.length, 3, "a later current-project operation may start after its lock settles");
  harness.state.requests[2].pending.resolve({ id: "run-1", status: "PAUSED", scene_budget: 3, committed_scene_count: 1 });
  await laterCurrentAction;
});

test("advance retries keep the run key while committed scenes advance the request offset", () => {
  const first = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 0 })));
  const retry = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 0 })));
  const next = JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1", committed_scene_count: 1 })));

  assert.deepEqual(first, { max_scenes: 1, idempotency_key: "ui-run-1", request_offset: 0 });
  assert.deepEqual(retry, first);
  assert.deepEqual(next, { max_scenes: 1, idempotency_key: "ui-run-1", request_offset: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.advanceRequestPayload({ id: "run-1" }))), first);
  assert.match(source, /body: JSON\.stringify\(advanceRequestPayload\(run\)\)/);
});

test("run progress summary distinguishes an untouched run from committed scenes", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(helper.committedSceneSummary())), {
    title: "等待推进",
    description: "推进后会在这里显示已提交场景；可从导演台先推演候选方案。",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(helper.committedSceneSummary(3))), {
    title: "已提交 3 场",
    description: "场景已写入正式世界。可以继续推进下一场，或先从导演台推演后续候选方案。",
  });
  assert.match(source, /committedSceneSummary\(run\?\.committed_scene_count \?\? 0\)/);
});

test("known stop reasons explain the author-facing next step", () => {
  const message = helper.worldRunStopReasonMessage("AUTONOMY_BASELINE_CHANGED");

  assert.match(message, /正式世界状态已变化/);
  assert.match(message, /创建新的运行/);
  assert.doesNotMatch(message, /AUTONOMY_BASELINE_CHANGED/);
  assert.match(source, /worldRunStopReasonMessage\(run\.stop_reason\)/);
});

test("a missing stop reason retains the existing run-boundary explanation", () => {
  assert.equal(helper.worldRunStopReasonMessage(undefined), "运行边界由章节任务和连续性验证控制。");
  assert.equal(helper.worldRunStopReasonMessage(""), "运行边界由章节任务和连续性验证控制。");
});

test("an unknown stop reason uses a safe fallback without exposing the internal code", () => {
  const internalCode = "INTERNAL_PROVIDER_FAILURE_987";
  const message = helper.worldRunStopReasonMessage(internalCode);

  assert.match(message, /运行已暂停或停止/);
  assert.match(message, /刷新状态并查看运行记录/);
  assert.doesNotMatch(message, new RegExp(internalCode));
});

test("a failed run lookup is shown as an error instead of an empty run list", () => {
  assert.match(source, /const \[loading, setLoading\] = useState\(true\)/);
  assert.match(source, /setRunStateUnknown\(true\); setError\(/);
  assert.match(source, /loadedProjectId !== params\.id \|\| loading && !run/);
  assert.match(source, /\{!run && !runStateUnknown \?/);
});

test("run reloads discard stale project responses and clear the previous run before retrying", () => {
  assert.match(source, /const loadRequest = useRef\(0\)/);
  assert.match(source, /const run = runProjectId === params\.id \? storedRun : undefined/);
  assert.match(source, /const requestId = \+\+loadRequest\.current/);
  assert.match(source, /requestId !== loadRequest\.current \|\| projectId !== currentProjectId\.current/);
  assert.match(source, /setMessage\(""\); setRun\(undefined\); setRunProjectId\(projectId\)/);
  assert.match(source, /setRun\(undefined\); setRunStateUnknown\(true\); setError\(/);
  assert.match(source, /loadedProjectId !== params\.id \|\| loading && !run/);
});

test("project changes and refreshes invalidate the visible run before awaiting the lookup", () => {
  const loadStart = source.indexOf("const load = async () => {");
  const loadEnd = source.indexOf("\n  useEffect(() => { void load();", loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart, "the run lookup should remain a bounded operation");
  const load = source.slice(loadStart, loadEnd);
  assert.ok(load.indexOf("setRun(undefined)") < load.indexOf("await api(") , "refresh must clear the old run synchronously before the GET settles");
  assert.match(source, /const run = runProjectId === params\.id \? storedRun : undefined/, "a run owned by a prior project must not render after the route changes");
  assert.match(source, /useEffect\(\(\) => \{ void load\(\); return \(\) => \{ loadRequest\.current \+= 1; loadController\.current\?\.abort\(\); loadController\.current = null; \}; \}, \[params\.id\]\)/, "project changes and unmount invalidate the prior request generation and abort its lookup");
});

test("late lookup success, failure, and finally handlers cannot overwrite the current project", () => {
  const loadStart = source.indexOf("const load = async () => {");
  const loadEnd = source.indexOf("\n  useEffect(() => { void load();", loadStart);
  const load = source.slice(loadStart, loadEnd);
  const successGuard = load.indexOf("if (requestId !== loadRequest.current || projectId !== currentProjectId.current) return;");
  const resultWrite = load.indexOf("setRun((items as AutonomyRun[]).find(");
  const catchStart = load.indexOf("} catch (reason: unknown) {");
  const catchGuard = load.indexOf("if (controller.signal.aborted || requestId !== loadRequest.current || projectId !== currentProjectId.current) return;", catchStart);
  const catchWrite = load.indexOf("setRun(undefined); setRunStateUnknown(true)", catchStart);
  const finallyGuard = load.indexOf("if (requestId === loadRequest.current && projectId === currentProjectId.current)", load.indexOf("} finally {"));
  assert.ok(successGuard >= 0 && successGuard < resultWrite, "stale successful responses must be dropped before setting a run");
  assert.ok(catchStart >= 0 && catchGuard > catchStart && catchGuard < catchWrite, "stale failures must not clear or mark the current project state");
  assert.ok(finallyGuard >= 0, "stale requests must not clear the current project's loading state");
});

test("refreshes and unmounts abort superseded world-run lookups", () => {
  assert.match(source, /const loadController = useRef<AbortController \| null>\(null\)/);
  assert.match(source, /loadController\.current\?\.abort\(\);\s*const controller = new AbortController\(\)/);
  assert.match(source, /api\(`\/projects\/\$\{projectId\}\/autonomy\/runs`, \{ signal: controller\.signal \}\)/);
  assert.match(source, /return \(\) => \{ loadRequest\.current \+= 1; loadController\.current\?\.abort\(\); loadController\.current = null; \}/);
  assert.match(source, /if \(controller\.signal\.aborted \|\| requestId !== loadRequest\.current \|\| projectId !== currentProjectId\.current\) return/);
});

test("every run mutation button is disabled while a request is busy", () => {
  const controls = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) && node.tagName.getText(sourceFile) === "button") {
      const onClick = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onClick");
      const handler = onClick?.initializer && ts.isJsxExpression(onClick.initializer) ? onClick.initializer.expression?.getText(sourceFile) || "" : "";
      if (/void (?:create\(\)|action\("(?:advance|pause|resume)"\))/.test(handler)) {
        const disabled = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "disabled");
        controls.push({ handler, disabled: disabled?.initializer?.getText(sourceFile) || "" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.deepEqual(controls.map(({ handler }) => handler.match(/(?:create|advance|pause|resume)/)?.[0]).sort(), ["advance", "create", "pause", "resume"]);
  for (const control of controls) assert.match(control.disabled, /\bbusy\b/, `${control.handler} must be disabled during an in-flight request`);
});

test("advance, pause, and resume buttons show their matching pending labels and accessible status", () => {
  const labels = new Map([
    ["advance", ["正在推进…", "推进一场"]],
    ["pause", ["正在暂停…", "暂停"]],
    ["resume", ["正在恢复…", "恢复"]],
  ]);
  const controls = new Map();
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") {
      const onClick = node.openingElement.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onClick");
      const handler = onClick?.initializer && ts.isJsxExpression(onClick.initializer) ? onClick.initializer.expression?.getText(sourceFile) || "" : "";
      const kind = handler.match(/action\("(advance|pause|resume)"\)/)?.[1];
      if (kind) controls.set(kind, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.deepEqual([...controls.keys()].sort(), [...labels.keys()].sort());
  for (const [kind, [pendingLabel, idleLabel]] of labels) {
    const button = controls.get(kind);
    const labelExpression = button.children.find((child) => ts.isJsxExpression(child))?.expression?.getText(sourceFile);
    assert.equal(labelExpression, `activeActionKind === "${kind}" ? "${pendingLabel}" : "${idleLabel}"`);
    const disabled = button.openingElement.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "disabled");
    assert.match(disabled?.getText(sourceFile) || "", /busy/);
  }

  assert.match(source, /activeActionKind === "advance"\s*\?\s*"正在推进一场…"/);
  assert.match(source, /activeActionKind === "pause"\s*\?\s*"正在暂停世界运行…"/);
  assert.match(source, /activeActionKind === "resume"\s*\?\s*"正在恢复世界运行…"/);
  assert.match(source, /actionStatusMessage && <p role="status" className="muted">\{actionStatusMessage\}<\/p>/);
});

test("world action pending feedback clears from the current request finally handlers", () => {
  const createStart = source.indexOf("async function create() {");
  const actionStart = source.indexOf("async function action(", createStart);
  const loadStart = source.indexOf("const load = async () => {");
  const createHandler = source.slice(createStart, actionStart);
  const actionHandler = source.slice(actionStart, source.indexOf("\n  if (loadedProjectId", actionStart));
  const loadHandler = source.slice(loadStart, source.indexOf("\n  useEffect(() => { void load();", loadStart));

  assert.ok(createStart >= 0 && actionStart > createStart, "create and run actions should remain separately identifiable");
  assert.match(createHandler, /setActiveActionKind\("create"\)/);
  assert.match(createHandler, /finally \{ if \(mutationLock\.current === lock\) mutationLock\.current = null; if \(requestId === loadRequest\.current && projectId === currentProjectId\.current\) \{ setBusy\(false\); setActiveActionKind\(null\); \} \}/);
  assert.match(actionHandler, /setActiveActionKind\(kind\)/);
  assert.match(actionHandler, /finally \{ if \(mutationLock\.current === lock\) mutationLock\.current = null; if \(requestId === loadRequest\.current && projectId === currentProjectId\.current\) \{ setBusy\(false\); setActiveActionKind\(null\); \} \}/);
  assert.match(loadHandler, /setBusy\(false\); setActiveActionKind\(null\)/, "refreshing or switching projects clears stale pending feedback");
});

test("a failed refresh removes the old run, shows an error, and exposes retry", () => {
  const loadStart = source.indexOf("const load = async () => {");
  const loadEnd = source.indexOf("\n  useEffect(() => { void load();", loadStart);
  const load = source.slice(loadStart, loadEnd);
  assert.match(load, /setRun\(undefined\); setRunStateUnknown\(true\); setError\(/);
  assert.match(source, /\{error && <ErrorState message=\{error\} retry=\{\(\) => \{ void load\(\); \}\} \/>\}/);
  assert.match(source, /\{!run && !runStateUnknown \?/);
  assert.match(source, /loadedProjectId !== params\.id \|\| loading && !run/);
});

test("success feedback is announced as status only when a message exists", () => {
  assert.match(source, /\{message && <div role="status" className="success-state">\{message\}<\/div>\}/);
  assert.match(source, /\{error && <ErrorState message=\{error\} retry=\{\(\) => \{ void load\(\); \}\} \/>\}/,
    "operation errors should retain their existing error presentation");
});

test("author intervention runs expose a project-specific director link", () => {
  const link = directorRecoveryLinkHelper.render(
    { stop_reason: "AUTONOMY_AUTHOR_INTERVENTION_REQUIRED" },
    { id: "project-a" },
  );

  assert.equal(link.type, "NextLink");
  assert.equal(link.props.href, "/projects/project-a/director");
  assert.deepEqual(link.children, ["打开导演台处理"]);
});

test("other stop reasons do not expose the director recovery link", () => {
  assert.equal(directorRecoveryLinkHelper.render(
    { stop_reason: "WORLD_INFORMATION_MISSING" },
    { id: "project-a" },
  ), false);
});

test("failed run creation requires a fresh status read before creation can be retried", () => {
  const createStart = source.indexOf("async function create() {");
  const createEnd = source.indexOf("\n  async function action", createStart);
  assert.ok(createStart >= 0 && createEnd > createStart, "run creation should remain a bounded handler");
  const create = source.slice(createStart, createEnd);
  assert.match(create, /setRunStateUnknown\(true\); setError\(/, "a lost or failed POST response must block another create attempt until reconciliation");
  assert.match(source, /\{!run && !runStateUnknown \?/, "the create action must stay hidden while the run state is unknown");
  assert.match(source, /retry=\{\(\) => \{ void load\(\); \}\}/, "the existing retry action should reconcile through the run list");
});

test("failed advance, pause, and resume clear the stale run and require status reconciliation", async () => {
  for (const kind of ["advance", "pause", "resume"]) {
    const { action, state } = createRejectedActionHarness();
    await action(kind);

    assert.equal(state.requests.length, 1, `${kind} should make one synthetic action request`);
    assert.ok(state.requests[0].includes(`/autonomy/runs/run-1/${kind}`), `${kind} should target the active run`);
    assert.deepEqual(state.runs, [undefined], `${kind} failure should remove the possibly stale run`);
    assert.deepEqual(state.unknown, [true], `${kind} failure should mark the remote state unknown`);
    assert.equal(state.errors.at(-1), "无法确认运行操作结果，请刷新状态。", `${kind} failure should use the safe operation message`);
    assert.doesNotMatch(state.errors.join(" "), /PRIVATE_SYNTHETIC_DIAG/, `${kind} failure must not expose the original diagnostic`);
    assert.deepEqual(state.busy, [true, false], `${kind} failure should clear the current pending state`);
    assert.deepEqual(state.activeActions, [kind, null], `${kind} failure should clear its pending label`);
    assert.equal(state.mutationLock.current, null, `${kind} failure should release its mutation lock`);
  }

  assert.match(source, /\{!run && !runStateUnknown \?/,
    "the create form must stay hidden while a failed action awaits reconciliation");
  assert.match(source, /: run \? <><SectionCard title="运行进度"/,
    "the stale run controls must only render when a current run is available");
  assert.match(source, /retry=\{\(\) => \{ void load\(\); \}\}/,
    "the visible retry must reload the authoritative run state");
});

test("manual status refresh is always available and disabled during loading or mutations", () => {
  const buttons = [];
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === "button") {
      const text = node.children.map((child) => child.getText(sourceFile)).join("");
      if (text.includes("刷新状态")) buttons.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.equal(buttons.length, 1, "the page should expose one manual status refresh button");
  const button = buttons[0];
  const attributes = button.openingElement.attributes.properties;
  const onClick = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "onClick");
  const handler = onClick?.initializer && ts.isJsxExpression(onClick.initializer) ? onClick.initializer.expression?.getText(sourceFile) || "" : "";
  const disabled = attributes.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "disabled");
  const disabledExpression = disabled?.initializer && ts.isJsxExpression(disabled.initializer) ? disabled.initializer.expression?.getText(sourceFile) || "" : "";

  assert.match(handler, /load\(\)/, "manual refresh should reuse the existing status loader");
  assert.match(disabledExpression, /\bloading\b/, "manual refresh must be disabled while loading");
  assert.match(disabledExpression, /\bbusy\b/, "manual refresh must be disabled during a mutation");

  let ancestor = button.parent;
  while (ancestor && ancestor !== sourceFile) {
    assert.equal(ts.isConditionalExpression(ancestor), false, "manual refresh must not disappear when there is no current run");
    ancestor = ancestor.parent;
  }
});
