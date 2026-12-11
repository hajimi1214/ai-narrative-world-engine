const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const sourceFile = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = sourceFile.statements.filter((statement) => ts.isFunctionDeclaration(statement) && ["volumeActionSubmittedMessage", "volumesForProject", "isCurrentVolumeProjectRequest"].includes(statement.name?.text));
assert.equal(declarations.length, 3, "volume action feedback and project ownership should stay testable");
const compiled = ts.transpileModule(`const noVolumes = []; ${declarations.map((declaration) => `exports.${declaration.name.text} = ${declaration.getText(sourceFile)}`).join("; ")}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const helper = {};
vm.runInNewContext(compiled, { exports: helper });

function findJsxElement(root, predicate) {
  let match = null;
  const visit = (node) => {
    if (match) return;
    if (ts.isJsxElement(node) && predicate(node)) {
      match = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return match;
}

function jsxElements(root) {
  const elements = [];
  const visit = (node) => {
    if (ts.isJsxElement(node)) elements.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return elements;
}

function jsxAttribute(element, name) {
  return element.openingElement.attributes.properties.find((attribute) =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name);
}

function confirmationGroup() {
  const group = findJsxElement(sourceFile, (element) => element.openingElement.tagName.getText(sourceFile) === "div"
    && jsxAttribute(element, "aria-label")?.getText(sourceFile).includes("封存确认"));
  assert.ok(group, "the explicit volume seal confirmation group should remain available");
  return group;
}

function confirmationButton(label) {
  const button = jsxElements(confirmationGroup()).find((element) =>
    element.openingElement.tagName.getText(sourceFile) === "button" && element.getText(sourceFile).includes(label));
  assert.ok(button, `the seal confirmation group should expose a ${label} button`);
  return button;
}

function invokeClick(button, runtime) {
  const onClick = jsxAttribute(button, "onClick");
  assert.ok(onClick?.initializer && ts.isJsxExpression(onClick.initializer) && onClick.initializer.expression,
    "the button should expose a testable click handler");
  const compiledHandler = ts.transpileModule(`exports.handler = ${onClick.initializer.expression.getText(sourceFile)};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const result = {};
  vm.runInNewContext(compiledHandler, { exports: result, ...runtime });
  result.handler();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function findFunctionDeclaration(name) {
  let declaration = null;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    if (!declaration) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declaration;
}

const volumeActionDeclaration = findFunctionDeclaration("action");
assert.ok(volumeActionDeclaration, "the existing volume action should remain testable");
const beginVolumeActionDeclaration = findFunctionDeclaration("beginVolumeAction");
const releaseVolumeActionDeclaration = findFunctionDeclaration("releaseVolumeAction");
assert.ok(beginVolumeActionDeclaration && releaseVolumeActionDeclaration, "volume action locks should remain testable");
const volumeActionCompiled = ts.transpileModule([
  beginVolumeActionDeclaration.getText(sourceFile),
  releaseVolumeActionDeclaration.getText(sourceFile),
  volumeActionDeclaration.getText(sourceFile),
  "exports.action = action;",
].join("\n"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const confirmSealDeclaration = findFunctionDeclaration("confirmSeal");
assert.ok(confirmSealDeclaration, "explicit seal confirmation should remain testable");
const confirmSealCompiled = ts.transpileModule(`exports.confirmSeal = ${confirmSealDeclaration.getText(sourceFile)};`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const volumeSingleFlightFunctionNames = [
  "beginVolumeAction",
  "releaseVolumeAction",
  "action",
  "startNextVolume",
  "resumeSuccessorRun",
];
const volumeSingleFlightFunctions = volumeSingleFlightFunctionNames.map((name) => {
  const declaration = findFunctionDeclaration(name);
  assert.ok(declaration, `${name} should remain testable through the actual page function`);
  return declaration.getText(sourceFile);
}).join("\n") + `\nexports.actions = { ${volumeSingleFlightFunctionNames.join(", ")} };`;
const volumeSingleFlightCompiled = ts.transpileModule(volumeSingleFlightFunctions, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

let planDraftPersistenceCallback;
const findPlanDraftPersistenceCallback = (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "useEffect"
    && node.arguments[0] && ts.isArrowFunction(node.arguments[0])
    && node.arguments[0].getText(sourceFile).includes("sessionStorage.setItem")) {
    planDraftPersistenceCallback = node.arguments[0];
  }
  ts.forEachChild(node, findPlanDraftPersistenceCallback);
};
findPlanDraftPersistenceCallback(sourceFile);
assert.ok(planDraftPersistenceCallback, "the volume plan draft persistence effect should stay testable");
const planDraftPersistenceCompiled = ts.transpileModule(
  `exports.persist = ${planDraftPersistenceCallback.getText(sourceFile)};`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function createPlanDraftPersistenceHarness({ fail = false, previous = "stored-before-edit" } = {}) {
  const storageScope = "project-a\u0000volume-a\u00003";
  const state = {
    storage: previous,
    storageError: { scope: storageScope, message: "stale warning" },
    errors: [],
    writes: [],
  };
  const runtime = {
    exports: {},
    params: { id: "project-a" },
    editingVolumeId: "volume-a",
    projectVolumes: [{ id: "volume-a", auto_cross_volume_checkpoint: null }],
    planDraft: { goal: "new goal", conflict: "new conflict", closingState: "{}" },
    planDraftStorageScope: { current: { generation: 3 } },
    activePlanDraftStorageScope: storageScope,
    setPlanDraftStorageError(value) {
      state.storageError = typeof value === "function" ? value(state.storageError) : value;
      state.errors.push(state.storageError);
    },
    volumePlanDraftStorageKey(projectId, volumeId) { return `${projectId}:${volumeId}`; },
    JSON,
    window: {
      sessionStorage: {
        setItem(key, value) {
          if (fail) throw new Error("storage unavailable");
          state.writes.push({ key, value });
          state.storage = value;
        },
      },
    },
  };
  vm.runInNewContext(planDraftPersistenceCompiled, runtime);
  return { state, persist: runtime.exports.persist };
}

function createVolumeActionHarness() {
  const request = deferred();
  const scope = { projectId: "project-a", generation: 1 };
  const params = { id: "project-a" };
  const volumeActionLock = { current: null };
  const state = { busy: false, errors: [], messages: [], confirmationVolumeIds: [], refreshes: 0, requests: [] };
  class TestApiError extends Error {}
  const runtime = {
    exports: {},
    params,
    currentProjectScope: { current: scope },
    volumeActionLock,
    beginVolumeAction(volumeId, actionName) {
      if (volumeActionLock.current && helper.isCurrentVolumeProjectRequest(volumeActionLock.current.requestScope, scope)) return null;
      const lock = { requestScope: scope, volumeId, action: actionName };
      volumeActionLock.current = lock;
      return lock;
    },
    releaseVolumeAction(lock) {
      if (volumeActionLock.current === lock) volumeActionLock.current = null;
    },
    beginVolumeAction(volumeId, actionName) {
      if (volumeActionLock.current && helper.isCurrentVolumeProjectRequest(volumeActionLock.current.requestScope, scope)) return null;
      const lock = { requestScope: scope, volumeId, action: actionName };
      volumeActionLock.current = lock;
      return lock;
    },
    releaseVolumeAction(lock) { if (volumeActionLock.current === lock) volumeActionLock.current = null; },
    setBusy(value) { state.busy = value; },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    setSealConfirmationVolumeId(value) { state.confirmationVolumeIds.push(value); },
    isCurrentVolumeProjectRequest: helper.isCurrentVolumeProjectRequest,
    volumeActionSubmittedMessage: helper.volumeActionSubmittedMessage,
    pollerRef: { current: { refresh() { state.refreshes += 1; } } },
    ApiError: TestApiError,
    showActionError(reason, fallback) { state.errors.push(reason instanceof TestApiError ? reason.message : fallback); },
    api(path, options) { state.requests.push({ path, options }); return request.promise; },
  };
  vm.runInNewContext(volumeActionCompiled, runtime);
  return { state, action: runtime.exports.action, request, params, volumeActionLock };
}

function createVolumeSingleFlightHarness() {
  const state = {
    busy: [],
    errors: [],
    messages: [],
    planErrors: [],
    confirmationVolumeIds: [],
    editingVolumeIds: [],
    storageErrors: [],
    refreshes: 0,
    requests: [],
  };
  const currentProjectScope = { current: { projectId: "project-a", generation: 1 } };
  const volumeActionLock = { current: null };
  const params = { id: "project-a" };
  const planDraft = { goal: "下一卷目标", conflict: "下一卷冲突", closingState: '{"world.status":"resolved"}' };
  class TestApiError extends Error {}
  const runtime = {
    exports: {},
    currentProjectScope,
    currentProjectId: { current: "project-a" },
    volumeActionLock,
    params,
    planDraft,
    JSON,
    Promise,
    ApiError: TestApiError,
    isCurrentVolumeProjectRequest: helper.isCurrentVolumeProjectRequest,
    volumeActionSubmittedMessage: helper.volumeActionSubmittedMessage,
    setBusy(value) { state.busy.push(value); },
    setError(value) { state.errors.push(value); },
    setMessage(value) { state.messages.push(value); },
    setPlanError(value) { state.planErrors.push(value); },
    setPlanDraftStorageError(value) { state.storageErrors.push(value); },
    setSealConfirmationVolumeId(value) { state.confirmationVolumeIds.push(value); },
    setEditingVolumeId(value) { state.editingVolumeIds.push(value); },
    showActionError(reason, fallback) { state.errors.push(reason instanceof TestApiError ? reason.message : fallback); },
    pollerRef: { current: { refresh() { state.refreshes += 1; } } },
    volumePlanDraftStorageKey() { return null; },
    api(path, options) {
      const request = deferred();
      state.requests.push({ path, options, ...request });
      return request.promise;
    },
  };
  vm.runInNewContext(volumeSingleFlightCompiled, runtime);
  return { state, currentProjectScope, volumeActionLock, params, planDraft, ...runtime.exports.actions };
}

function successorVolume(id = "volume-a", volumeNumber = 1) {
  return {
    id,
    volume_number: volumeNumber,
    volume_goal: "下一卷目标",
    core_conflict: "下一卷冲突",
    target_closing_state: { "world.status": "resolved" },
    auto_cross_volume_checkpoint: {
      status: "AWAITING_AUTHOR_PLAN",
      run_id: "run-a",
      source_snapshot_id: "snapshot-a",
      next_volume_id: "volume-next",
      missing_fields: ["volume_goal"],
    },
  };
}

const chapterLinkSource = fs.readFileSync(path.join(__dirname, "../../../continuity-evidence-links.ts"), "utf8");
const chapterLinkCompiled = ts.transpileModule(chapterLinkSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const chapterLinkHelper = {};
vm.runInNewContext(chapterLinkCompiled, { exports: chapterLinkHelper });

test("volume actions report distinct submitted feedback", () => {
  assert.equal(helper.volumeActionSubmittedMessage(2, "start"), "第 2 卷已提交开始请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "continue"), "第 2 卷已提交继续请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "extend"), "第 2 卷已提交扩展请求。");
  assert.equal(helper.volumeActionSubmittedMessage(2, "seal"), "第 2 卷已提交封存请求。");
});

test("volume data is hidden until it belongs to the current project and draft restore uses only that data", () => {
  const projectAVolumes = [{ id: "volume-a" }];
  assert.deepEqual(Array.from(helper.volumesForProject("project-a", "project-a", projectAVolumes)), projectAVolumes);
  assert.deepEqual(Array.from(helper.volumesForProject("project-b", "project-a", projectAVolumes)), []);
  assert.match(source, /const projectVolumes = volumesForProject\(params\.id, loadedProjectId, volumes\)/);
  assert.match(source, /if \(editingVolumeId \|\| restoredDraftRef\.current \|\| !projectVolumes\.length\) return;/);
  assert.match(source, /for \(const volume of projectVolumes\)/);
  assert.match(source, /restoredDraftRef\.current = false;/);
  assert.match(source, /setEditingVolumeId\(null\);[\s\S]*?setPlanDraft\(\{\s*goal:\s*"",\s*conflict:\s*"",\s*closingState:\s*"\{\}"\s*\}\)/);
  assert.match(source, /if \(loadedProjectId !== params\.id && !\(syncProjectId === params\.id && projectSync\.status === "offline"\)\) return <LoadingState \/>/);
  assert.match(source, /if \(!cancelled\) \{ setSync\(state\); setSyncProjectId\(projectId\); \}/);
  assert.match(source, /const projectSync = syncProjectId === params\.id \? sync : initialSyncState/);
});

test("plan draft storage failure keeps the edited content and exposes an accessible warning", () => {
  const harness = createPlanDraftPersistenceHarness({ fail: true });
  harness.persist();

  assert.equal(harness.state.storage, "stored-before-edit", "a failed write must not replace the previous storage value");
  assert.deepEqual(harness.state.writes, []);
  assert.equal(harness.state.errors.at(-1)?.message, "本机临时存储不可用；当前规划仍保留在页面中，请暂时不要离开此页面。");
  assert.match(source, /value=\{planDraft\.goal\}/);
  assert.match(source, /value=\{planDraft\.conflict\}/);
  assert.match(source, /value=\{planDraft\.closingState\}/);
  assert.match(source, /\{visiblePlanDraftStorageError && \(\s*<p className="field-error" role="alert">/);
});

test("a later successful plan draft write clears the prior warning", () => {
  const harness = createPlanDraftPersistenceHarness();
  harness.persist();

  assert.equal(harness.state.writes.length, 1);
  assert.equal(harness.state.storage, JSON.stringify({ goal: "new goal", conflict: "new conflict", closingState: "{}" }));
  assert.equal(harness.state.storageError, null);
  assert.match(source, /window\.sessionStorage\.setItem\(key, JSON\.stringify\(planDraft\)\);\s*setPlanDraftStorageError\(\(current\) => current\?\.scope === storageScope \? null : current\);/);
});

test("plan draft storage warnings are scoped to the current project and edited volume", () => {
  assert.match(source, /const planDraftStorageScope = useRef\(\{ projectId: params\.id, volumeId: editingVolumeId, generation: 0 \}\)/);
  assert.match(source, /planDraftStorageScope\.current\.projectId !== params\.id \|\| planDraftStorageScope\.current\.volumeId !== editingVolumeId/);
  assert.match(source, /generation: planDraftStorageScope\.current\.generation \+ 1/);
  assert.match(source, /const activePlanDraftStorageScope = `\$\{params\.id\}\\u0000\$\{editingVolumeId\}\\u0000\$\{planDraftStorageScope\.current\.generation\}`/);
  assert.match(source, /planDraftStorageError\?\.scope === activePlanDraftStorageScope/);
  assert.match(source, /setPlanDraftStorageError\(null\);\s*setError\(""\)/);
  assert.match(source, /function editSuccessorPlan\(volume: Volume\) \{\s*setPlanDraftStorageError\(null\)/);
});

test("volume action ownership rejects stale projects and earlier generations of the same project", () => {
  assert.equal(
    helper.isCurrentVolumeProjectRequest(
      { projectId: "project-a", generation: 4 },
      { projectId: "project-a", generation: 4 },
    ),
    true,
  );
  assert.equal(
    helper.isCurrentVolumeProjectRequest(
      { projectId: "project-a", generation: 4 },
      { projectId: "project-b", generation: 5 },
    ),
    false,
  );
  assert.equal(
    helper.isCurrentVolumeProjectRequest(
      { projectId: "project-a", generation: 4 },
      { projectId: "project-a", generation: 6 },
    ),
    false,
  );
});

test("volume action success, error, and cleanup only update the captured project", () => {
  const start = source.indexOf("async function action(");
  const end = source.indexOf("async function startNextVolume", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "volume action should remain a bounded function");
  assert.match(action, /const requestScope = lock\.requestScope/);
  assert.match(action, /const lock = beginVolumeAction\(volume\.id, path\)/);
  assert.match(action, /await api\(`\/projects\/\$\{requestScope\.projectId\}\/volumes\/\$\{volume\.id\}\/\$\{path\}`/);
  assert.match(action, /if \(!isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) return;[\s\S]*?setMessage\(volumeActionSubmittedMessage/);
  assert.match(action, /catch \(reason: unknown\)\s*\{\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) showActionError/);
  assert.match(action, /finally\s*\{\s*releaseVolumeAction\(lock\);\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) setBusy\(false\)/);
});

test("the first eligible seal click only opens confirmation and sends no request", () => {
  const entryButton = jsxElements(sourceFile).find((element) => element.openingElement.tagName.getText(sourceFile) === "button"
    && jsxAttribute(element, "onClick")?.getText(sourceFile).includes("setSealConfirmationVolumeId(volume.id)"));
  assert.ok(entryButton, "an eligible volume should have an explicit seal confirmation entry point");
  const state = { confirmationVolumeId: null, requests: [] };

  invokeClick(entryButton, {
    volume: { id: "volume-2", volume_number: 2 },
    setSealConfirmationVolumeId(value) { state.confirmationVolumeId = value; },
    action(...args) { state.requests.push(args); },
  });

  assert.equal(state.confirmationVolumeId, "volume-2");
  assert.deepEqual(state.requests, [], "the first click must not submit the seal action");
  assert.match(entryButton.getText(sourceFile), /封存本卷/);
});

test("cancelling seal confirmation closes it without sending a request", () => {
  const state = { confirmationVolumeId: "volume-2", requests: [] };
  invokeClick(confirmationButton("取消"), {
    setSealConfirmationVolumeId(value) { state.confirmationVolumeId = value; },
    action(...args) { state.requests.push(args); },
  });

  assert.equal(state.confirmationVolumeId, null);
  assert.deepEqual(state.requests, []);
});

test("only explicit seal confirmation sends one author-confirmed request", () => {
  const requests = [];
  const volume = { id: "volume-2", volume_number: 2 };
  const confirmSealRuntime = { exports: {}, busy: false, sealConfirmationVolumeId: volume.id, action(...args) { requests.push(args); } };
  vm.runInNewContext(confirmSealCompiled, confirmSealRuntime);
  invokeClick(confirmationButton("确认封存"), {
    volume,
    confirmSeal: confirmSealRuntime.exports.confirmSeal,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], volume);
  assert.equal(requests[0][1], "seal");
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), { author_confirmed: true });
});

test("seal confirmation controls stay disabled and announce pending snapshot creation", () => {
  const group = confirmationGroup();
  const confirm = confirmationButton("确认封存");
  const cancel = confirmationButton("取消");
  for (const button of [confirm, cancel]) {
    const disabled = jsxAttribute(button, "disabled");
    assert.equal(disabled?.initializer?.getText(sourceFile), "{busy}");
  }
  assert.match(confirm.getText(sourceFile), /正在封存…/);
  assert.match(group.getText(sourceFile), /正在封存本卷并保存连续性快照/);
  assert.match(group.getText(sourceFile), /role="status"/);
});

test("successful seal clears confirmation, reports completion, and refreshes volumes", async () => {
  const harness = createVolumeActionHarness();
  const actionPromise = harness.action({ id: "volume-2", volume_number: 2 }, "seal", { author_confirmed: true });
  assert.equal(harness.state.busy, true);
  assert.equal(harness.state.requests.length, 1);
  assert.equal(harness.state.requests[0].path, "/projects/project-a/volumes/volume-2/seal");
  assert.deepEqual(JSON.parse(harness.state.requests[0].options.body), { author_confirmed: true });

  harness.request.resolve({ status: "SEALED" });
  await actionPromise;

  assert.deepEqual(harness.state.confirmationVolumeIds, [null]);
  assert.equal(harness.state.messages.at(-1), "第 2 卷已提交封存请求。");
  assert.equal(harness.state.refreshes, 1);
  assert.equal(harness.state.busy, false);
});

test("failed seal stays retryable and reports the action error", async () => {
  const harness = createVolumeActionHarness();
  const actionPromise = harness.action({ id: "volume-2", volume_number: 2 }, "seal", { author_confirmed: true });
  harness.request.reject(new Error("synthetic seal failure"));
  await actionPromise;

  assert.deepEqual(harness.state.confirmationVolumeIds, [], "failure must leave the confirmation open for retry");
  assert.equal(harness.state.errors.at(-1), "卷操作失败");
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.refreshes, 0);
  assert.match(source, /sealConfirmationVolumeId === volume\.id/);
});

test("a synchronous duplicate volume action sends one request and allows a later retry", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volume = { id: "volume-a", volume_number: 1 };
  const first = harness.action(volume, "continue");
  const duplicate = harness.action(volume, "continue");

  assert.equal(harness.state.requests.length, 1, "the same volume action must be single-flight");
  assert.equal(harness.volumeActionLock.current.volumeId, "volume-a");
  assert.equal(harness.volumeActionLock.current.action, "continue");
  harness.state.requests[0].resolve({ ok: true });
  await Promise.all([first, duplicate]);
  assert.equal(harness.volumeActionLock.current, null, "the lock must release after success");

  const retry = harness.action(volume, "continue");
  assert.equal(harness.state.requests.length, 2, "a settled action must be retryable");
  harness.state.requests[1].resolve({ ok: true });
  await retry;
});

test("a failed volume action releases its lock for retry", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volume = { id: "volume-a", volume_number: 1 };
  const failed = harness.action(volume, "extend", { window_size: 5 });
  harness.state.requests[0].reject(new Error("synthetic action failure"));
  await failed;

  assert.equal(harness.volumeActionLock.current, null, "a failed action must release its lock");
  assert.equal(harness.state.errors.at(-1), "卷操作失败");
  const retry = harness.action(volume, "extend", { window_size: 5 });
  assert.equal(harness.state.requests.length, 2);
  harness.state.requests[1].resolve({ ok: true });
  await retry;
});

test("duplicate start-next-volume calls share both POST requests and can retry after settling", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volume = successorVolume("sealed-volume", 1);
  const first = harness.startNextVolume(volume);
  const duplicate = harness.startNextVolume(volume);

  assert.equal(harness.state.requests.length, 1, "duplicate calls must share the next-volume creation request");
  harness.state.requests[0].resolve({ volume: { id: "volume-next", volume_number: 2 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.requests.length, 2, "the shared call must issue one start request after creation");
  assert.match(harness.state.requests[1].path, /\/volumes\/volume-next\/start$/);
  harness.state.requests[1].resolve({ status: "RUNNING" });
  await Promise.all([first, duplicate]);
  assert.equal(harness.volumeActionLock.current, null);

  const retry = harness.startNextVolume(volume);
  assert.equal(harness.state.requests.length, 3, "a settled two-step action must be retryable");
  harness.state.requests[2].resolve({ volume: { id: "volume-next-2", volume_number: 2 } });
  await new Promise((resolve) => setImmediate(resolve));
  harness.state.requests[3].resolve({ status: "RUNNING" });
  await retry;
});

test("duplicate successor-plan resume calls share PATCH and continue and can retry", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volume = successorVolume();
  const first = harness.resumeSuccessorRun(volume, true);
  const duplicate = harness.resumeSuccessorRun(volume, true);

  assert.equal(harness.state.requests.length, 1, "duplicate resume calls must share the contract PATCH");
  assert.equal(harness.volumeActionLock.current.action, "resume-save-plan");
  harness.state.requests[0].resolve({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.state.requests.length, 2, "the shared resume must continue the original run once");
  assert.match(harness.state.requests[1].path, /author-guided-volume\/runs\/run-a\/continue$/);
  harness.state.requests[1].resolve({ status: "RUNNING" });
  await Promise.all([first, duplicate]);
  assert.equal(harness.volumeActionLock.current, null);

  const retry = harness.resumeSuccessorRun(volume, true);
  assert.equal(harness.state.requests.length, 3, "a settled resume must be retryable");
  harness.state.requests[2].resolve({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  harness.state.requests[3].resolve({ status: "RUNNING" });
  await retry;
});

test("an old project's volume action finally cannot release the current project's lock", async () => {
  const harness = createVolumeSingleFlightHarness();
  const volumeA = { id: "volume-a", volume_number: 1 };
  const volumeB = { id: "volume-b", volume_number: 2 };
  const oldAction = harness.action(volumeA, "continue");
  assert.equal(harness.state.requests.length, 1);

  harness.params.id = "project-b";
  harness.currentProjectScope.current = { projectId: "project-b", generation: 2 };
  const currentAction = harness.action(volumeB, "continue");
  assert.equal(harness.state.requests.length, 2);
  assert.deepEqual(harness.volumeActionLock.current.requestScope, { projectId: "project-b", generation: 2 });
  assert.equal(harness.volumeActionLock.current.volumeId, "volume-b");

  harness.state.requests[0].resolve({ ok: true });
  await oldAction;
  assert.deepEqual(harness.volumeActionLock.current.requestScope, { projectId: "project-b", generation: 2 }, "stale finally must preserve the current project's lock");
  const duplicateCurrent = harness.action(volumeB, "continue");
  assert.equal(harness.state.requests.length, 2, "the current project's lock must still block duplicates");

  harness.state.requests[1].resolve({ ok: true });
  await Promise.all([currentAction, duplicateCurrent]);
  assert.equal(harness.volumeActionLock.current, null);
});

test("starting the next volume gates success, error, and cleanup by the captured project", () => {
  const start = source.indexOf("async function startNextVolume");
  const end = source.indexOf("function editSuccessorPlan", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "start-next-volume action should remain bounded");
  assert.match(action, /const requestScope = lock\.requestScope/);
  assert.match(action, /const lock = beginVolumeAction\(volume\.id, "start-next"\)/);
  assert.match(action, /`\/projects\/\$\{requestScope\.projectId\}\/volumes\/\$\{volume\.id\}\/next`/);
  assert.match(action, /`\/projects\/\$\{requestScope\.projectId\}\/volumes\/\$\{result\.volume\.id\}\/start`/);
  assert.match(action, /if \(!isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) return;[\s\S]*?setMessage\(/);
  assert.match(action, /catch \(reason: unknown\)\s*\{\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) showActionError/);
  assert.match(action, /finally\s*\{\s*releaseVolumeAction\(lock\);\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) setBusy\(false\)/);
});

test("resuming an automatic run gates success, error, and cleanup by the captured project", () => {
  const start = source.indexOf("async function resumeSuccessorRun");
  const end = source.indexOf("const syncLabel", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "resume-successor action should remain bounded");
  assert.match(action, /const requestScope = lock\.requestScope/);
  assert.match(action, /const lock = beginVolumeAction\(volume\.id, savePlan \? "resume-save-plan" : "resume"\)/);
  assert.match(action, /`\/projects\/\$\{requestScope\.projectId\}\/volumes\/\$\{volume\.id\}\/contract`/);
  assert.match(action, /`\/projects\/\$\{requestScope\.projectId\}\/author-guided-volume\/runs\/\$\{checkpoint\.run_id\}\/continue`/);
  assert.match(action, /if \(!isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) return;[\s\S]*?setEditingVolumeId\(null\)/);
  assert.match(action, /catch \(reason: unknown\)\s*\{\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) showActionError/);
  assert.match(action, /finally\s*\{\s*releaseVolumeAction\(lock\);\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) setBusy\(false\)/);
});

test("volume action clears stale feedback and reports success before refreshing", () => {
  const start = source.indexOf("async function action(");
  const end = source.indexOf("async function startNextVolume", start);
  const action = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "volume action should remain easy to identify");
  assert.ok(action.indexOf('setError("")') < action.indexOf("try {"));
  assert.ok(action.indexOf('setMessage("")') < action.indexOf("try {"));
  assert.ok(action.indexOf("await api(") < action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))"));
  assert.ok(action.indexOf("setMessage(volumeActionSubmittedMessage(volume.volume_number, path))") < action.indexOf("pollerRef.current?.refresh()"));
  assert.match(action, /catch \(reason: unknown\)\s*\{\s*if \(isCurrentVolumeProjectRequest\(requestScope, currentProjectScope\.current\)\) showActionError\(reason, "卷操作失败"\);/);
  assert.doesNotMatch(action, /catch \(reason: unknown\)[\s\S]*?setMessage\(/);
});

test("a volume window links to its first chapter for a positive safe integer", () => {
  assert.equal(
    chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", 12),
    "/projects/synthetic-project/chapters?chapter_number=12",
  );
  assert.equal(
    chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", Number.MAX_SAFE_INTEGER),
    `/projects/synthetic-project/chapters?chapter_number=${Number.MAX_SAFE_INTEGER}`,
  );
  assert.match(source, /continuityEvidenceChapterHref\(\s*params\.id,\s*window\.start_chapter_number,\s*\)/);
  assert.match(source, /chapterHref \? \(\s*<Link className="button secondary" href=\{chapterHref\}>\s*打开首章/);
});

test("invalid volume window chapter numbers do not render a chapter link", () => {
  for (const chapterNumber of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "12", NaN, undefined]) {
    assert.equal(chapterLinkHelper.continuityEvidenceChapterHref("synthetic-project", chapterNumber), null, String(chapterNumber));
  }
  assert.match(source, /\{\s*chapterHref\s*\?\s*\([\s\S]*?打开首章[\s\S]*?<\/Link>\s*\)\s*:\s*null\s*\}/);
});

test("volume window chapter links remain plain navigation without an action handler", () => {
  const linkStart = source.indexOf('<Link className="button secondary" href={chapterHref}>');
  const linkEnd = source.indexOf("</Link>", linkStart);
  assert.ok(linkStart >= 0 && linkEnd > linkStart, "the chapter link should remain a normal Link element");
  assert.doesNotMatch(source.slice(linkStart, linkEnd), /onClick=/);
  assert.match(source.slice(linkStart, linkEnd), /href=\{chapterHref\}/);
});
